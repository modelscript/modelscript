// SPDX-License-Identifier: AGPL-3.0-or-later
// Pure-ModelScript OpenModelica & MSL Testsuite Harness (`msx mo test-omc` / `msx mo test-msl`).

import {
  alloc,
  arenaInit,
  host_arg_count,
  host_arg_get,
  host_eprint,
  host_exec,
  host_list_dir,
  host_print,
  host_read_file,
  host_write_file,
  scratchAlloc,
  scratchMark,
  scratchReset,
  sliceEq,
} from "../../stage0/arena";
import { StdBuf, diagBufCode,
  diagBufCount,
  diagBufMsgLen,
  diagBufMsgPtr,
  stdBufByte,
  stdBufDataPtr,
  stdBufI32,
  stdBufLen,
  stdBufNew,
  stdBufSlice,
  stdBufStr, } from "../../std/text/buf";
import {
  stringInternerIntern,
  stringInternerLen,
  stringInternerNew,
  stringInternerPtr,
} from "../../std/text/interner";
import { daeBuilderToModel, DaeBuilder } from "../../std/dae/dae-builder";
import { daeActiveIndexOfVar, daeActiveVarCount, daeFindVar, daeGetState, daeSolve, daeVarCount } from "../../std/dae/dae-model";
import { daePrintFlatMo } from "../../std/dae/dae-printer";
import { dbSimplify } from "../../std/dae/simplify";
import { parseF64Slice } from "../../std/data/csv";
import { sqrtF64 } from "../../std/math/elementary";
import { moLoadMslPackageSource } from "./loader";
import { moFlattenClass } from "./flattener/flattener";
import { MO_ARRAY_SCALARIZE } from "./flattener/state";

let gFileBuf: usize = 0;
let gFileCap: i32 = 0;

function readFileDyn(pathPtr: usize, pathLen: i32, outLenBox: ptr<i32>): usize {
  if (gFileCap <= 0) {
    gFileCap = 524288;
    gFileBuf = alloc(gFileCap);
  }
  while (true) {
    let n: i32 = host_read_file(pathPtr, pathLen, gFileBuf, gFileCap);
    if (n != -2) {
      outLenBox[0] = n;
      return gFileBuf if n >= 0 else 0;
    }
    if (gFileCap >= 16777216) {
      outLenBox[0] = -2;
      return 0;
    }
    gFileCap = gFileCap * 2;
    gFileBuf = alloc(gFileCap);
  }
}

function cstrLen(p: usize): i32 {
  let n: i32 = 0;
  while (load<u8>(p + (n as usize)) != (0u8)) n += 1;
  return n;
}

@inline
function startsAt(src: usize, len: i32, pos: i32, lit: ptr<u8>, litLen: i32): bool {
  if (pos + litLen > len) return false;
  return sliceEq(src + (pos as usize), litLen, lit as usize, litLen);
}

function skipHws(src: usize, end: i32, p: i32): i32 {
  let i: i32 = p;
  while (i < end) {
    let c: i32 = load<u8>(src + (i as usize)) as i32;
    if (c == 32 || c == 9) i += 1;
    else break;
  }
  return i;
}

function trimRightHws(src: usize, start: i32, end: i32): i32 {
  let e: i32 = end;
  while (e > start) {
    let c: i32 = load<u8>(src + ((e - 1) as usize)) as i32;
    if (c == 32 || c == 9 || c == 13) e -= 1;
    else break;
  }
  return e;
}

@inline
function toLowerAscii(c: i32): i32 {
  return (c + 32) if (c >= 65 && c <= 90) else c;
}

function containsCaseInsensitive(hayPtr: usize, hayLen: i32, needlePtr: usize, needleLen: i32): bool {
  if (needleLen <= 0) return true;
  if (needleLen > hayLen) return false;
  let lim: i32 = hayLen - needleLen;
  for (let i: i32 = 0; i <= lim; i += 1) {
    let matchOk: bool = true;
    for (let j: i32 = 0; j < needleLen; j += 1) {
      let hc: i32 = toLowerAscii(load<u8>(hayPtr + ((i + j) as usize)) as i32);
      let nc: i32 = toLowerAscii(load<u8>(needlePtr + (j as usize)) as i32);
      if (hc != nc) {
        matchOk = false;
        break;
      }
    }
    if (matchOk) return true;
  }
  return false;
}

function bufF64(buf: usize, val: f64): void {
  if (val != val) {
    stdBufStr(buf, "NaN" as ptr<u8>);
    return;
  }
  if (val < 0.0) {
    stdBufByte(buf, 45);
    val = -val;
  }
  if (val >= 1000000000.0) {
    stdBufStr(buf, ">1e9" as ptr<u8>);
    return;
  }
  let intPart: i32 = val as i32;
  stdBufI32(buf, intPart);
  stdBufByte(buf, 46);
  let frac: f64 = val - (intPart as f64);
  let scaled: i32 = (frac * 1000000.0 + 0.5) as i32;
  if (scaled >= 1000000) scaled = 999999;
  let div: i32 = 100000;
  while (div >= 1) {
    let d: i32 = (scaled / div) % 10;
    stdBufByte(buf, 48 + d);
    div /= 10;
  }
}

@inline
function isResultHeaderLine(src: usize, p: i32, lineEnd: i32): bool {
  if (!startsAt(src, lineEnd, p, "// Result:" as ptr<u8>, 10)) return false;
  let after: i32 = skipHws(src, lineEnd, p + 10);
  let trimmedEnd: i32 = trimRightHws(src, after, lineEnd);
  return after >= trimmedEnd;
}

// Parses `// name:`, `// status: correct|incorrect`, `// xfail: true`, and `// Result:` existence.
// Returns 1 if `// Result:` block is present, 0 otherwise.
export function omcParseHeader(
  srcPtr: usize,
  srcLen: i32,
  outNamePtr: usize,
  outNameLenBox: ptr<i32>,
  outStatusBox: ptr<i32>,
  outXfailBox: ptr<i32>
): i32 {
  outNameLenBox[0] = 0;
  outStatusBox[0] = 1; // default correct
  outXfailBox[0] = 0;
  let hasResult: i32 = 0;
  let i: i32 = 0;
  while (i < srcLen) {
    let lineEnd: i32 = i;
    while (lineEnd < srcLen && (load<u8>(srcPtr + (lineEnd as usize)) as i32) != 10) {
      lineEnd += 1;
    }
    let p: i32 = skipHws(srcPtr, lineEnd, i);
    if (startsAt(srcPtr, lineEnd, p, "// name:" as ptr<u8>, 8)) {
      let s: i32 = skipHws(srcPtr, lineEnd, p + 8);
      let e: i32 = trimRightHws(srcPtr, s, lineEnd);
      let nLen: i32 = e - s;
      if (nLen > 0 && nLen < 250) {
        memory.copy(outNamePtr, srcPtr + (s as usize), nLen);
        outNameLenBox[0] = nLen;
      }
    } else if (startsAt(srcPtr, lineEnd, p, "// status:" as ptr<u8>, 10)) {
      let s: i32 = skipHws(srcPtr, lineEnd, p + 10);
      if (startsAt(srcPtr, lineEnd, s, "incorrect" as ptr<u8>, 9)) {
        outStatusBox[0] = 0;
      } else if (startsAt(srcPtr, lineEnd, s, "correct" as ptr<u8>, 7)) {
        outStatusBox[0] = 1;
      }
    } else if (startsAt(srcPtr, lineEnd, p, "// xfail:" as ptr<u8>, 9)) {
      let s: i32 = skipHws(srcPtr, lineEnd, p + 9);
      if (startsAt(srcPtr, lineEnd, s, "true" as ptr<u8>, 4)) outXfailBox[0] = 1;
    } else if (isResultHeaderLine(srcPtr, p, lineEnd)) {
      hasResult = 1;
    }
    i = lineEnd + 1;
  }
  return hasResult;
}

