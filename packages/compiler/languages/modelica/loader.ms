// SPDX-License-Identifier: AGPL-3.0-or-later
// Shared Recursive On-Demand Multi-File Modelica Library / MSL 4.x Loader.

import { alloc, host_list_dir, host_read_file, scratchAlloc, scratchMark, scratchReset, sliceEq } from "../../stage0/arena";
import { stdAlloc } from "../../std/alloc/arena";
import { hashMapU64Get, hashMapU64New, hashMapU64Set } from "../../std/collections/hashmap-u64";
import { StdBuf, stdBufByte, stdBufDataPtr, stdBufLen, stdBufNew, stdBufReset } from "../../std/text/buf";
import {
  stringInternerIntern,
  stringInternerLen,
  stringInternerLookup,
  stringInternerNew,
  stringInternerPtr,
} from "../../std/text/interner";

let gReadBuf: usize = 0;
let gReadCap: i32 = 0;

function readFileGrowable(pathPtr: usize, pathLen: i32): i32 {
  if (gReadCap <= 0) {
    gReadCap = 1048576; // 1 MB initial read buffer
    gReadBuf = alloc(gReadCap);
  }
  while (true) {
    let n: i32 = host_read_file(pathPtr, pathLen, gReadBuf, gReadCap);
    if (n != -2) return n;
    if (gReadCap >= 16777216) return -2; // 16 MB safety ceiling
    gReadCap = gReadCap * 2;
    gReadBuf = alloc(gReadCap);
  }
}

function endsWithMo(p: usize, len: i32): bool {
  return (
    len > 3 &&
    (load<u8>(p + ((len - 3) as usize)) as i32) == 46 &&
    (load<u8>(p + ((len - 2) as usize)) as i32) == 109 &&
    (load<u8>(p + ((len - 1) as usize)) as i32) == 111
  );
}

function fastBufAppend(bPtr: usize, srcPtr: usize, addLen: i32): void {
  if (bPtr == 0 || srcPtr == 0 || addLen <= 0) return;
  let b: StdBuf = bPtr as StdBuf;
  let need: i32 = b.len + addLen;
  if (need > b.cap) {
    let nc: i32 = b.cap * 2 if b.cap > 0 else 64;
    while (nc < need) nc = nc * 2;
    let ndPtr: usize = stdAlloc(nc);
    if (b.len > 0) memory.copy(ndPtr, b.data as usize, b.len);
    b.data = ndPtr as ptr<u8>;
    b.cap = nc;
  }
  memory.copy((b.data as usize) + (b.len as usize), srcPtr, addLen);
  b.len = need;
}

function fastBufByte(bPtr: usize, v: i32): void {
  if (bPtr == 0) return;
  let b: StdBuf = bPtr as StdBuf;
  if (b.len + 1 > b.cap) {
    let nc: i32 = b.cap * 2 if b.cap > 0 else 64;
    let ndPtr: usize = stdAlloc(nc);
    if (b.len > 0) memory.copy(ndPtr, b.data as usize, b.len);
    b.data = ndPtr as ptr<u8>;
    b.cap = nc;
  }
  b.data[b.len] = (v & 255) as u8;
  b.len += 1;
}

export function appendFileIfReadable(dstBuf: usize, pathPtr: usize, pathLen: i32): i32 {
  let n: i32 = readFileGrowable(pathPtr, pathLen);
  if (n > 0) {
    fastBufAppend(dstBuf, gReadBuf, n);
    fastBufByte(dstBuf, 10);
    return n;
  }
  return 0;
}

export function appendMoFilesInDir(dstBuf: usize, dirPtr: usize, dirLen: i32, limitFiles: i32): i32 {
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
  while (i < nb && loaded < limitFiles) {
    let eEnd: i32 = i;
    while (eEnd < nb && (load<u8>(listBuf + (eEnd as usize)) as i32) != 10) eEnd += 1;
    let eLen: i32 = eEnd - i;
    if (eLen > 3 && (load<u8>(listBuf + ((eEnd - 1) as usize)) as i32) != 47 && endsWithMo(listBuf + (i as usize), eLen)) {
      let m2: usize = scratchMark();
      let fp: usize = scratchAlloc(dirLen + 1 + eLen);
      memory.copy(fp, dirPtr, dirLen);
      store<u8>(fp + (dirLen as usize), 47u8);
      memory.copy(fp + ((dirLen + 1) as usize), listBuf + (i as usize), eLen);
      if (appendFileIfReadable(dstBuf, fp, dirLen + 1 + eLen) > 0) loaded += 1;
      scratchReset(m2);
    }
    i = eEnd + 1;
  }
  scratchReset(mark);
  return loaded;
}

struct LoaderState {
  comb: usize;
  rootPtr: usize;
  rootLen: i32;
  topPkgPtr: usize;
  topPkgLen: i32;
  stripTop: bool;
  pathInterner: usize;
  seenFiles: usize;
  dirExistsMap: usize;
  fqnInterner: usize;
  seenFqns: usize;
  knownMembers: usize;
  aliasMap: usize;
  queue: ptr<i32>;
  qHead: i32;
  qTail: i32;
  qCap: i32;
  filesLoaded: i32;
  maxFiles: i32;
  withinB: usize;
}

function isIdentStart(ch: i32): bool {
  return (ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122) || ch == 95;
}

function isIdentChar(ch: i32): bool {
  return isIdentStart(ch) || (ch >= 48 && ch <= 57);
}

function isHwsOrNl(ch: i32): bool {
  return ch == 32 || ch == 9 || ch == 10 || ch == 13;
}

function pathExistsDir(dirPtr: usize, dirLen: i32): bool {
  let mark: usize = scratchMark();
  let tmp: usize = scratchAlloc(256);
  let nb: i32 = host_list_dir(dirPtr, dirLen, tmp, 256);
  scratchReset(mark);
  return nb >= 0;
}

