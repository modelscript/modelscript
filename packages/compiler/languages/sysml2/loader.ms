// SPDX-License-Identifier: AGPL-3.0-or-later
// SysML v2 / KerML Multi-File Workspace, Embedded Stdlib Loader, & QDB1 Snapshot Cache.

import { alloc, host_list_dir, host_read_file, host_write_file, scratchAlloc, scratchMark, scratchReset } from "../../stage0/arena";
import { StdBuf, stdBufByte, stdBufDataPtr, stdBufLen, stdBufNew, stdBufSlice, stdBufStr } from "../../std/text/buf";
import { queryLoadSnapshot, querySaveSnapshot } from "../../std/query/query";

let gSysmlReadBuf: usize = 0;
let gSysmlReadCap: i32 = 0;

function readFileGrowable(pathPtr: usize, pathLen: i32): i32 {
  if (gSysmlReadCap <= 0) {
    gSysmlReadCap = 1048576;
    gSysmlReadBuf = alloc(gSysmlReadCap);
  }
  while (true) {
    let n: i32 = host_read_file(pathPtr, pathLen, gSysmlReadBuf, gSysmlReadCap);
    if (n != -2) return n;
    if (gSysmlReadCap >= 16777216) return -2;
    gSysmlReadCap = gSysmlReadCap * 2;
    gSysmlReadBuf = alloc(gSysmlReadCap);
  }
}

export function sysmlReadFileAlloc(pathPtr: usize, pathLen: i32, outLenBox: ptr<i32>): usize {
  let n: i32 = readFileGrowable(pathPtr, pathLen);
  if (n < 0) {
    outLenBox[0] = n;
    return 0;
  }
  let dst: usize = alloc(n + 1);
  memory.copy(dst, gSysmlReadBuf, n);
  store<u8>(dst + (n as usize), 0u8);
  outLenBox[0] = n;
  return dst;
}

function endsWithSysmlExt(p: usize, len: i32): bool {
  // .sysml (6), .kerml (6), .sysml2 (7)
  if (len > 6) {
    let b0: i32 = load<u8>(p + ((len - 6) as usize)) as i32;
    let b1: i32 = load<u8>(p + ((len - 5) as usize)) as i32;
    let b2: i32 = load<u8>(p + ((len - 4) as usize)) as i32;
    let b3: i32 = load<u8>(p + ((len - 3) as usize)) as i32;
    let b4: i32 = load<u8>(p + ((len - 2) as usize)) as i32;
    let b5: i32 = load<u8>(p + ((len - 1) as usize)) as i32;
    if (b0 == 46 && b1 == 115 && b2 == 121 && b3 == 115 && b4 == 109 && b5 == 108) return true; // .sysml
    if (b0 == 46 && b1 == 107 && b2 == 101 && b3 == 114 && b4 == 109 && b5 == 108) return true; // .kerml
  }
  if (len > 7) {
    let c0: i32 = load<u8>(p + ((len - 7) as usize)) as i32;
    let c1: i32 = load<u8>(p + ((len - 6) as usize)) as i32;
    let c2: i32 = load<u8>(p + ((len - 5) as usize)) as i32;
    let c3: i32 = load<u8>(p + ((len - 4) as usize)) as i32;
    let c4: i32 = load<u8>(p + ((len - 3) as usize)) as i32;
    let c5: i32 = load<u8>(p + ((len - 2) as usize)) as i32;
    let c6: i32 = load<u8>(p + ((len - 1) as usize)) as i32;
    if (c0 == 46 && c1 == 115 && c2 == 121 && c3 == 115 && c4 == 109 && c5 == 108 && c6 == 50) return true; // .sysml2
  }
  return false;
}

export function sysmlAppendFile(dstBuf: usize, pathPtr: usize, pathLen: i32): i32 {
  let n: i32 = readFileGrowable(pathPtr, pathLen);
  if (n > 0) {
    stdBufSlice(dstBuf, gSysmlReadBuf, n);
    stdBufByte(dstBuf, 10);
    return n;
  }
  return 0;
}

export function sysmlAppendDirRecursive(dstBuf: usize, dirPtr: usize, dirLen: i32, maxFiles: i32): i32 {
  let mark: usize = scratchMark();
  let listCap: i32 = 131072;
  let listBuf: usize = scratchAlloc(listCap);
  let nb: i32 = host_list_dir(dirPtr, dirLen, listBuf, listCap);
  if (nb <= 0) {
    scratchReset(mark);
    return 0;
  }
  let loaded: i32 = 0;
  let i: i32 = 0;
  while (i < nb && loaded < maxFiles) {
    let eEnd: i32 = i;
    while (eEnd < nb && (load<u8>(listBuf + (eEnd as usize)) as i32) != 10) eEnd += 1;
    let eLen: i32 = eEnd - i;
    if (eLen > 1) {
      let lastCh: i32 = load<u8>(listBuf + ((eEnd - 1) as usize)) as i32;
      let fpB: StdBuf = stdBufNew(dirLen + eLen + 4);
      stdBufSlice(fpB, dirPtr, dirLen);
      stdBufByte(fpB, 47);
      if (lastCh == 47) {
        stdBufSlice(fpB, listBuf + (i as usize), eLen - 1);
        loaded += sysmlAppendDirRecursive(dstBuf, stdBufDataPtr(fpB), stdBufLen(fpB), maxFiles - loaded);
      } else if (endsWithSysmlExt(listBuf + (i as usize), eLen)) {
        stdBufSlice(fpB, listBuf + (i as usize), eLen);
        if (sysmlAppendFile(dstBuf, stdBufDataPtr(fpB), stdBufLen(fpB)) > 0) loaded += 1;
      }
    }
    i = eEnd + 1;
  }
  scratchReset(mark);
  return loaded;
}