// Fallback: extracts the last top-level `end <Name>;` identifier before `// Result:` if `// name:` is missing.
function fallbackEndName(srcPtr: usize, srcLen: i32, outNamePtr: usize): i32 {
  let lastLen: i32 = 0;
  let i: i32 = 0;
  while (i < srcLen) {
    let lineEnd: i32 = i;
    while (lineEnd < srcLen && (load<u8>(srcPtr + (lineEnd as usize)) as i32) != 10) lineEnd += 1;
    let p: i32 = skipHws(srcPtr, lineEnd, i);
    if (isResultHeaderLine(srcPtr, p, lineEnd)) break;
    if (startsAt(srcPtr, lineEnd, p, "end " as ptr<u8>, 4)) {
      let s: i32 = skipHws(srcPtr, lineEnd, p + 4);
      let e: i32 = s;
      while (e < lineEnd) {
        let ch: i32 = load<u8>(srcPtr + (e as usize)) as i32;
        if ((ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122) || (ch >= 48 && ch <= 57) || ch == 95) {
          e += 1;
        } else break;
      }
      if (e > s && e < 250 + s && e < lineEnd && (load<u8>(srcPtr + (e as usize)) as i32) == 59) {
        memory.copy(outNamePtr, srcPtr + (s as usize), e - s);
        lastLen = e - s;
      }
    }
    i = lineEnd + 1;
  }
  return lastLen;
}

@inline
function isIdentOrDotByte(ch: i32): bool {
  return (ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122) || (ch >= 48 && ch <= 57) || ch == 95 || ch == 46;
}

function isValidClassIdent(p: usize, len: i32): bool {
  if (len <= 0 || len >= 250) return false;
  let c0: i32 = load<u8>(p) as i32;
  if (!((c0 >= 65 && c0 <= 90) || (c0 >= 97 && c0 <= 122) || c0 == 95)) return false;
  for (let i: i32 = 1; i < len; i += 1) {
    if (!isIdentOrDotByte(load<u8>(p + (i as usize)) as i32)) return false;
  }
  return true;
}

function copyIdentFrom(src: usize, limit: i32, start: i32, dst: usize): i32 {
  let s: i32 = skipHws(src, limit, start);
  let e: i32 = s;
  while (e < limit && isIdentOrDotByte(load<u8>(src + (e as usize)) as i32)) e += 1;
  while (e > s && (load<u8>(src + ((e - 1) as usize)) as i32) == 46) e -= 1;
  let n: i32 = e - s;
  if (n > 0 && n < 250 && isValidClassIdent(src + (s as usize), n)) {
    memory.copy(dst, src + (s as usize), n);
    return n;
  }
  return 0;
}

function findSubstringPos(hay: usize, hayLen: i32, needle: ptr<u8>, needleLen: i32): i32 {
  if (needleLen <= 0 || hayLen < needleLen) return -1;
  let lim: i32 = hayLen - needleLen;
  for (let i: i32 = 0; i <= lim; i += 1) {
    if (sliceEq(hay + (i as usize), needleLen, needle as usize, needleLen)) return i;
  }
  return -1;
}

function sourceContainsClassDecl(srcPtr: usize, srcLen: i32, namePtr: usize, nameLen: i32): bool {
  if (!isValidClassIdent(namePtr, nameLen)) return false;
  let leafPtr: usize = namePtr;
  let leafLen: i32 = nameLen;
  for (let i: i32 = nameLen - 1; i >= 0; i -= 1) {
    if ((load<u8>(namePtr + (i as usize)) as i32) == 46) {
      leafPtr = namePtr + ((i + 1) as usize);
      leafLen = nameLen - i - 1;
      break;
    }
  }
  if (leafLen <= 0) return false;
  let i: i32 = 0;
  while (i < srcLen) {
    let lineEnd: i32 = i;
    while (lineEnd < srcLen && (load<u8>(srcPtr + (lineEnd as usize)) as i32) != 10) lineEnd += 1;
    let p: i32 = skipHws(srcPtr, lineEnd, i);
    if (isResultHeaderLine(srcPtr, p, lineEnd)) break;
    if (!startsAt(srcPtr, lineEnd, p, "//" as ptr<u8>, 2)) {
      if (startsAt(srcPtr, lineEnd, p, "end " as ptr<u8>, 4)) {
        let s: i32 = skipHws(srcPtr, lineEnd, p + 4);
        if (s + leafLen <= lineEnd && sliceEq(srcPtr + (s as usize), leafLen, leafPtr, leafLen)) {
          let after: i32 = skipHws(srcPtr, lineEnd, s + leafLen);
          if (after < lineEnd && (load<u8>(srcPtr + (after as usize)) as i32) == 59) return true;
        }
      }
      // Also match `class|model|block|record|connector|package|function|type <leaf>` (e.g. short class `type Foo = ...;` or `model A = B;`)
      let scan: i32 = p;
      while (scan + leafLen <= lineEnd) {
        let kwLen: i32 = 0;
        if (startsAt(srcPtr, lineEnd, scan, "model " as ptr<u8>, 6)) kwLen = 6;
        else if (startsAt(srcPtr, lineEnd, scan, "class " as ptr<u8>, 6)) kwLen = 6;
        else if (startsAt(srcPtr, lineEnd, scan, "block " as ptr<u8>, 6)) kwLen = 6;
        else if (startsAt(srcPtr, lineEnd, scan, "record " as ptr<u8>, 7)) kwLen = 7;
        else if (startsAt(srcPtr, lineEnd, scan, "connector " as ptr<u8>, 10)) kwLen = 10;
        else if (startsAt(srcPtr, lineEnd, scan, "package " as ptr<u8>, 8)) kwLen = 8;
        else if (startsAt(srcPtr, lineEnd, scan, "function " as ptr<u8>, 9)) kwLen = 9;
        else if (startsAt(srcPtr, lineEnd, scan, "type " as ptr<u8>, 5)) kwLen = 5;
        if (kwLen > 0 && (scan == p || !isIdentOrDotByte(load<u8>(srcPtr + ((scan - 1) as usize)) as i32))) {
          let ns: i32 = skipHws(srcPtr, lineEnd, scan + kwLen);
          if (ns + leafLen <= lineEnd && sliceEq(srcPtr + (ns as usize), leafLen, leafPtr, leafLen)) {
            let afterN: i32 = ns + leafLen;
            if (afterN == lineEnd || !isIdentOrDotByte(load<u8>(srcPtr + (afterN as usize)) as i32)) return true;
          }
        }
        scan += 1;
      }
    }
    i = lineEnd + 1;
  }
  return false;
}