function pathExistsDirCached(st: LoaderState, dirPtr: usize, dirLen: i32): bool {
  let pid: i32 = stringInternerIntern(st.pathInterner, dirPtr, dirLen);
  let c: i64 = hashMapU64Get(st.dirExistsMap, pid as u64, 0i64);
  if (c != 0) return c == 2;
  let ex: bool = pathExistsDir(dirPtr, dirLen);
  hashMapU64Set(st.dirExistsMap, pid as u64, (2 if ex else 1) as i64);
  return ex;
}

function isTopLevelPkgName(st: LoaderState, p: usize, len: i32): bool {
  if (st.topPkgLen > 0 && sliceEq(p, len, st.topPkgPtr, st.topPkgLen)) return true;
  if (len == 8 && sliceEq(p, len, "Modelica" as usize, 8)) return true;
  if (len == 7 && sliceEq(p, len, "Complex" as usize, 7)) return true;
  if (len == 16 && sliceEq(p, len, "ModelicaServices" as usize, 16)) return true;
  return false;
}

function isUsersGuideSeg(p: usize, len: i32): bool {
  return len == 10 && sliceEq(p, len, "UsersGuide" as usize, 10);
}

function enqueueFqn(st: LoaderState, p: usize, len: i32): void {
  if (len <= 0) return;
  while (len > 0 && ((load<u8>(p) as i32) == 46 || isHwsOrNl(load<u8>(p) as i32))) {
    p += 1;
    len -= 1;
  }
  while (len > 0 && ((load<u8>(p + ((len - 1) as usize)) as i32) == 46 || isHwsOrNl(load<u8>(p + ((len - 1) as usize)) as i32))) {
    len -= 1;
  }
  if (len <= 0) return;

  let id: i32 = stringInternerIntern(st.fqnInterner, p, len);
  if (hashMapU64Get(st.seenFqns, id as u64, 0i64) != 0) return;
  hashMapU64Set(st.seenFqns, id as u64, 1i64);

  if (st.qTail >= st.qCap) {
    let nc: i32 = st.qCap * 2;
    let nq: ptr<i32> = alloc(nc * 4) as ptr<i32>;
    memory.copy(nq as usize, st.queue as usize, st.qTail * 4);
    st.queue = nq;
    st.qCap = nc;
  }
  st.queue[st.qTail] = id;
  st.qTail += 1;
}

function markFileSeen(st: LoaderState, pathPtr: usize, pathLen: i32): bool {
  let pid: i32 = stringInternerIntern(st.pathInterner, pathPtr, pathLen);
  if (hashMapU64Get(st.seenFiles, pid as u64, 0i64) != 0) return false;
  hashMapU64Set(st.seenFiles, pid as u64, 1i64);
  return true;
}

function sliceHasSub(hayPtr: usize, hayLen: i32, needlePtr: usize, needleLen: i32): bool {
  if (needleLen <= 0 || hayLen < needleLen) return false;
  let first: u8 = load<u8>(needlePtr);
  let lim: i32 = hayLen - needleLen;
  for (let i: i32 = 0; i <= lim; i += 1) {
    if (load<u8>(hayPtr + (i as usize)) == first && sliceEq(hayPtr + (i as usize), needleLen, needlePtr, needleLen)) {
      return true;
    }
  }
  return false;
}

function appendEnumerationStrippingDesc(
  dstBuf: usize,
  src: usize,
  copyFrom: i32,
  parenOpenPlus1: i32,
  endPar: i32
): void {
  if (parenOpenPlus1 > copyFrom) {
    fastBufAppend(dstBuf, src + (copyFrom as usize), parenOpenPlus1 - copyFrom);
  }
  let p: i32 = parenOpenPlus1;
  let segStart: i32 = parenOpenPlus1;
  while (p < endPar) {
    let c: i32 = load<u8>(src + (p as usize)) as i32;
    if (c == 39) {
      p += 1;
      while (p < endPar) {
        let sc: i32 = load<u8>(src + (p as usize)) as i32;
        if (sc == 10 || sc == 13) break;
        if (sc == 92 && p + 1 < endPar) { p += 2; continue; }
        p += 1;
        if (sc == 39) break;
      }
      continue;
    }
    if (c == 34) {
      if (p > segStart) fastBufAppend(dstBuf, src + (segStart as usize), p - segStart);
      p += 1;
      while (p < endPar) {
        let sc: i32 = load<u8>(src + (p as usize)) as i32;
        if (sc == 92 && p + 1 < endPar) { p += 2; continue; }
        p += 1;
        if (sc == 34) break;
      }
      segStart = p;
      continue;
    }
    if (c == 47 && p + 1 < endPar) {
      let nx: i32 = load<u8>(src + ((p + 1) as usize)) as i32;
      if (nx == 47) {
        p += 2;
        while (p < endPar && (load<u8>(src + (p as usize)) as i32) != 10) p += 1;
        continue;
      }
      if (nx == 42) {
        p += 2;
        while (p + 1 < endPar) {
          if ((load<u8>(src + (p as usize)) as i32) == 42 && (load<u8>(src + ((p + 1) as usize)) as i32) == 47) {
            p += 2;
            break;
          }
          p += 1;
        }
        continue;
      }
    }
    p += 1;
  }
  if (endPar > segStart) {
    fastBufAppend(dstBuf, src + (segStart as usize), endPar - segStart);
  }
}