let gCachedStdlibData: usize = 0;
let gCachedStdlibLen: i32 = 0;

// Loads KerML.sysml + SysML.sysml from the given stdlib directory (or default workspace paths)
export function sysmlLoadStdlibSource(stdlibDirPtr: usize, stdlibDirLen: i32): usize {
  if ((stdlibDirPtr == 0 || stdlibDirLen <= 0) && gCachedStdlibData != 0 && gCachedStdlibLen > 0) {
    let copyBuf: usize = stdBufNew(gCachedStdlibLen + 256);
    stdBufSlice(copyBuf, gCachedStdlibData, gCachedStdlibLen);
    return copyBuf;
  }

  let out: usize = stdBufNew(65536);
  if (stdlibDirPtr != 0 && stdlibDirLen > 0) {
    let kPath: StdBuf = stdBufNew(stdlibDirLen + 16);
    stdBufSlice(kPath, stdlibDirPtr, stdlibDirLen);
    stdBufStr(kPath, "/KerML.sysml" as ptr<u8>);
    sysmlAppendFile(out, stdBufDataPtr(kPath), stdBufLen(kPath));

    let sPath: StdBuf = stdBufNew(stdlibDirLen + 16);
    stdBufSlice(sPath, stdlibDirPtr, stdlibDirLen);
    stdBufStr(sPath, "/SysML.sysml" as ptr<u8>);
    sysmlAppendFile(out, stdBufDataPtr(sPath), stdBufLen(sPath));
    return out;
  }

  // Try repo-root relative first, then packages/compiler-relative
  let p1: ptr<u8> = "languages/sysml2/stdlib/KerML.sysml" as ptr<u8>;
  let p2: ptr<u8> = "../../languages/sysml2/stdlib/KerML.sysml" as ptr<u8>;
  if (sysmlAppendFile(out, p1 as usize, 35) <= 0) {
    sysmlAppendFile(out, p2 as usize, 41);
  }
  let s1: ptr<u8> = "languages/sysml2/stdlib/SysML.sysml" as ptr<u8>;
  let s2: ptr<u8> = "../../languages/sysml2/stdlib/SysML.sysml" as ptr<u8>;
  if (sysmlAppendFile(out, s1 as usize, 35) <= 0) {
    sysmlAppendFile(out, s2 as usize, 41);
  }

  let loadedLen: i32 = stdBufLen(out);
  if (loadedLen > 0) {
    gCachedStdlibData = alloc(loadedLen);
    memory.copy(gCachedStdlibData, stdBufDataPtr(out), loadedLen);
    gCachedStdlibLen = loadedLen;
  }
  return out;
}

let gCachedCustomDirData: usize = 0;
let gCachedCustomDirLen: i32 = 0;
let gCachedCustomStdlibData: usize = 0;
let gCachedCustomStdlibLen: i32 = 0;

export function sysmlLoadOrBuildStdlib(stdlibDirPtr: usize, stdlibDirLen: i32): usize {
  if (stdlibDirPtr == 0 || stdlibDirLen <= 0) {
    return sysmlLoadStdlibSource(0, 0);
  }
  if (
    gCachedCustomDirData != 0 &&
    gCachedCustomDirLen == stdlibDirLen &&
    gCachedCustomStdlibData != 0 &&
    gCachedCustomStdlibLen > 0
  ) {
    let eq: bool = true;
    for (let i: i32 = 0; i < stdlibDirLen; i += 1) {
      if (load<u8>(gCachedCustomDirData + (i as usize)) != load<u8>(stdlibDirPtr + (i as usize))) {
        eq = false;
        break;
      }
    }
    if (eq) {
      let copyBuf: usize = stdBufNew(gCachedCustomStdlibLen + 256);
      stdBufSlice(copyBuf, gCachedCustomStdlibData, gCachedCustomStdlibLen);
      return copyBuf;
    }
  }
  let out: usize = sysmlLoadStdlibSource(stdlibDirPtr, stdlibDirLen);
  let loadedLen: i32 = stdBufLen(out);
  if (loadedLen > 0) {
    gCachedCustomDirData = alloc(stdlibDirLen);
    memory.copy(gCachedCustomDirData, stdlibDirPtr, stdlibDirLen);
    gCachedCustomDirLen = stdlibDirLen;
    gCachedCustomStdlibData = alloc(loadedLen);
    memory.copy(gCachedCustomStdlibData, stdBufDataPtr(out), loadedLen);
    gCachedCustomStdlibLen = loadedLen;
  }
  return out;
}

export function sysmlSaveStdlibSnapshot(qdbPtr: usize, pathPtr: usize, pathLen: i32): i32 {
  if (qdbPtr == 0 || pathPtr == 0 || pathLen <= 0) return -1;
  let cap: i32 = 262144;
  let buf: usize = alloc(cap);
  let n: i32 = querySaveSnapshot(qdbPtr, buf, cap);
  if (n <= 0) return -1;
  return host_write_file(pathPtr, pathLen, buf, n);
}

export function sysmlLoadStdlibSnapshot(qdbPtr: usize, pathPtr: usize, pathLen: i32): i32 {
  if (qdbPtr == 0 || pathPtr == 0 || pathLen <= 0) return -1;
  let n: i32 = readFileGrowable(pathPtr, pathLen);
  if (n <= 0) return -1;
  return queryLoadSnapshot(qdbPtr, gSysmlReadBuf, n);
}