function resolveOmcTargetAndStatus(
  srcPtr: usize,
  srcLen: i32,
  hasResult: i32,
  nameBuf: usize,
  nameLenBox: ptr<i32>,
  statusBox: ptr<i32>
): void {
  let mark: usize = scratchMark();
  let resClassBuf: usize = scratchAlloc(256);
  let resClassLen: i32 = 0;
  let resFnBuf: usize = scratchAlloc(256);
  let resFnLen: i32 = 0;
  let resErrBuf: usize = scratchAlloc(256);
  let resErrLen: i32 = 0;
  let seenExecFailed: bool = false;
  let seenFlatModel: bool = false;

  if (hasResult != 0) {
    let inResult: bool = false;
    let i: i32 = 0;
    while (i < srcLen) {
      let lineEnd: i32 = i;
      while (lineEnd < srcLen && (load<u8>(srcPtr + (lineEnd as usize)) as i32) != 10) lineEnd += 1;
      let p: i32 = skipHws(srcPtr, lineEnd, i);
      if (!inResult) {
        if (isResultHeaderLine(srcPtr, p, lineEnd)) inResult = true;
        i = lineEnd + 1;
        continue;
      }
      if (!startsAt(srcPtr, lineEnd, p, "//" as ptr<u8>, 2)) break;
      let bs: i32 = skipHws(srcPtr, lineEnd, p + 2);
      let be: i32 = trimRightHws(srcPtr, bs, lineEnd);
      if (startsAt(srcPtr, be, bs, "endResult" as ptr<u8>, 9)) break;

      if (startsAt(srcPtr, be, bs, "Execution failed!" as ptr<u8>, 17)) {
        seenExecFailed = true;
      } else if (startsAt(srcPtr, be, bs, "class " as ptr<u8>, 6)) {
        seenFlatModel = true;
        if (resClassLen == 0) resClassLen = copyIdentFrom(srcPtr, be, bs + 6, resClassBuf);
      } else if (startsAt(srcPtr, be, bs, "fclass " as ptr<u8>, 7)) {
        seenFlatModel = true;
        if (resClassLen == 0) resClassLen = copyIdentFrom(srcPtr, be, bs + 7, resClassBuf);
      } else if (startsAt(srcPtr, be, bs, "function " as ptr<u8>, 9)) {
        seenFlatModel = true;
        if (resFnLen == 0) resFnLen = copyIdentFrom(srcPtr, be, bs + 9, resFnBuf);
      }

      if (resErrLen == 0 && be > bs) {
        let ciPos: i32 = findSubstringPos(srcPtr + (bs as usize), be - bs, "Cannot instantiate " as ptr<u8>, 19);
        if (ciPos >= 0) resErrLen = copyIdentFrom(srcPtr, be, bs + ciPos + 19, resErrBuf);
      }
      if (resErrLen == 0 && be > bs) {
        let efPos: i32 = findSubstringPos(srcPtr + (bs as usize), be - bs, "Error occurred while flattening model " as ptr<u8>, 38);
        if (efPos >= 0) resErrLen = copyIdentFrom(srcPtr, be, bs + efPos + 38, resErrBuf);
      }
      i = lineEnd + 1;
    }
  }

  if (seenExecFailed && !seenFlatModel) {
    statusBox[0] = 0;
  }

  let resolved: bool = false;
  // Explicit `-i=<Class>` flag takes priority when present.
  let iFlagPos: i32 = findSubstringPos(srcPtr, srcLen, "-i=" as ptr<u8>, 3);
  if (iFlagPos >= 0) {
    let iLen: i32 = copyIdentFrom(srcPtr, srcLen, iFlagPos + 3, resClassBuf);
    if (iLen > 0) {
      memory.copy(nameBuf, resClassBuf, iLen);
      nameLenBox[0] = iLen;
      resolved = true;
    }
  }

  if (!resolved) {
    if (seenExecFailed && resErrLen > 0) {
      memory.copy(nameBuf, resErrBuf, resErrLen);
      nameLenBox[0] = resErrLen;
      resolved = true;
    } else if (resClassLen > 0) {
      memory.copy(nameBuf, resClassBuf, resClassLen);
      nameLenBox[0] = resClassLen;
      resolved = true;
    } else if (resErrLen > 0) {
      memory.copy(nameBuf, resErrBuf, resErrLen);
      nameLenBox[0] = resErrLen;
      resolved = true;
    }
  }

  if (!resolved) {
    if (nameLenBox[0] > 0 && sourceContainsClassDecl(srcPtr, srcLen, nameBuf, nameLenBox[0])) {
      resolved = true;
    } else if (resFnLen > 0) {
      memory.copy(nameBuf, resFnBuf, resFnLen);
      nameLenBox[0] = resFnLen;
      resolved = true;
    } else {
      nameLenBox[0] = fallbackEndName(srcPtr, srcLen, nameBuf);
    }
  }
  scratchReset(mark);
}

struct StrList {
  interner: usize;
  ids: ptr<i32>;
  count: i32;
  cap: i32;
}

function strListNew(interner: usize): StrList {
  let l: StrList = alloc(sizeof(StrList)) as StrList;
  l.interner = interner;
  l.cap = 64;
  l.count = 0;
  l.ids = alloc(l.cap * 4) as ptr<i32>;
  return l;
}

function strListPush(l: StrList, ptr: usize, len: i32): void {
  if (len <= 0) return;
  if (l.count >= l.cap) {
    let nc: i32 = l.cap * 2;
    let na: ptr<i32> = alloc(nc * 4) as ptr<i32>;
    memory.copy(na as usize, l.ids as usize, l.count * 4);
    l.ids = na;
    l.cap = nc;
  }
  l.ids[l.count] = stringInternerIntern(l.interner, ptr, len);
  l.count += 1;
}

struct DiagExpectList {
  interner: usize;
  codes: ptr<i32>;
  msgIds: ptr<i32>;
  count: i32;
  cap: i32;
}

function diagExpectNew(interner: usize): DiagExpectList {
  let d: DiagExpectList = alloc(sizeof(DiagExpectList)) as DiagExpectList;
  d.interner = interner;
  d.cap = 16;
  d.count = 0;
  d.codes = alloc(d.cap * 4) as ptr<i32>;
  d.msgIds = alloc(d.cap * 4) as ptr<i32>;
  return d;
}

function diagExpectPush(d: DiagExpectList, code: i32, msgPtr: usize, msgLen: i32): void {
  if (d.count >= d.cap) {
    let nc: i32 = d.cap * 2;
    let ncArr: ptr<i32> = alloc(nc * 4) as ptr<i32>;
    let nmArr: ptr<i32> = alloc(nc * 4) as ptr<i32>;
    memory.copy(ncArr as usize, d.codes as usize, d.count * 4);
    memory.copy(nmArr as usize, d.msgIds as usize, d.count * 4);
    d.codes = ncArr;
    d.msgIds = nmArr;
    d.cap = nc;
  }
  d.codes[d.count] = code;
  d.msgIds[d.count] = stringInternerIntern(d.interner, msgPtr, msgLen) if msgLen > 0 else -1;
  d.count += 1;
}

function isTightPunct(ch: i32): bool {
  return ch == 61 || ch == 40 || ch == 41 || ch == 44 || ch == 91 || ch == 93 ||
    ch == 43 || ch == 45 || ch == 42 || ch == 47 || ch == 94 || ch == 60 || ch == 62;
}

// Normalizes a flat Modelica declaration or equation line:
// trims whitespace & trailing `;`, strips trailing description string `"..."`,
// collapses internal whitespace, and removes spaces around operators/delimiters.
function normalizeFlatLine(src: usize, start: i32, end: i32): usize {
  let s: i32 = skipHws(src, end, start);
  let e: i32 = trimRightHws(src, s, end);
  if (e > s && (load<u8>(src + ((e - 1) as usize)) as i32) == 59) {
    e = trimRightHws(src, s, e - 1);
  }
  // Strip trailing Modelica description string `"..."` (e.g. `Real g = 9.81 "Gravity"`).
  if (e > s && (load<u8>(src + ((e - 1) as usize)) as i32) == 34) {
    let q: i32 = e - 2;
    while (q >= s) {
      if ((load<u8>(src + (q as usize)) as i32) == 34 && (q == s || (load<u8>(src + ((q - 1) as usize)) as i32) != 92)) {
        let beforeQ: i32 = trimRightHws(src, s, q);
        // Only strip if preceded by identifier/digit/paren/bracket (not `=` or `(`).
        if (beforeQ > s) {
          let prevCh: i32 = load<u8>(src + ((beforeQ - 1) as usize)) as i32;
          if (prevCh != 61 && prevCh != 40 && prevCh != 44) {
            e = beforeQ;
          }
        }
        break;
      }
      q -= 1;
    }
  }

  let out: usize = stdBufNew(e - s + 8);
  let i: i32 = s;
  let inQuote: bool = false;
  let pendingSpace: bool = false;
  while (i < e) {
    let ch: i32 = load<u8>(src + (i as usize)) as i32;
    if (inQuote) {
      stdBufByte(out, ch);
      if (ch == 92 && i + 1 < e) {
        i += 1;
        stdBufByte(out, load<u8>(src + (i as usize)) as i32);
      } else if (ch == 34) {
        inQuote = false;
      }
      i += 1;
      continue;
    }
    if (ch == 34) {
      if (pendingSpace && stdBufLen(out) > 0) {
        let prev: i32 = load<u8>(stdBufDataPtr(out) + ((stdBufLen(out) - 1) as usize)) as i32;
        if (!isTightPunct(prev)) stdBufByte(out, 32);
      }
      pendingSpace = false;
      inQuote = true;
      stdBufByte(out, ch);
      i += 1;
      continue;
    }
    if (ch == 32 || ch == 9 || ch == 13) {
      pendingSpace = true;
      i += 1;
      continue;
    }
    if (isTightPunct(ch)) {
      pendingSpace = false;
      stdBufByte(out, ch);
      i += 1;
      continue;
    }
    if (pendingSpace && stdBufLen(out) > 0) {
      let prev: i32 = load<u8>(stdBufDataPtr(out) + ((stdBufLen(out) - 1) as usize)) as i32;
      if (!isTightPunct(prev)) stdBufByte(out, 32);
    }
    pendingSpace = false;
    stdBufByte(out, ch);
    i += 1;
  }
  return out;
}