function appendStrippingLargeAnnotations(dstBuf: usize, src: usize, n: i32): void {
  let copyFrom: i32 = 0;
  let pos: i32 = 0;
  while (pos < n) {
    let ch: i32 = load<u8>(src + (pos as usize)) as i32;
    if (ch == 34) {
      pos += 1;
      while (pos < n) {
        let sc: i32 = load<u8>(src + (pos as usize)) as i32;
        if (sc == 92 && pos + 1 < n) { pos += 2; continue; }
        pos += 1;
        if (sc == 34) break;
      }
      continue;
    }
    if (ch == 39) {
      let qPos: i32 = pos + 1;
      let closed: bool = false;
      while (qPos < n) {
        let sc: i32 = load<u8>(src + (qPos as usize)) as i32;
        if (sc == 10 || sc == 13) break;
        if (sc == 92 && qPos + 1 < n) { qPos += 2; continue; }
        qPos += 1;
        if (sc == 39) { closed = true; break; }
      }
      pos = qPos if closed else pos + 1;
      continue;
    }
    if (ch == 47 && pos + 1 < n) {
      let nx: i32 = load<u8>(src + ((pos + 1) as usize)) as i32;
      if (nx == 47) {
        pos += 2;
        while (pos < n && (load<u8>(src + (pos as usize)) as i32) != 10) pos += 1;
        continue;
      }
      if (nx == 42) {
        pos += 2;
        while (pos + 1 < n) {
          if ((load<u8>(src + (pos as usize)) as i32) == 42 && (load<u8>(src + ((pos + 1) as usize)) as i32) == 47) {
            pos += 2;
            break;
          }
          pos += 1;
        }
        continue;
      }
    }
    if (ch == 101 && pos + 11 <= n && (pos == 0 || !isIdentChar(load<u8>(src + ((pos - 1) as usize)) as i32))) {
      if (sliceEq(src + (pos as usize), 11, "enumeration" as usize, 11) && (pos + 11 == n || !isIdentChar(load<u8>(src + ((pos + 11) as usize)) as i32))) {
        let np: i32 = skipWsAndComments(src, n, pos + 11);
        if (np < n && (load<u8>(src + (np as usize)) as i32) == 40) {
          let endPar: i32 = skipBalancedParens(src, n, np);
          if (endPar > np) {
            appendEnumerationStrippingDesc(dstBuf, src, copyFrom, np + 1, endPar);
            copyFrom = endPar;
            pos = endPar;
            continue;
          }
        }
      }
    }
    if (ch == 97 && pos + 10 <= n && (pos == 0 || !isIdentChar(load<u8>(src + ((pos - 1) as usize)) as i32))) {
      if (sliceEq(src + (pos as usize), 10, "annotation" as usize, 10) && (pos + 10 == n || !isIdentChar(load<u8>(src + ((pos + 10) as usize)) as i32))) {
        let np: i32 = skipWsAndComments(src, n, pos + 10);
        if (np < n && (load<u8>(src + (np as usize)) as i32) == 40) {
          let endPar: i32 = skipBalancedParens(src, n, np);
          let bodyLen: i32 = endPar - np;
          if (bodyLen > 512 && !sliceHasSub(src + (np as usize), bodyLen, "Evaluate" as usize, 8)) {
            if (pos > copyFrom) fastBufAppend(dstBuf, src + (copyFrom as usize), pos - copyFrom);
            fastBufAppend(dstBuf, "annotation()" as usize, 12);
            copyFrom = endPar;
            pos = endPar;
            continue;
          }
          pos = endPar;
          continue;
        }
      }
    }
    pos += 1;
  }
  if (n > copyFrom) fastBufAppend(dstBuf, src + (copyFrom as usize), n - copyFrom);
}

function loadFileDedup(st: LoaderState, pathPtr: usize, pathLen: i32): bool {
  if (!markFileSeen(st, pathPtr, pathLen)) return false;
  if (st.filesLoaded >= st.maxFiles || stdBufLen(st.comb) >= 33554432) return false;
  let n: i32 = readFileGrowable(pathPtr, pathLen);
  if (n <= 0) return false;
  st.filesLoaded += 1;
  let prevLen: i32 = stdBufLen(st.comb);
  appendStrippingLargeAnnotations(st.comb, gReadBuf, n);
  fastBufByte(st.comb, 10);
  let newLen: i32 = stdBufLen(st.comb);
  scanAndEnqueueDeps(st, prevLen, newLen);
  return true;
}

function internMemberFqn(st: LoaderState, pkgFqnPtr: usize, pkgFqnLen: i32, segPtr: usize, segLen: i32): void {
  let mark: usize = scratchMark();
  let sep: i32 = 1 if pkgFqnLen > 0 else 0;
  let totalLen: i32 = pkgFqnLen + sep + segLen;
  let buf: usize = scratchAlloc(totalLen);
  if (pkgFqnLen > 0) {
    memory.copy(buf, pkgFqnPtr, pkgFqnLen);
    store<u8>(buf + (pkgFqnLen as usize), 46u8);
  }
  memory.copy(buf + ((pkgFqnLen + sep) as usize), segPtr, segLen);
  let mId: i32 = stringInternerIntern(st.fqnInterner, buf, totalLen);
  hashMapU64Set(st.knownMembers, mId as u64, 1i64);
  scratchReset(mark);
}

function loadDirOrder(st: LoaderState, dirPtr: usize, dirLen: i32, pkgFqnPtr: usize, pkgFqnLen: i32): void {
  let mark: usize = scratchMark();
  let ordPath: usize = scratchAlloc(dirLen + 14);
  memory.copy(ordPath, dirPtr, dirLen);
  memory.copy(ordPath + (dirLen as usize), "/package.order" as usize, 14);
  if (!markFileSeen(st, ordPath, dirLen + 14)) {
    scratchReset(mark);
    return;
  }

  let n: i32 = readFileGrowable(ordPath, dirLen + 14);
  if (n > 0) {
    let i: i32 = 0;
    while (i < n) {
      let lineEnd: i32 = i;
      while (lineEnd < n && (load<u8>(gReadBuf + (lineEnd as usize)) as i32) != 10) lineEnd += 1;
      let s: i32 = i;
      let e: i32 = lineEnd;
      while (s < e && isHwsOrNl(load<u8>(gReadBuf + (s as usize)) as i32)) s += 1;
      while (e > s && isHwsOrNl(load<u8>(gReadBuf + ((e - 1) as usize)) as i32)) e -= 1;
      let eLen: i32 = e - s;
      if (eLen > 0) {
        internMemberFqn(st, pkgFqnPtr, pkgFqnLen, gReadBuf + (s as usize), eLen);
      }
      i = lineEnd + 1;
    }
    scratchReset(mark);
    return;
  }

  // Fallback for libraries without package.order: index immediate .mo stems & subdirs.
  let listCap: i32 = 65536;
  let listBuf: usize = scratchAlloc(listCap);
  let nb: i32 = host_list_dir(dirPtr, dirLen, listBuf, listCap);
  if (nb > 0) {
    let i: i32 = 0;
    while (i < nb) {
      let eEnd: i32 = i;
      while (eEnd < nb && (load<u8>(listBuf + (eEnd as usize)) as i32) != 10) eEnd += 1;
      let eLen: i32 = eEnd - i;
      let segLen: i32 = 0;
      if (eLen > 1 && (load<u8>(listBuf + ((eEnd - 1) as usize)) as i32) == 47) {
        segLen = eLen - 1;
      } else if (endsWithMo(listBuf + (i as usize), eLen) && !(eLen == 10 && sliceEq(listBuf + (i as usize), 10, "package.mo" as usize, 10))) {
        segLen = eLen - 3;
      }
      if (segLen > 0) {
        internMemberFqn(st, pkgFqnPtr, pkgFqnLen, listBuf + (i as usize), segLen);
      }
      i = eEnd + 1;
    }
  }
  scratchReset(mark);
}

function loadDirMoFilesDedup(st: LoaderState, dirPtr: usize, dirLen: i32, limitFiles: i32): i32 {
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
  while (i < nb && loaded < limitFiles) {
    let eEnd: i32 = i;
    while (eEnd < nb && (load<u8>(listBuf + (eEnd as usize)) as i32) != 10) eEnd += 1;
    let eLen: i32 = eEnd - i;
    if (eLen > 3 && (load<u8>(listBuf + ((eEnd - 1) as usize)) as i32) != 47 && endsWithMo(listBuf + (i as usize), eLen)) {
      if (!(eLen == 13 && sliceEq(listBuf + (i as usize), 13, "UsersGuide.mo" as usize, 13))) {
        let m2: usize = scratchMark();
        let fp: usize = scratchAlloc(dirLen + 1 + eLen);
        memory.copy(fp, dirPtr, dirLen);
        store<u8>(fp + (dirLen as usize), 47u8);
        memory.copy(fp + ((dirLen + 1) as usize), listBuf + (i as usize), eLen);
        let ok: bool = loadFileDedup(st, fp, dirLen + 1 + eLen);
        scratchReset(m2);
        if (ok) loaded += 1;
      }
    }
    i = eEnd + 1;
  }
  scratchReset(mark);
  return loaded;
}

function loadJoinedFile(st: LoaderState, basePtr: usize, baseLen: i32, suffixPtr: usize, suffixLen: i32): void {
  let mark: usize = scratchMark();
  let buf: usize = scratchAlloc(baseLen + suffixLen);
  memory.copy(buf, basePtr, baseLen);
  memory.copy(buf + (baseLen as usize), suffixPtr, suffixLen);
  loadFileDedup(st, buf, baseLen + suffixLen);
  scratchReset(mark);
}

function loadPkgDirSupport(st: LoaderState, dirPtr: usize, dirLen: i32, pkgFqnPtr: usize, pkgFqnLen: i32): void {
  loadJoinedFile(st, dirPtr, dirLen, "/package.mo" as usize, 11);
  loadDirOrder(st, dirPtr, dirLen, pkgFqnPtr, pkgFqnLen);
  loadJoinedFile(st, dirPtr, dirLen, "/Constants.mo" as usize, 13);
  loadJoinedFile(st, dirPtr, dirLen, "/Types.mo" as usize, 9);

  let mark: usize = scratchMark();
  let typesDir: usize = scratchAlloc(dirLen + 6);
  memory.copy(typesDir, dirPtr, dirLen);
  memory.copy(typesDir + (dirLen as usize), "/Types" as usize, 6);
  if (pathExistsDirCached(st, typesDir, dirLen + 6)) {
    loadJoinedFile(st, typesDir, dirLen + 6, "/package.mo" as usize, 11);
    loadDirMoFilesDedup(st, typesDir, dirLen + 6, 128);
  }

  let ifDir: usize = scratchAlloc(dirLen + 11);
  memory.copy(ifDir, dirPtr, dirLen);
  memory.copy(ifDir + (dirLen as usize), "/Interfaces" as usize, 11);
  if (pathExistsDirCached(st, ifDir, dirLen + 11)) {
    loadJoinedFile(st, ifDir, dirLen + 11, "/package.mo" as usize, 11);
    let sep: i32 = 1 if pkgFqnLen > 0 else 0;
    let ifFqnLen: i32 = pkgFqnLen + sep + 10;
    let ifFqn: usize = scratchAlloc(ifFqnLen);
    if (pkgFqnLen > 0) {
      memory.copy(ifFqn, pkgFqnPtr, pkgFqnLen);
      store<u8>(ifFqn + (pkgFqnLen as usize), 46u8);
    }
    memory.copy(ifFqn + ((pkgFqnLen + sep) as usize), "Interfaces" as usize, 10);
    loadDirOrder(st, ifDir, dirLen + 11, ifFqn, ifFqnLen);
    loadDirMoFilesDedup(st, ifDir, dirLen + 11, 256);
  }
  scratchReset(mark);
}

function skipWsAndComments(src: usize, endOff: i32, pos: i32): i32 {
  while (pos < endOff) {
    let ch: i32 = load<u8>(src + (pos as usize)) as i32;
    if (isHwsOrNl(ch)) {
      pos += 1;
      continue;
    }
    if (ch == 47 && pos + 1 < endOff) {
      let nx: i32 = load<u8>(src + ((pos + 1) as usize)) as i32;
      if (nx == 47) {
        pos += 2;
        while (pos < endOff && (load<u8>(src + (pos as usize)) as i32) != 10) pos += 1;
        continue;
      }
      if (nx == 42) {
        pos += 2;
        while (pos + 1 < endOff) {
          if ((load<u8>(src + (pos as usize)) as i32) == 42 && (load<u8>(src + ((pos + 1) as usize)) as i32) == 47) {
            pos += 2;
            break;
          }
          pos += 1;
        }
        continue;
      }
    }
    break;
  }
  return pos;
}