function isOuterEndLine(src: usize, s: i32, e: i32): bool {
  if (!startsAt(src, e, s, "end " as ptr<u8>, 4)) return false;
  if (startsAt(src, e, s, "end if" as ptr<u8>, 6)) return false;
  if (startsAt(src, e, s, "end when" as ptr<u8>, 8)) return false;
  if (startsAt(src, e, s, "end for" as ptr<u8>, 7)) return false;
  if (startsAt(src, e, s, "end while" as ptr<u8>, 9)) return false;
  return true;
}

function feedFlatLine(src: usize, s: i32, e: i32, section: i32, varsList: StrList, eqsList: StrList): i32 {
  let ls: i32 = skipHws(src, e, s);
  let le: i32 = trimRightHws(src, ls, e);
  if (le <= ls) return section;
  if (section == 0) {
    if (startsAt(src, le, ls, "class " as ptr<u8>, 6) || startsAt(src, le, ls, "fclass " as ptr<u8>, 7)) {
      return 1;
    }
  }
  if (startsAt(src, le, ls, "initial equation" as ptr<u8>, 16) || startsAt(src, le, ls, "equation" as ptr<u8>, 8)) {
    return 2;
  }
  if (startsAt(src, le, ls, "initial algorithm" as ptr<u8>, 17) || startsAt(src, le, ls, "algorithm" as ptr<u8>, 9)) {
    return 3;
  }
  if (isOuterEndLine(src, ls, le)) {
    return 4;
  }
  if (section == 1) {
    let nb: usize = normalizeFlatLine(src, ls, le);
    strListPush(varsList, stdBufDataPtr(nb), stdBufLen(nb));
  } else if (section == 2 || section == 3) {
    let nb: usize = normalizeFlatLine(src, ls, le);
    strListPush(eqsList, stdBufDataPtr(nb), stdBufLen(nb));
  }
  return section;
}

// Parses `// Result:` block for `status == 1` (vars/eqs from fclass/class) or `status == 0` (diagnostics).
function parseResultBlock(
  src: usize,
  srcLen: i32,
  status: i32,
  varsList: StrList,
  eqsList: StrList,
  diagList: DiagExpectList
): void {
  let inResult: bool = false;
  let section: i32 = 0;

  let i: i32 = 0;
  while (i < srcLen) {
    let lineEnd: i32 = i;
    while (lineEnd < srcLen && (load<u8>(src + (lineEnd as usize)) as i32) != 10) lineEnd += 1;
    let p: i32 = skipHws(src, lineEnd, i);

    if (!inResult) {
      if (isResultHeaderLine(src, p, lineEnd)) {
        inResult = true;
      }
      i = lineEnd + 1;
      continue;
    }

    if (!startsAt(src, lineEnd, p, "//" as ptr<u8>, 2)) break;
    let bodyStart: i32 = p + 2;
    if (bodyStart < lineEnd && (load<u8>(src + (bodyStart as usize)) as i32) == 32) bodyStart += 1;
    let bs: i32 = skipHws(src, lineEnd, bodyStart);
    let be: i32 = trimRightHws(src, bs, lineEnd);

    if (startsAt(src, be, bs, "endResult" as ptr<u8>, 9)) break;

    if (status == 1) {
      section = feedFlatLine(src, bs, be, section, varsList, eqsList);
    } else if (be > bs) {
      // Skip OMC CLI boilerplate lines.
      let skipLine: bool =
        startsAt(src, be, bs, "Error processing file:" as ptr<u8>, 22) ||
        startsAt(src, be, bs, "# " as ptr<u8>, 2) ||
        startsAt(src, be, bs, "Execution failed!" as ptr<u8>, 17) ||
        startsAt(src, be, bs, "Error: Error occurred while flattening" as ptr<u8>, 38);
      if (!skipLine) {
        let cur: i32 = bs;
        // Strip optional `[file:line:col-...]` location prefix.
        if ((load<u8>(src + (cur as usize)) as i32) == 91) {
          let closeIdx: i32 = cur + 1;
          while (closeIdx < be && (load<u8>(src + (closeIdx as usize)) as i32) != 93) closeIdx += 1;
          if (closeIdx < be) cur = skipHws(src, be, closeIdx + 1);
        }
        // Strip optional severity prefix (`Error:`, `Warning:`, `Info:`).
        if (startsAt(src, be, cur, "Error:" as ptr<u8>, 6)) cur = skipHws(src, be, cur + 6);
        else if (startsAt(src, be, cur, "Warning:" as ptr<u8>, 8)) cur = skipHws(src, be, cur + 8);
        else if (startsAt(src, be, cur, "Info:" as ptr<u8>, 5)) cur = skipHws(src, be, cur + 5);

        // Extract optional `[MXXXX]` code.
        let code: i32 = 0;
        if (cur + 6 < be && (load<u8>(src + (cur as usize)) as i32) == 91 && (load<u8>(src + ((cur + 1) as usize)) as i32) == 77) {
          let k: i32 = cur + 2;
          let digitsOk: bool = true;
          let cval: i32 = 0;
          while (k < be && (load<u8>(src + (k as usize)) as i32) != 93) {
            let ch: i32 = load<u8>(src + (k as usize)) as i32;
            if (ch >= 48 && ch <= 57) cval = cval * 10 + (ch - 48);
            else { digitsOk = false; break; }
            k += 1;
          }
          if (digitsOk && k < be && (load<u8>(src + (k as usize)) as i32) == 93) {
            code = cval;
            cur = skipHws(src, be, k + 1);
          }
        }
        let msgEnd: i32 = be;
        if (msgEnd > cur && (load<u8>(src + ((msgEnd - 1) as usize)) as i32) == 46) msgEnd -= 1;
        if (code > 0 || msgEnd > cur) {
          diagExpectPush(diagList, code, src + (cur as usize), msgEnd - cur);
        }
      }
    }

    i = lineEnd + 1;
  }
}

// Parses `daePrintFlatMo(bp)` output, handling both byte 10 and literal `\n` (`\` + `n`) line breaks.
function parseActualFlatMo(flatBuf: usize, varsList: StrList, eqsList: StrList): void {
  let p: usize = stdBufDataPtr(flatBuf);
  let n: i32 = stdBufLen(flatBuf);
  let section: i32 = 0;

  let i: i32 = 0;
  let lineStart: i32 = 0;
  while (i < n) {
    let ch: i32 = load<u8>(p + (i as usize)) as i32;
    if (ch == 10) {
      section = feedFlatLine(p, lineStart, i, section, varsList, eqsList);
      i += 1;
      lineStart = i;
      continue;
    }
    if (ch == 92 && i + 1 < n && (load<u8>(p + ((i + 1) as usize)) as i32) == 110) {
      section = feedFlatLine(p, lineStart, i, section, varsList, eqsList);
      i += 2;
      lineStart = i;
      continue;
    }
    i += 1;
  }
  if (lineStart < n) {
    feedFlatLine(p, lineStart, n, section, varsList, eqsList);
  }
}