function skipBalancedParens(src: usize, endOff: i32, pos: i32): i32 {
  if (pos >= endOff || (load<u8>(src + (pos as usize)) as i32) != 40) return pos;
  let depth: i32 = 0;
  while (pos < endOff) {
    let ch: i32 = load<u8>(src + (pos as usize)) as i32;
    if (ch == 34) {
      pos += 1;
      while (pos < endOff) {
        let sc: i32 = load<u8>(src + (pos as usize)) as i32;
        if (sc == 92 && pos + 1 < endOff) { pos += 2; continue; }
        pos += 1;
        if (sc == 34) break;
      }
      continue;
    }
    if (ch == 40) depth += 1;
    else if (ch == 41) {
      depth -= 1;
      pos += 1;
      if (depth <= 0) break;
      continue;
    }
    pos += 1;
  }
  return pos;
}

function readDottedEnd(src: usize, endOff: i32, start: i32): i32 {
  let pos: i32 = start;
  if (pos >= endOff || !isIdentStart(load<u8>(src + (pos as usize)) as i32)) return start;
  while (pos < endOff && isIdentChar(load<u8>(src + (pos as usize)) as i32)) pos += 1;
  while (pos + 1 < endOff && (load<u8>(src + (pos as usize)) as i32) == 46) {
    let nx: i32 = load<u8>(src + ((pos + 1) as usize)) as i32;
    if (!isIdentStart(nx)) break;
    pos += 1;
    while (pos < endOff && isIdentChar(load<u8>(src + (pos as usize)) as i32)) pos += 1;
  }
  return pos;
}

function recordAlias(st: LoaderState, aliasPtr: usize, aliasLen: i32, targetPtr: usize, targetLen: i32): void {
  if (aliasLen <= 0 || targetLen <= 0) return;
  let aid: i32 = stringInternerIntern(st.fqnInterner, aliasPtr, aliasLen);
  let tid: i32 = stringInternerIntern(st.fqnInterner, targetPtr, targetLen);
  hashMapU64Set(st.aliasMap, aid as u64, tid as i64);
}

function tryResolveKnownPrefix(
  st: LoaderState,
  withinPtr: usize,
  withinLen: i32,
  refPtr: usize,
  refLen: i32,
  firstSegLen: i32,
  walkAncestors: bool
): bool {
  if (firstSegLen <= 0 || isUsersGuideSeg(refPtr, firstSegLen)) return false;

  // 1. Check import aliases for first segment.
  let aliasId: i32 = stringInternerLookup(st.fqnInterner, refPtr, firstSegLen);
  if (aliasId >= 0) {
    let targetId: i64 = hashMapU64Get(st.aliasMap, aliasId as u64, -1i64);
    if (targetId >= 0) {
      let mark: usize = scratchMark();
      let tp: usize = stringInternerPtr(st.fqnInterner, targetId as i32);
      let tl: i32 = stringInternerLen(st.fqnInterner, targetId as i32);
      let tailLen: i32 = refLen - firstSegLen if refLen > firstSegLen else 0;
      let qb: usize = scratchAlloc(tl + tailLen);
      memory.copy(qb, tp, tl);
      if (tailLen > 0) memory.copy(qb + (tl as usize), refPtr + (firstSegLen as usize), tailLen);
      enqueueFqn(st, qb, tl + tailLen);
      scratchReset(mark);
      return true;
    }
  }

  // 2. Check `within` package (and optionally enclosing ancestor packages) in `knownMembers`.
  let pLen: i32 = withinLen;
  while (true) {
    let mark: usize = scratchMark();
    let sep: i32 = 1 if pLen > 0 else 0;
    let candFirstLen: i32 = pLen + sep + firstSegLen;
    let candFirst: usize = scratchAlloc(candFirstLen);
    if (pLen > 0) {
      memory.copy(candFirst, withinPtr, pLen);
      store<u8>(candFirst + (pLen as usize), 46u8);
    }
    memory.copy(candFirst + ((pLen + sep) as usize), refPtr, firstSegLen);
    let candId: i32 = stringInternerLookup(st.fqnInterner, candFirst, candFirstLen);
    if (candId >= 0 && hashMapU64Get(st.knownMembers, candId as u64, 0i64) != 0) {
      let fullLen: i32 = pLen + sep + refLen;
      let fullBuf: usize = scratchAlloc(fullLen);
      if (pLen > 0) {
        memory.copy(fullBuf, withinPtr, pLen);
        store<u8>(fullBuf + (pLen as usize), 46u8);
      }
      memory.copy(fullBuf + ((pLen + sep) as usize), refPtr, refLen);
      enqueueFqn(st, fullBuf, fullLen);
      scratchReset(mark);
      return true;
    }
    scratchReset(mark);
    if (!walkAncestors || pLen <= 0) break;
    let lastDot: i32 = -1;
    for (let k: i32 = 0; k < pLen; k += 1) {
      if ((load<u8>(withinPtr + (k as usize)) as i32) == 46) lastDot = k;
    }
    pLen = lastDot if lastDot >= 0 else 0;
  }
  return false;
}

function fqnToFsDirScratch(st: LoaderState, fqnPtr: usize, fqnLen: i32, outLen: ptr<i32>): usize {
  let maxLen: i32 = st.rootLen + fqnLen + 8;
  let buf: usize = scratchAlloc(maxLen);
  memory.copy(buf, st.rootPtr, st.rootLen);
  let len: i32 = st.rootLen;
  let pos: i32 = 0;
  let segIdx: i32 = 0;
  while (pos < fqnLen) {
    let sStart: i32 = pos;
    while (pos < fqnLen && (load<u8>(fqnPtr + (pos as usize)) as i32) != 46) pos += 1;
    let sLen: i32 = pos - sStart;
    let skipFirst: bool = segIdx == 0 && st.stripTop && isTopLevelPkgName(st, fqnPtr + (sStart as usize), sLen);
    if (!skipFirst && sLen > 0) {
      store<u8>(buf + (len as usize), 47u8);
      len += 1;
      memory.copy(buf + (len as usize), fqnPtr + (sStart as usize), sLen);
      len += sLen;
    }
    segIdx += 1;
    if (pos < fqnLen && (load<u8>(fqnPtr + (pos as usize)) as i32) == 46) pos += 1;
  }
  outLen[0] = len;
  return buf;
}