function compareStrListsUnordered(
  expL: StrList,
  actL: StrList,
  tagPtr: ptr<u8>,
  tagLen: i32,
  diffBuf: usize,
  diffCountBox: ptr<i32>
): bool {
  let mark: usize = scratchMark();
  defer scratchReset(mark);
  let actMatched: ptr<u8> = scratchAlloc(actL.count if actL.count > 0 else 1) as ptr<u8>;
  let ok: bool = true;

  for (let i: i32 = 0; i < expL.count; i += 1) {
    let eid: i32 = expL.ids[i];
    let hit: i32 = -1;
    for (let j: i32 = 0; j < actL.count; j += 1) {
      if (actMatched[j] == 0 && actL.ids[j] == eid) {
        hit = j;
        break;
      }
    }
    if (hit >= 0) {
      actMatched[hit] = 1;
    } else {
      ok = false;
      if (diffCountBox[0] < 8) {
        stdBufStr(diffBuf, "  - exp " as ptr<u8>);
        stdBufSlice(diffBuf, tagPtr as usize, tagLen);
        stdBufStr(diffBuf, ": " as ptr<u8>);
        stdBufSlice(diffBuf, stringInternerPtr(expL.interner, eid), stringInternerLen(expL.interner, eid));
        stdBufByte(diffBuf, 10);
        diffCountBox[0] += 1;
      }
    }
  }

  for (let j: i32 = 0; j < actL.count; j += 1) {
    if (actMatched[j] == 0) {
      ok = false;
      if (diffCountBox[0] < 8) {
        let aid: i32 = actL.ids[j];
        stdBufStr(diffBuf, "  + act " as ptr<u8>);
        stdBufSlice(diffBuf, tagPtr as usize, tagLen);
        stdBufStr(diffBuf, ": " as ptr<u8>);
        stdBufSlice(diffBuf, stringInternerPtr(actL.interner, aid), stringInternerLen(actL.interner, aid));
        stdBufByte(diffBuf, 10);
        diffCountBox[0] += 1;
      }
    }
  }
  return ok;
}

function compareExactResult(
  srcBuf: usize,
  srcLen: i32,
  status: i32,
  bp: usize,
  diagBufPtr: usize,
  diffBuf: usize
): bool {
  let interner: usize = stringInternerNew(0, 128, 8192);
  let expVars: StrList = strListNew(interner);
  let expEqs: StrList = strListNew(interner);
  let expDiags: DiagExpectList = diagExpectNew(interner);
  parseResultBlock(srcBuf, srcLen, status, expVars, expEqs, expDiags);

  if (status == 1) {
    let dc: i32 = diagBufCount(diagBufPtr);
    if (dc > 0) {
      stdBufStr(diffBuf, "  + unexpected diag: M" as ptr<u8>);
      stdBufI32(diffBuf, diagBufCode(diagBufPtr, 0));
      stdBufStr(diffBuf, ": " as ptr<u8>);
      stdBufSlice(diffBuf, diagBufMsgPtr(diagBufPtr, 0), diagBufMsgLen(diagBufPtr, 0));
      stdBufByte(diffBuf, 10);
      return false;
    }
    let flatBuf: usize = daePrintFlatMo(bp);
    let actVars: StrList = strListNew(interner);
    let actEqs: StrList = strListNew(interner);
    parseActualFlatMo(flatBuf, actVars, actEqs);
    let mark: usize = scratchMark();
    defer scratchReset(mark);
    let diffCountBox: ptr<i32> = scratchAlloc(4) as ptr<i32>;
    diffCountBox[0] = 0;
    let vOk: bool = compareStrListsUnordered(expVars, actVars, "var" as ptr<u8>, 3, diffBuf, diffCountBox);
    let eOk: bool = compareStrListsUnordered(expEqs, actEqs, "eq" as ptr<u8>, 2, diffBuf, diffCountBox);
    return vOk && eOk;
  }

  // status == 0 (incorrect): compare expected diagnostics against diagBuf.
  let dc: i32 = diagBufCount(diagBufPtr);
  if (dc <= 0) {
    stdBufStr(diffBuf, "  - expected diagnostics, got 0" as ptr<u8>);
    stdBufByte(diffBuf, 10);
    return false;
  }
  if (expDiags.count == 0) return true;

  let allMatched: bool = true;
  let shown: i32 = 0;
  for (let ei: i32 = 0; ei < expDiags.count; ei += 1) {
    let expCode: i32 = expDiags.codes[ei];
    let expMsgId: i32 = expDiags.msgIds[ei];
    let expMsgPtr: usize = stringInternerPtr(interner, expMsgId) if expMsgId >= 0 else 0;
    let expMsgLen: i32 = stringInternerLen(interner, expMsgId) if expMsgId >= 0 else 0;
    let matched: bool = false;
    for (let di: i32 = 0; di < dc; di += 1) {
      let ac: i32 = diagBufCode(diagBufPtr, di);
      let mp: usize = diagBufMsgPtr(diagBufPtr, di);
      let ml: i32 = diagBufMsgLen(diagBufPtr, di);
      let mlTrim: i32 = (ml - 1) if (ml > 0 && (load<u8>(mp + ((ml - 1) as usize)) as i32) == 46) else ml;
      if (expCode > 0 && ac != expCode) continue;
      if (expMsgLen <= 0) {
        matched = true;
        break;
      }
      if (containsCaseInsensitive(mp, ml, expMsgPtr, expMsgLen) ||
          (mlTrim > 0 && containsCaseInsensitive(expMsgPtr, expMsgLen, mp, mlTrim))) {
        matched = true;
        break;
      }
    }
    if (!matched) {
      allMatched = false;
      if (shown < 4) {
        stdBufStr(diffBuf, "  - exp diag: " as ptr<u8>);
        if (expCode > 0) {
          stdBufStr(diffBuf, "[M" as ptr<u8>);
          stdBufI32(diffBuf, expCode);
          stdBufStr(diffBuf, "] " as ptr<u8>);
        }
        if (expMsgLen > 0) stdBufSlice(diffBuf, expMsgPtr, expMsgLen);
        stdBufByte(diffBuf, 10);
        shown += 1;
      }
    }
  }
  if (!allMatched) {
    let lim: i32 = dc if dc < 4 else 4;
    for (let di: i32 = 0; di < lim; di += 1) {
      stdBufStr(diffBuf, "  + act diag: M" as ptr<u8>);
      stdBufI32(diffBuf, diagBufCode(diagBufPtr, di));
      stdBufStr(diffBuf, ": " as ptr<u8>);
      stdBufSlice(diffBuf, diagBufMsgPtr(diagBufPtr, di), diagBufMsgLen(diagBufPtr, di));
      stdBufByte(diffBuf, 10);
    }
  }
  return allMatched;
}

export function omcRunSingleFileEx(pathPtr: usize, pathLen: i32, verbose: bool, exact: bool): i32 {
  let mark: usize = scratchMark();
  defer scratchReset(mark);
  let srcLenBox: ptr<i32> = scratchAlloc(4) as ptr<i32>;
  let srcBuf: usize = readFileDyn(pathPtr, pathLen, srcLenBox);
  let srcLen: i32 = srcLenBox[0];
  if (srcBuf == 0 || srcLen < 0) return 1;

  let nameBuf: usize = scratchAlloc(256);
  let nameLenBox: ptr<i32> = scratchAlloc(4) as ptr<i32>;
  let statusBox: ptr<i32> = scratchAlloc(4) as ptr<i32>;
  let xfailBox: ptr<i32> = scratchAlloc(4) as ptr<i32>;
  let hasResult: i32 = omcParseHeader(srcBuf, srcLen, nameBuf, nameLenBox, statusBox, xfailBox);
  resolveOmcTargetAndStatus(srcBuf, srcLen, hasResult, nameBuf, nameLenBox, statusBox);
  if (nameLenBox[0] == 0) return 2 if xfailBox[0] != 0 else 1;

  let bp: usize = moFlattenClass(srcBuf, srcLen, nameBuf, nameLenBox[0], MO_ARRAY_SCALARIZE);
  let b: DaeBuilder = bp as DaeBuilder;
  let dc: i32 = diagBufCount(b.diagBufPtr);

  let ok: bool = false;
  let diffBuf: usize = 0;
  if (exact && hasResult != 0) {
    diffBuf = stdBufNew(256);
    ok = compareExactResult(srcBuf, srcLen, statusBox[0], bp, b.diagBufPtr, diffBuf);
  } else if (statusBox[0] == 1) {
    if (dc == 0 && (b.varCount > 0 || b.eqCount > 0)) {
      ok = true;
    } else if (dc == 0 && hasResult != 0) {
      let interner: usize = stringInternerNew(0, 32, 2048);
      let expVars: StrList = strListNew(interner);
      let expEqs: StrList = strListNew(interner);
      let expDiags: DiagExpectList = diagExpectNew(interner);
      parseResultBlock(srcBuf, srcLen, 1, expVars, expEqs, expDiags);
      ok = expVars.count == 0;
    }
  } else {
    ok = dc > 0 || (b.varCount == 0 && b.eqCount == 0);
  }

  let resCode: i32 = 0 if ok else (2 if xfailBox[0] != 0 else 1);
  if (verbose) {
    let msg: StdBuf = stdBufNew(384);
    if (resCode == 0) stdBufStr(msg, "[PASS] " as ptr<u8>);
    else if (resCode == 2) stdBufStr(msg, "[XFAIL] " as ptr<u8>);
    else stdBufStr(msg, "[FAIL] " as ptr<u8>);
    stdBufSlice(msg, nameBuf, nameLenBox[0]);
    stdBufStr(msg, " (vars=" as ptr<u8>);
    stdBufI32(msg, b.varCount);
    stdBufStr(msg, ", eqs=" as ptr<u8>);
    stdBufI32(msg, b.eqCount);
    stdBufStr(msg, ", diags=" as ptr<u8>);
    stdBufI32(msg, dc);
    stdBufStr(msg, ") " as ptr<u8>);
    stdBufSlice(msg, pathPtr, pathLen);
    stdBufByte(msg, 10);
    host_print(stdBufDataPtr(msg), stdBufLen(msg));
    if (resCode == 1 && diffBuf != 0 && stdBufLen(diffBuf) > 0) {
      host_print(stdBufDataPtr(diffBuf), stdBufLen(diffBuf));
    }
  }
  return resCode;
}

// Returns: 0 = PASS, 1 = FAIL, 2 = XFAIL (expected failure).
export function omcRunSingleFile(pathPtr: usize, pathLen: i32, verbose: bool): i32 {
  return omcRunSingleFileEx(pathPtr, pathLen, verbose, false);
}

struct OmcStats {
  passed: i32;
  failed: i32;
  xfail: i32;
  limit: i32;
  seen: i32;
  exact: i32;
}

function endsWithMo(p: usize, len: i32): bool {
  return len >= 3 &&
    load<u8>(p + ((len - 3) as usize)) == 46 &&
    load<u8>(p + ((len - 2) as usize)) == 109 &&
    load<u8>(p + ((len - 1) as usize)) == 111;
}

function walkOmcPath(pathPtr: usize, pathLen: i32, st: OmcStats): void {
  if (st.seen >= st.limit) return;
  let mark: usize = scratchMark();
  defer scratchReset(mark);
  let dirCap: i32 = 65536;
  let dirBuf: usize = scratchAlloc(dirCap);
  let nBytes: i32 = host_list_dir(pathPtr, pathLen, dirBuf, dirCap);
  if (nBytes < 0) {
    if (endsWithMo(pathPtr, pathLen)) {
      st.seen += 1;
      let rc: i32 = omcRunSingleFileEx(pathPtr, pathLen, true, st.exact != 0);
      if (rc == 0) st.passed += 1;
      else if (rc == 2) st.xfail += 1;
      else st.failed += 1;
    }
    return;
  }

  let i: i32 = 0;
  while (i < nBytes && st.seen < st.limit) {
    let eEnd: i32 = i;
    while (eEnd < nBytes && (load<u8>(dirBuf + (eEnd as usize)) as i32) != 10) eEnd += 1;
    let eLen: i32 = eEnd - i;
    if (eLen > 0) {
      let isDir: bool = (load<u8>(dirBuf + ((eEnd - 1) as usize)) as i32) == 47;
      let segLen: i32 = eLen - 1 if isDir else eLen;
      let childB: StdBuf = stdBufNew(pathLen + segLen + 4);
      stdBufSlice(childB, pathPtr, pathLen);
      if (pathLen > 0 && (load<u8>(pathPtr + ((pathLen - 1) as usize)) as i32) != 47) {
        stdBufByte(childB, 47);
      }
      stdBufSlice(childB, dirBuf + (i as usize), segLen);
      if (isDir) {
        walkOmcPath(stdBufDataPtr(childB), stdBufLen(childB), st);
      } else if (endsWithMo(dirBuf + (i as usize), segLen)) {
        st.seen += 1;
        let rc: i32 = omcRunSingleFileEx(stdBufDataPtr(childB), stdBufLen(childB), true, st.exact != 0);
        if (rc == 0) st.passed += 1;
        else if (rc == 2) st.xfail += 1;
        else st.failed += 1;
      }
    }
    i = eEnd + 1;
  }
}