function probeAndEnqueueWithin(
  st: LoaderState,
  withinPtr: usize,
  withinLen: i32,
  refPtr: usize,
  refLen: i32
): void {
  let firstDot: i32 = refLen;
  for (let i: i32 = 0; i < refLen; i += 1) {
    if ((load<u8>(refPtr + (i as usize)) as i32) == 46) { firstDot = i; break; }
  }
  if (isTopLevelPkgName(st, refPtr, firstDot)) {
    enqueueFqn(st, refPtr, refLen);
    return;
  }
  if (tryResolveKnownPrefix(st, withinPtr, withinLen, refPtr, refLen, firstDot, true)) return;

  // Probe filesystem upward from withinPtr for libraries without package.order.
  let pLen: i32 = withinLen;
  while (true) {
    let mark: usize = scratchMark();
    let sep: i32 = 1 if pLen > 0 else 0;
    let candLen: i32 = pLen + sep + refLen;
    let candPtr: usize = scratchAlloc(candLen);
    if (pLen > 0) {
      memory.copy(candPtr, withinPtr, pLen);
      store<u8>(candPtr + (pLen as usize), 46u8);
    }
    memory.copy(candPtr + ((pLen + sep) as usize), refPtr, refLen);

    let fsLenBox: ptr<i32> = scratchAlloc(4) as ptr<i32>;
    let fsPtr: usize = fqnToFsDirScratch(st, candPtr, candLen, fsLenBox);
    let fsLen: i32 = fsLenBox[0];

    let moPath: usize = scratchAlloc(fsLen + 3);
    memory.copy(moPath, fsPtr, fsLen);
    memory.copy(moPath + (fsLen as usize), ".mo" as usize, 3);

    let pkgPath: usize = scratchAlloc(fsLen + 11);
    memory.copy(pkgPath, fsPtr, fsLen);
    memory.copy(pkgPath + (fsLen as usize), "/package.mo" as usize, 11);

    let probe: usize = scratchAlloc(256);
    let hitMo: bool = host_read_file(moPath, fsLen + 3, probe, 256) != -1;
    let hitPkg: bool = !hitMo && host_read_file(pkgPath, fsLen + 11, probe, 256) != -1;
    if (hitMo || hitPkg) {
      enqueueFqn(st, candPtr, candLen);
      scratchReset(mark);
      return;
    }
    scratchReset(mark);
    if (pLen <= 0) break;
    let lastDot: i32 = -1;
    for (let k: i32 = 0; k < pLen; k += 1) {
      if ((load<u8>(withinPtr + (k as usize)) as i32) == 46) lastDot = k;
    }
    pLen = lastDot if lastDot >= 0 else 0;
  }
}

function isClassDeclOrEndKw(p: usize, len: i32): bool {
  if (len == 3 && sliceEq(p, 3, "end" as usize, 3)) return true;
  if (len == 4 && sliceEq(p, 4, "type" as usize, 4)) return true;
  if (len == 5 && (sliceEq(p, 5, "model" as usize, 5) || sliceEq(p, 5, "block" as usize, 5) || sliceEq(p, 5, "class" as usize, 5))) return true;
  if (len == 6 && sliceEq(p, 6, "record" as usize, 6)) return true;
  if (len == 7 && sliceEq(p, 7, "package" as usize, 7)) return true;
  if (len == 8 && sliceEq(p, 8, "function" as usize, 8)) return true;
  if (len == 9 && sliceEq(p, 9, "connector" as usize, 9)) return true;
  return false;
}