function compareSimWithOmcCsv(
  csvPtr: usize,
  csvLen: i32,
  mPtr: usize,
  simActiveCount: i32,
  tEnd: f64,
  steps: i32,
  outStates: ptr<f64>
): void {
  if (csvPtr == 0 || csvLen <= 0) {
    let msg: ptr<u8> = "SIM vs OMC: OMC CSV missing or empty\n" as ptr<u8>;
    host_print(msg as usize, 37);
    return;
  }

  let headerEnd: i32 = 0;
  while (headerEnd < csvLen && (load<u8>(csvPtr + (headerEnd as usize)) as i32) != 10) headerEnd += 1;

  let mark: usize = scratchMark();
  defer scratchReset(mark);
  let maxCols: i32 = 512;
  let colNameOffs: ptr<i32> = scratchAlloc(maxCols * 4) as ptr<i32>;
  let colNameLens: ptr<i32> = scratchAlloc(maxCols * 4) as ptr<i32>;
  let colVarIds: ptr<i32> = scratchAlloc(maxCols * 4) as ptr<i32>;
  let colActIdx: ptr<i32> = scratchAlloc(maxCols * 4) as ptr<i32>;
  let lastVals: ptr<f64> = scratchAlloc(maxCols * 8) as ptr<f64>;
  let colCount: i32 = 0;

  let pos: i32 = 0;
  while (pos <= headerEnd && colCount < maxCols) {
    let cEnd: i32 = pos;
    let inQ: bool = false;
    while (cEnd < headerEnd) {
      let ch: i32 = load<u8>(csvPtr + (cEnd as usize)) as i32;
      if (ch == 34) inQ = !inQ;
      else if (ch == 44 && !inQ) break;
      cEnd += 1;
    }
    let ns: i32 = skipHws(csvPtr, cEnd, pos);
    let ne: i32 = trimRightHws(csvPtr, ns, cEnd);
    if (ne - ns >= 2 && (load<u8>(csvPtr + (ns as usize)) as i32) == 34 && (load<u8>(csvPtr + ((ne - 1) as usize)) as i32) == 34) {
      ns += 1;
      ne -= 1;
    }
    colNameOffs[colCount] = ns;
    colNameLens[colCount] = ne - ns;
    let vid: i32 = -1;
    if (colCount > 0 && ne > ns) {
      vid = daeFindVar(mPtr, csvPtr + (ns as usize), ne - ns);
    }
    colVarIds[colCount] = vid;
    colActIdx[colCount] = daeActiveIndexOfVar(mPtr, vid) if vid >= 0 else -1;
    lastVals[colCount] = 0.0;
    colCount += 1;
    pos = cEnd + 1;
    if (cEnd >= headerEnd) break;
  }

  let dt: f64 = (tEnd / (steps as f64)) if steps > 0 else 1.0;
  let rowIdx: i32 = 0;
  let sqErrSum: f64 = 0.0;
  let rmseSamples: i32 = 0;
  let lastStepMatched: i32 = -1;
  let rStart: i32 = headerEnd + 1;

  while (rStart < csvLen) {
    let rEnd: i32 = rStart;
    while (rEnd < csvLen && (load<u8>(csvPtr + (rEnd as usize)) as i32) != 10) rEnd += 1;
    let ts: i32 = skipHws(csvPtr, rEnd, rStart);
    let te: i32 = trimRightHws(csvPtr, ts, rEnd);
    if (te > ts) {
      let col: i32 = 0;
      let cp: i32 = ts;
      let stepMatch: i32 = -1;
      while (cp <= te && col < colCount) {
        let ce: i32 = cp;
        while (ce < te && (load<u8>(csvPtr + (ce as usize)) as i32) != 44) ce += 1;
        let v: f64 = parseF64Slice(csvPtr as ptr<u8>, cp, ce);
        lastVals[col] = v;
        if (col == 0) {
          if (v > 0.0 && dt > 0.0) {
            let cand: i32 = ((v / dt + 0.5) as i32) - 1;
            if (cand >= 0 && cand < steps && cand > lastStepMatched) {
              let tTarget: f64 = ((cand + 1) as f64) * dt;
              let td: f64 = v - tTarget;
              if (td < 0.0) td = -td;
              if (td <= 0.25 * dt) {
                stepMatch = cand;
                lastStepMatched = cand;
              }
            }
          }
        } else if (stepMatch >= 0) {
          let aIdx: i32 = colActIdx[col];
          if (aIdx >= 0 && aIdx < simActiveCount) {
            let msxVal: f64 = outStates[stepMatch * simActiveCount + aIdx];
            let diff: f64 = msxVal - v;
            sqErrSum += diff * diff;
            rmseSamples += 1;
          }
        }
        col += 1;
        cp = ce + 1;
        if (ce >= te) break;
      }
      rowIdx += 1;
    }
    rStart = rEnd + 1;
  }

  let matchedVars: i32 = 0;
  let maxFinalDiff: f64 = 0.0;
  let worstCol: i32 = -1;
  for (let c: i32 = 1; c < colCount; c += 1) {
    let vid: i32 = colVarIds[c];
    if (vid >= 0) {
      matchedVars += 1;
      let msxFinal: f64 = daeGetState(mPtr, vid);
      let d: f64 = msxFinal - lastVals[c];
      if (d < 0.0) d = -d;
      if (d > maxFinalDiff) {
        maxFinalDiff = d;
        worstCol = c;
      }
    }
  }

  let rmse: f64 = sqrtF64(sqErrSum / (rmseSamples as f64)) if rmseSamples > 0 else 0.0;
  let out: StdBuf = stdBufNew(256);
  stdBufStr(out, "SIM vs OMC: rows=" as ptr<u8>);
  stdBufI32(out, rowIdx);
  stdBufStr(out, ", matchedVars=" as ptr<u8>);
  stdBufI32(out, matchedVars);
  stdBufStr(out, ", rmse=" as ptr<u8>);
  bufF64(out, rmse);
  stdBufStr(out, ", maxFinalDiff=" as ptr<u8>);
  bufF64(out, maxFinalDiff);
  if (worstCol >= 0) {
    stdBufStr(out, " (worst=" as ptr<u8>);
    stdBufSlice(out, csvPtr + (colNameOffs[worstCol] as usize), colNameLens[worstCol]);
    stdBufByte(out, 41);
  }
  stdBufByte(out, 10);
  host_print(stdBufDataPtr(out), stdBufLen(out));
}

export function mslRunModelEx(
  rootPtr: usize,
  rootLen: i32,
  fqnPtr: usize,
  fqnLen: i32,
  compareOmc: bool,
  runSim: bool
): i32 {
  let mark: usize = scratchMark();
  defer scratchReset(mark);
  let leafStartBox: ptr<i32> = scratchAlloc(4) as ptr<i32>;
  let leafLenBox: ptr<i32> = scratchAlloc(4) as ptr<i32>;
  let comb: usize = moLoadMslPackageSource(rootPtr, rootLen, fqnPtr, fqnLen, leafStartBox, leafLenBox);
  let leafPtr: usize = fqnPtr + (leafStartBox[0] as usize);
  let bp: usize = moFlattenClass(stdBufDataPtr(comb), stdBufLen(comb), leafPtr, leafLenBox[0], MO_ARRAY_SCALARIZE);
  let b: DaeBuilder = bp as DaeBuilder;

  let outB: StdBuf = stdBufNew(512);
  stdBufStr(outB, "MSX " as ptr<u8>);
  stdBufSlice(outB, fqnPtr, fqnLen);
  stdBufStr(outB, ": srcBytes=" as ptr<u8>);
  stdBufI32(outB, stdBufLen(comb));
  stdBufStr(outB, ", vars=" as ptr<u8>);
  stdBufI32(outB, b.varCount);
  stdBufStr(outB, ", eqs=" as ptr<u8>);
  stdBufI32(outB, b.eqCount);
  stdBufStr(outB, ", diags=" as ptr<u8>);
  stdBufI32(outB, diagBufCount(b.diagBufPtr));
  stdBufByte(outB, 10);
  host_print(stdBufDataPtr(outB), stdBufLen(outB));

  let simOk: bool = true;
  let mPtr: usize = 0;
  let simRc: i32 = 0;
  let simSteps: i32 = 200;
  let outStates: ptr<f64> = 0 as ptr<f64>;

  if (runSim) {
    dbSimplify(bp);
    mPtr = daeBuilderToModel(bp);
    let nTotal: i32 = daeVarCount(mPtr);
    let strideCap: i32 = nTotal if nTotal > 0 else 1;
    outStates = alloc((simSteps + 1) * strideCap * 8) as ptr<f64>;
    simRc = daeSolve(mPtr, 1.0, simSteps, outStates);
    let sOut: StdBuf = stdBufNew(256);
    stdBufStr(sOut, "SIM " as ptr<u8>);
    stdBufSlice(sOut, fqnPtr, fqnLen);
    stdBufStr(sOut, ": rc=" as ptr<u8>);
    stdBufI32(sOut, simRc);
    stdBufStr(sOut, ", activeVars=" as ptr<u8>);
    stdBufI32(sOut, daeActiveVarCount(mPtr));
    stdBufByte(sOut, 10);
    host_print(stdBufDataPtr(sOut), stdBufLen(sOut));
    if (simRc < 0) simOk = false;
  }

  if (compareOmc) {
    let mosB: StdBuf = stdBufNew(512);
    // Check if `<root>/package.mo` exists so we load the target MSL tree directly when possible.
    let pkgMoB: StdBuf = stdBufNew(rootLen + 16);
    stdBufSlice(pkgMoB, rootPtr, rootLen);
    stdBufStr(pkgMoB, "/package.mo" as ptr<u8>);
    let probeLenBox: ptr<i32> = scratchAlloc(4) as ptr<i32>;
    let hasRootPkg: bool = false;
    {
      let m2: usize = scratchMark();
      defer scratchReset(m2);
      let probe: usize = scratchAlloc(256);
      hasRootPkg = host_read_file(stdBufDataPtr(pkgMoB), stdBufLen(pkgMoB), probe, 256) != -1;
    }
    if (hasRootPkg) {
      stdBufStr(mosB, "loadFile(" as ptr<u8>);
      stdBufByte(mosB, 34);
      stdBufSlice(mosB, stdBufDataPtr(pkgMoB), stdBufLen(pkgMoB));
      stdBufByte(mosB, 34);
      stdBufStr(mosB, ");" as ptr<u8>);
    } else {
      stdBufStr(mosB, "loadModel(Modelica);" as ptr<u8>);
    }
    stdBufByte(mosB, 10);

    if (runSim) {
      stdBufStr(mosB, "cd(" as ptr<u8>);
      stdBufByte(mosB, 34);
      stdBufStr(mosB, "packages/compiler/dist" as ptr<u8>);
      stdBufByte(mosB, 34);
      stdBufStr(mosB, ");" as ptr<u8>);
      stdBufByte(mosB, 10);
      stdBufStr(mosB, "simulate(" as ptr<u8>);
      stdBufSlice(mosB, fqnPtr, fqnLen);
      stdBufStr(mosB, ", startTime=0.0, stopTime=1.0, numberOfIntervals=200, outputFormat=" as ptr<u8>);
      stdBufByte(mosB, 34);
      stdBufStr(mosB, "csv" as ptr<u8>);
      stdBufByte(mosB, 34);
      stdBufStr(mosB, ", fileNamePrefix=" as ptr<u8>);
      stdBufByte(mosB, 34);
      stdBufStr(mosB, "_omc_sim" as ptr<u8>);
      stdBufByte(mosB, 34);
      stdBufStr(mosB, ");" as ptr<u8>);
      stdBufByte(mosB, 10);
      let mosPath: ptr<u8> = "packages/compiler/dist/_omc_probe.mos" as ptr<u8>;
      host_write_file(mosPath as usize, cstrLen(mosPath as usize), stdBufDataPtr(mosB), stdBufLen(mosB));
      let cmdB: ptr<u8> = "rm -f packages/compiler/dist/_omc_sim_res.csv && omc packages/compiler/dist/_omc_probe.mos >/dev/null 2>&1" as ptr<u8>;
      {
        let m2: usize = scratchMark();
        defer scratchReset(m2);
        let omcOut: usize = scratchAlloc(4096);
        host_exec(cmdB as usize, cstrLen(cmdB as usize), omcOut, 4096);
      }
      if (simRc >= 0 && mPtr != 0) {
        let csvPath: ptr<u8> = "packages/compiler/dist/_omc_sim_res.csv" as ptr<u8>;
        let csvPtr: usize = readFileDyn(csvPath as usize, cstrLen(csvPath as usize), probeLenBox);
        compareSimWithOmcCsv(csvPtr, probeLenBox[0], mPtr, simRc, 1.0, simSteps, outStates);
      }
    } else {
      stdBufStr(mosB, "instantiateModel(" as ptr<u8>);
      stdBufSlice(mosB, fqnPtr, fqnLen);
      stdBufStr(mosB, ");" as ptr<u8>);
      stdBufByte(mosB, 10);
      let mosPath: ptr<u8> = "packages/compiler/dist/_omc_probe.mos" as ptr<u8>;
      host_write_file(mosPath as usize, cstrLen(mosPath as usize), stdBufDataPtr(mosB), stdBufLen(mosB));
      let cmdB: ptr<u8> = "omc +d=execstat packages/compiler/dist/_omc_probe.mos | tail -n 6" as ptr<u8>;
      let m2: usize = scratchMark();
      defer scratchReset(m2);
      let omcOut: usize = scratchAlloc(16384);
      let omcLen: i32 = host_exec(cmdB as usize, cstrLen(cmdB as usize), omcOut, 16384);
      if (omcLen > 0) {
        let hdr: ptr<u8> = "OMC (+d=execstat):\n" as ptr<u8>;
        host_print(hdr as usize, 19);
        host_print(omcOut, omcLen);
      }
    }
  }

  if (runSim && !simOk) return 1;
  return 0 if (b.varCount > 0 || b.eqCount > 0) else 1;
}

// Loads multi-file MSL package.mo chain + leaf class + sibling Interfaces & runs moFlattenClass.
export function mslRunModel(rootPtr: usize, rootLen: i32, fqnPtr: usize, fqnLen: i32, compareOmc: bool): i32 {
  return mslRunModelEx(rootPtr, rootLen, fqnPtr, fqnLen, compareOmc, false);
}

function parseIntArg(p: usize, start: i32, len: i32): i32 {
  let v: i32 = 0;
  for (let i: i32 = start; i < len; i += 1) {
    let c: i32 = load<u8>(p + (i as usize)) as i32;
    if (c >= 48 && c <= 57) v = v * 10 + (c - 48);
  }
  return v;
}

@unsafe
export function omcRunnerMain(): i32 {
  arenaInit(64);
  let argc: i32 = host_arg_count();
  if (argc < 2) {
    let u: ptr<u8> = "Usage: msx mo <test-omc <dir|file.mo> [--limit=N] [--allow-failures] [--exact] | test-msl <mslRoot> <FQN> [--omc] [--sim]>" as ptr<u8>;
    host_eprint(u as usize, cstrLen(u as usize));
    return 1;
  }

  let mark: usize = scratchMark();
  defer scratchReset(mark);
  let modeBuf: usize = scratchAlloc(32);
  let modeLen: i32 = host_arg_get(0, modeBuf, 32);

  if (sliceEq(modeBuf, modeLen, "msl" as usize, 3)) {
    if (argc < 3) return 1;
    let rBuf: usize = scratchAlloc(512);
    let rLen: i32 = host_arg_get(1, rBuf, 512);
    let fBuf: usize = scratchAlloc(512);
    let fLen: i32 = host_arg_get(2, fBuf, 512);
    let compareOmc: bool = false;
    let runSim: bool = false;
    let aBuf: usize = scratchAlloc(64);
    for (let i: i32 = 3; i < argc; i += 1) {
      let al: i32 = host_arg_get(i, aBuf, 64);
      if (sliceEq(aBuf, al, "--omc" as usize, 5)) compareOmc = true;
      else if (sliceEq(aBuf, al, "--sim" as usize, 5)) runSim = true;
    }
    return mslRunModelEx(rBuf, rLen, fBuf, fLen, compareOmc, runSim);
  }

  let pBuf: usize = scratchAlloc(512);
  let pLen: i32 = host_arg_get(1, pBuf, 512);
  let limit: i32 = 50;
  let allowFail: bool = false;
  let exact: bool = false;
  let aBuf: usize = scratchAlloc(128);
  for (let i: i32 = 2; i < argc; i += 1) {
    let al: i32 = host_arg_get(i, aBuf, 128);
    if (al > 8 && sliceEq(aBuf, 8, "--limit=" as usize, 8)) {
      limit = parseIntArg(aBuf, 8, al);
    } else if (sliceEq(aBuf, al, "--allow-failures" as usize, 16)) {
      allowFail = true;
    } else if (sliceEq(aBuf, al, "--exact" as usize, 7)) {
      exact = true;
    }
  }

  let st: OmcStats = scratchAlloc(sizeof(OmcStats)) as OmcStats;
  st.passed = 0;
  st.failed = 0;
  st.xfail = 0;
  st.limit = limit;
  st.seen = 0;
  st.exact = 1 if exact else 0;
  walkOmcPath(pBuf, pLen, st);

  let sum: StdBuf = stdBufNew(128);
  stdBufStr(sum, "OMC SUMMARY: passed=" as ptr<u8>);
  stdBufI32(sum, st.passed);
  stdBufStr(sum, ", failed=" as ptr<u8>);
  stdBufI32(sum, st.failed);
  stdBufStr(sum, ", xfail=" as ptr<u8>);
  stdBufI32(sum, st.xfail);
  stdBufByte(sum, 10);
  host_print(stdBufDataPtr(sum), stdBufLen(sum));

  if (st.failed > 0 && !allowFail) return 1;
  return 0;
}