function scanAndEnqueueDeps(st: LoaderState, startOff: i32, endOff: i32): void {
  let src: usize = stdBufDataPtr(st.comb);
  let withinB: usize = st.withinB;
  stdBufReset(withinB);
  let pos: i32 = startOff;

  while (pos < endOff) {
    pos = skipWsAndComments(src, endOff, pos);
    if (pos >= endOff) break;
    let ch: i32 = load<u8>(src + (pos as usize)) as i32;

    if (ch == 34) {
      // Skip string literals (e.g. Documentation HTML containing modelica:// links).
      pos += 1;
      while (pos < endOff) {
        let sc: i32 = load<u8>(src + (pos as usize)) as i32;
        if (sc == 92 && pos + 1 < endOff) { pos += 2; continue; }
        pos += 1;
        if (sc == 34) break;
      }
      continue;
    }
    if (ch == 39) {
      // Skip quoted identifiers `'...'` on the same line; treat stray `'` (transpose) as punctuation.
      let qPos: i32 = pos + 1;
      let closed: bool = false;
      while (qPos < endOff) {
        let sc: i32 = load<u8>(src + (qPos as usize)) as i32;
        if (sc == 10 || sc == 13) break;
        if (sc == 92 && qPos + 1 < endOff) { qPos += 2; continue; }
        qPos += 1;
        if (sc == 39) { closed = true; break; }
      }
      pos = qPos if closed else pos + 1;
      continue;
    }

    if (!isIdentStart(ch)) {
      pos += 1;
      continue;
    }

    let idStart: i32 = pos;
    let idEnd: i32 = pos;
    while (idEnd < endOff && isIdentChar(load<u8>(src + (idEnd as usize)) as i32)) idEnd += 1;
    let idLen: i32 = idEnd - idStart;
    let idPtr: usize = src + (idStart as usize);

    // Check `annotation(...)` and skip balanced argument list.
    if (idLen == 10 && sliceEq(idPtr, 10, "annotation" as usize, 10)) {
      let np: i32 = skipWsAndComments(src, endOff, idEnd);
      if (np < endOff && (load<u8>(src + (np as usize)) as i32) == 40) {
        pos = skipBalancedParens(src, endOff, np);
        continue;
      }
    }

    // Check `within [A.B.C];`
    if (idLen == 6 && sliceEq(idPtr, 6, "within" as usize, 6)) {
      let np: i32 = skipWsAndComments(src, endOff, idEnd);
      stdBufReset(withinB);
      if (np < endOff && isIdentStart(load<u8>(src + (np as usize)) as i32)) {
        let dEnd: i32 = readDottedEnd(src, endOff, np);
        fastBufAppend(withinB, src + (np as usize), dEnd - np);
        pos = dEnd;
        continue;
      }
      pos = np;
      continue;
    }

    // Check `import ...;`
    if (idLen == 6 && sliceEq(idPtr, 6, "import" as usize, 6)) {
      let np: i32 = skipWsAndComments(src, endOff, idEnd);
      if (np < endOff && isIdentStart(load<u8>(src + (np as usize)) as i32)) {
        let d1End: i32 = readDottedEnd(src, endOff, np);
        let d1Ptr: usize = src + (np as usize);
        let d1Len: i32 = d1End - np;
        let after1: i32 = skipWsAndComments(src, endOff, d1End);
        if (after1 < endOff && (load<u8>(src + (after1 as usize)) as i32) == 61) {
          // `import Alias = Target;`
          let tStart: i32 = skipWsAndComments(src, endOff, after1 + 1);
          let tEnd: i32 = readDottedEnd(src, endOff, tStart);
          if (tEnd > tStart) {
            recordAlias(st, d1Ptr, d1Len, src + (tStart as usize), tEnd - tStart);
            enqueueFqn(st, src + (tStart as usize), tEnd - tStart);
            pos = tEnd;
            continue;
          }
        } else if (after1 + 1 < endOff && (load<u8>(src + (after1 as usize)) as i32) == 46 && (load<u8>(src + ((after1 + 1) as usize)) as i32) == 42) {
          // `import Pkg.*;`
          let m2: usize = scratchMark();
          let wBuf: usize = scratchAlloc(d1Len + 2);
          memory.copy(wBuf, d1Ptr, d1Len);
          memory.copy(wBuf + (d1Len as usize), ".*" as usize, 2);
          enqueueFqn(st, wBuf, d1Len + 2);
          scratchReset(m2);
          pos = after1 + 2;
          continue;
        } else {
          // `import Pkg.Item;`
          enqueueFqn(st, d1Ptr, d1Len);
          let lastDot: i32 = -1;
          for (let k: i32 = 0; k < d1Len; k += 1) {
            if ((load<u8>(d1Ptr + (k as usize)) as i32) == 46) lastDot = k;
          }
          if (lastDot >= 0 && lastDot + 1 < d1Len) {
            recordAlias(st, d1Ptr + ((lastDot + 1) as usize), d1Len - (lastDot + 1), d1Ptr, d1Len);
          }
          pos = d1End;
          continue;
        }
      }
      pos = idEnd;
      continue;
    }

    // Check `extends <Dotted>;`
    if (idLen == 7 && sliceEq(idPtr, 7, "extends" as usize, 7)) {
      let np: i32 = skipWsAndComments(src, endOff, idEnd);
      if (np < endOff && isIdentStart(load<u8>(src + (np as usize)) as i32)) {
        let dEnd: i32 = readDottedEnd(src, endOff, np);
        probeAndEnqueueWithin(st, stdBufDataPtr(withinB), stdBufLen(withinB), src + (np as usize), dEnd - np);
        pos = dEnd;
        continue;
      }
      pos = idEnd;
      continue;
    }

    // Skip class/package declaration names and `end <Name>` identifiers.
    if (isClassDeclOrEndKw(idPtr, idLen)) {
      let np: i32 = skipWsAndComments(src, endOff, idEnd);
      if (np < endOff && isIdentStart(load<u8>(src + (np as usize)) as i32)) {
        let skipEnd: i32 = np;
        while (skipEnd < endOff && isIdentChar(load<u8>(src + (skipEnd as usize)) as i32)) skipEnd += 1;
        pos = skipEnd;
        continue;
      }
      pos = idEnd;
      continue;
    }

    // General dotted chain `Seg0.Seg1...` or bare identifier `Ident`.
    let chainEnd: i32 = readDottedEnd(src, endOff, idStart);
    let chainLen: i32 = chainEnd - idStart;
    if (chainLen > idLen) {
      if (isTopLevelPkgName(st, idPtr, idLen)) {
        enqueueFqn(st, idPtr, chainLen);
      } else {
        tryResolveKnownPrefix(st, stdBufDataPtr(withinB), stdBufLen(withinB), idPtr, chainLen, idLen, true);
      }
    } else if (stdBufLen(withinB) > 0) {
      tryResolveKnownPrefix(st, stdBufDataPtr(withinB), stdBufLen(withinB), idPtr, idLen, idLen, false);
    }
    pos = chainEnd;
  }
}

function resolveAndLoadFqn(st: LoaderState, fqnPtr: usize, fqnLen: i32): void {
  if (fqnLen <= 0) return;
  let isWild: bool = fqnLen > 2 &&
    (load<u8>(fqnPtr + ((fqnLen - 2) as usize)) as i32) == 46 &&
    (load<u8>(fqnPtr + ((fqnLen - 1) as usize)) as i32) == 42;
  let cleanLen: i32 = fqnLen - 2 if isWild else fqnLen;

  let mark: usize = scratchMark();
  let dirPtr: usize = scratchAlloc(st.rootLen + cleanLen + 16);
  memory.copy(dirPtr, st.rootPtr, st.rootLen);
  let dirLen: i32 = st.rootLen;
  let curFqnPtr: usize = scratchAlloc(cleanLen + 8);
  let curFqnLen: i32 = 0;

  let pos: i32 = 0;
  let segIdx: i32 = 0;
  while (pos < cleanLen) {
    let sStart: i32 = pos;
    while (pos < cleanLen && (load<u8>(fqnPtr + (pos as usize)) as i32) != 46) pos += 1;
    let sLen: i32 = pos - sStart;
    if (sLen <= 0) break;

    if (curFqnLen > 0) {
      store<u8>(curFqnPtr + (curFqnLen as usize), 46u8);
      curFqnLen += 1;
    }
    memory.copy(curFqnPtr + (curFqnLen as usize), fqnPtr + (sStart as usize), sLen);
    curFqnLen += sLen;

    let skipFirst: bool = segIdx == 0 && st.stripTop && isTopLevelPkgName(st, fqnPtr + (sStart as usize), sLen);
    if (!skipFirst) {
      store<u8>(dirPtr + (dirLen as usize), 47u8);
      dirLen += 1;
      memory.copy(dirPtr + (dirLen as usize), fqnPtr + (sStart as usize), sLen);
      dirLen += sLen;
    }

    if (pathExistsDirCached(st, dirPtr, dirLen)) {
      loadPkgDirSupport(st, dirPtr, dirLen, curFqnPtr, curFqnLen);
    }
    if (!skipFirst) {
      loadJoinedFile(st, dirPtr, dirLen, ".mo" as usize, 3);
    }

    segIdx += 1;
    if (pos < cleanLen && (load<u8>(fqnPtr + (pos as usize)) as i32) == 46) pos += 1;
  }

  if (isWild && pathExistsDirCached(st, dirPtr, dirLen)) {
    loadDirMoFilesDedup(st, dirPtr, dirLen, 256);
  }
  scratchReset(mark);
}

function detectStripTop(st: LoaderState): void {
  if (st.topPkgLen <= 0) {
    st.stripTop = false;
    return;
  }
  let mark: usize = scratchMark();
  let subDirLen: i32 = st.rootLen + 1 + st.topPkgLen;
  let subDir: usize = scratchAlloc(subDirLen);
  memory.copy(subDir, st.rootPtr, st.rootLen);
  store<u8>(subDir + (st.rootLen as usize), 47u8);
  memory.copy(subDir + ((st.rootLen + 1) as usize), st.topPkgPtr, st.topPkgLen);
  if (pathExistsDirCached(st, subDir, subDirLen)) {
    st.stripTop = false;
    scratchReset(mark);
    return;
  }
  let subMo: usize = scratchAlloc(subDirLen + 3);
  memory.copy(subMo, subDir, subDirLen);
  memory.copy(subMo + (subDirLen as usize), ".mo" as usize, 3);
  let probe: usize = scratchAlloc(256);
  if (host_read_file(subMo, subDirLen + 3, probe, 256) != -1) {
    st.stripTop = false;
    scratchReset(mark);
    return;
  }
  let rootPkg: usize = scratchAlloc(st.rootLen + 11);
  memory.copy(rootPkg, st.rootPtr, st.rootLen);
  memory.copy(rootPkg + (st.rootLen as usize), "/package.mo" as usize, 11);
  st.stripTop = host_read_file(rootPkg, st.rootLen + 11, probe, 256) != -1;
  scratchReset(mark);
}

// Loads multi-file MSL package.mo chain + leaf class + transitive dependencies into a combined source buffer.
export function moLoadMslPackageSource(
  rootPtr: usize,
  rootLen: i32,
  fqnPtr: usize,
  fqnLen: i32,
  leafStartOut: ptr<i32>,
  leafLenOut: ptr<i32>
): usize {
  while (rootLen > 1 && (load<u8>(rootPtr + ((rootLen - 1) as usize)) as i32) == 47) {
    rootLen -= 1;
  }

  let firstDot: i32 = fqnLen;
  let lastDot: i32 = -1;
  for (let i: i32 = 0; i < fqnLen; i += 1) {
    if ((load<u8>(fqnPtr + (i as usize)) as i32) == 46) {
      if (firstDot == fqnLen) firstDot = i;
      lastDot = i;
    }
  }
  let leafStart: i32 = lastDot + 1 if lastDot >= 0 else 0;
  let leafLen: i32 = fqnLen - leafStart;

  let st: LoaderState = alloc(sizeof(LoaderState)) as LoaderState;
  st.comb = stdBufNew(2097152); // 2 MB initial growing combined source buffer
  st.rootPtr = rootPtr;
  st.rootLen = rootLen;
  st.topPkgPtr = fqnPtr;
  st.topPkgLen = firstDot;
  st.stripTop = false;
  st.pathInterner = stringInternerNew(0, 256, 16384);
  st.seenFiles = hashMapU64New(0, 256);
  st.dirExistsMap = hashMapU64New(0, 256);
  st.fqnInterner = stringInternerNew(0, 256, 16384);
  st.seenFqns = hashMapU64New(0, 256);
  st.knownMembers = hashMapU64New(0, 512);
  st.aliasMap = hashMapU64New(0, 128);
  st.qCap = 256;
  st.queue = alloc(st.qCap * 4) as ptr<i32>;
  st.qHead = 0;
  st.qTail = 0;
  st.filesLoaded = 0;
  st.maxFiles = 2048;
  st.withinB = stdBufNew(256);

  detectStripTop(st);
  if (st.stripTop) {
    loadPkgDirSupport(st, rootPtr, rootLen, st.topPkgPtr, st.topPkgLen);
  } else {
    loadJoinedFile(st, rootPtr, rootLen, "/package.mo" as usize, 11);
  }

  enqueueFqn(st, fqnPtr, fqnLen);
  while (st.qHead < st.qTail) {
    let fqnId: i32 = st.queue[st.qHead];
    st.qHead += 1;
    let qp: usize = stringInternerPtr(st.fqnInterner, fqnId);
    let ql: i32 = stringInternerLen(st.fqnInterner, fqnId);
    resolveAndLoadFqn(st, qp, ql);
  }

  if ((leafStartOut as usize) != 0) leafStartOut[0] = leafStart;
  if ((leafLenOut as usize) != 0) leafLenOut[0] = leafLen;
  return st.comb;
}
