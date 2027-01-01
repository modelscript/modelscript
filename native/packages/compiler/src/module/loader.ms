// SPDX-License-Identifier: AGPL-3.0-or-later
// Multi-file module loader, import resolver, and symbol linker.
import { readFile, readFileToStringView } from "@modelscript/std/sys/bootstrap/fs";
import {
  alloc,
  scratchAlloc,
  scratchMark,
  scratchMarkPool,
  scratchReset,
  scratchResetPool,
} from "@modelscript/std/mem/arena";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { printError } from "@modelscript/std/sys/bootstrap/io";
import { exit } from "@modelscript/std/sys/bootstrap/sys";
import { AstNode, DECL_FLAG_DECLARE, DECL_FLAG_EXPORT, NodeKind, invalidateAppendChildCache, newNode } from "../ir/ast";
import { CST_ERROR, CstArena, CstNode } from "../parse/cst";
import { HashMap } from "@modelscript/std/coll/hash-map";
import { String } from "@modelscript/std/text/string";
import { glrLowerErrorCount, setLowerFileId } from "../syntax/helpers";
import { hasTopExecStmts, lowerGlrCstToAst, synthesizeMainFromTopStmts } from "../syntax/lower";
import { aotGlrFormatRichError, aotGlrLastArena, ensureAotTablesLoaded, parseWithAotPool1, releaseAotGlrArena } from "../parse/driver";
import { resolvePackageImport } from "./package";
import { ALLOC_FALLBACK_HEAP, ALLOC_FALLBACK_RC, getAllocFallback } from "../passes/alloc-config";
import { diagCountError, diagErrorAtFileId, diagErrorAtFileIdSpan, diagFlushStructured, diagRegisterFile, diagRegisterFileSource } from "../diag";
import { getCheckerExitOnError } from "../check/diag";
import {
  findPrivateSymbol,
  PrivateSymbol,
  ShadowedSymbol,
  isShadowed,
  makeMangledName,
  mangleAstRefs,
} from "./mangle";
import {
  CompilerDb,
  compilerDbRecordImport,
  compilerDbRecordInput,
  compilerDbRecordModule,
  computeContentHash64,
  computeFileExportedSignatureHash,
  computeNormalizedContentHash64,
  formatHash64Hex,
  hashMixBytes,
  hashMixU64,
  saveCachedAst,
  tryLoadCachedAst,
} from "./query-driver";

let gLoaderQueryDb: usize = 0;
let gModCount: i32 = 0;
let gModCap: i32 = 0;
let gModPathPtrs: usize* = 0 as usize*;
let gModPathLens: i32* = 0 as i32*;
let gModHashes: u64* = 0 as u64*;
let gModNormHashes: u64* = 0 as u64*;
let gModSigHashes: u64* = 0 as u64*;
let gAstCacheHits: i32 = 0;
let gAstCacheMisses: i32 = 0;

function resetLoadedModules(): void {
  gModCount = 0;
  gAstCacheHits = 0;
  gAstCacheMisses = 0;
}

function recordLoadedModule(modId: i32, path: String, srcHash: u64, srcNormHash: u64, sigHash: u64): void {
  if (gModCount >= gModCap) {
    let newCap = (gModCap * 2) if gModCap > 0 else 64;
    unsafe { let newPtrs = alloc((newCap as usize) * sizeof(usize)) as usize*;
    let newLens = alloc((newCap as usize) * 4) as i32*;
    let newHashes = alloc((newCap as usize) * 8) as u64*;
    let newNormHashes = alloc((newCap as usize) * 8) as u64*;
    let newSigHashes = alloc((newCap as usize) * 8) as u64*;
    for (let i: i32 = 0; i < gModCount; i += 1) {
      newPtrs[i] = gModPathPtrs[i];
      newLens[i] = gModPathLens[i];
      newHashes[i] = gModHashes[i];
      newNormHashes[i] = gModNormHashes[i];
      newSigHashes[i] = gModSigHashes[i];
    }
    gModPathPtrs = newPtrs;
    gModPathLens = newLens;
    gModHashes = newHashes;
    gModNormHashes = newNormHashes;
    gModSigHashes = newSigHashes; }
    gModCap = newCap;
  }
  let idx = gModCount;
  unsafe { gModPathPtrs[idx] = path.data as usize;
  gModPathLens[idx] = path.len as i32;
  gModHashes[idx] = srcHash;
  gModNormHashes[idx] = srcNormHash;
  gModSigHashes[idx] = sigHash; }
  gModCount = idx + 1;
  if (gLoaderQueryDb != 0) {
    unsafe { let db = gLoaderQueryDb as CompilerDb;
    // Record the 8-byte content digest instead of duplicating full source text in compiler.qdb2.
    let hashBox = alloc(8) as u64*;
    hashBox[0] = srcHash;
    compilerDbRecordInput(db, modId, path, hashBox as usize, 8);
    compilerDbRecordModule(db, path, srcHash, sigHash); }
  }
}

export function setLoaderQueryDb(db: CompilerDb?): void {
  gLoaderQueryDb = (db as usize) if db != null else 0;
}

export function getLoadedModuleCount(): i32 {
  return gModCount;
}

export function getLoadedModulePath(idx: i32): String {
  if (idx < 0 || idx >= gModCount) return String.new(0, 0);
  unsafe { return String.new(gModPathPtrs[idx], gModPathLens[idx] as isize); }
}

export function getLoadedModulePathPtrs(): usize* {
  return gModPathPtrs;
}

export function getLoadedModulePathLens(): i32* {
  return gModPathLens;
}

export function getLoadedModuleHashes(): u64* {
  return gModHashes;
}

export function getLoadedModuleNormHashes(): u64* {
  return gModNormHashes;
}

export function getLoadedModuleSigHashes(): u64* {
  return gModSigHashes;
}

export function getLoaderAstCacheHits(): i32 {
  return gAstCacheHits;
}

export function getLoaderAstCacheMisses(): i32 {
  return gAstCacheMisses;
}

export function getLoadedModulePaths(outPtrs: usize*, outLens: i32*, maxCount: i32): i32 {
  let n = gModCount if gModCount < maxCount else maxCount;
  if (n < 0) return 0;
  for (let i: i32 = 0; i < n; i += 1) {
    unsafe { outPtrs[i] = gModPathPtrs[i];
    outLens[i] = gModPathLens[i]; }
  }
  return n;
}

export function computeModuleGraphHash(seed: u64): u64 {
  let h = seed;
  for (let i: i32 = 0; i < gModCount; i += 1) {
    unsafe { h = hashMixBytes(h, gModPathPtrs[i], gModPathLens[i]);
    h = hashMixU64(h, gModHashes[i]); }
  }
  return h;
}

class LoadedPath {
  path: String;
  modId: i32;
  expHead: usize;
  allExportsHead: usize;
  loadedDone: bool;

  constructor(path: String) {
    this.path = path;
    this.modId = -1;
    this.expHead = 0;
    this.allExportsHead = 0;
    this.loadedDone = false;
  }
}

function dirnameLen(path: String): isize {
  let i = path.len - 1;
  while (i >= 0) {
    unsafe { let ch = path.data[i] as i32;
    if (ch == '/' || ch == '\\') return i + 1; }
    i -= 1;
  }
  return 0;
}

function isDotDot(data: u8*, start: isize, len: isize): bool {
  unsafe { return len == 2 && (data[start] as i32) == '.' && (data[start + 1] as i32) == '.'; }
}

function canonicalizePath(raw: String): String {
  if (raw.len <= 0) {
    return String.new(alloc(1), 0);
  }
  let scMark = scratchMark();
  unsafe { let firstCh = raw.data[0] as i32;
  let isAbs = firstCh == '/' || firstCh == '\\';
  let maxSegs = raw.len + 1;
  let segStarts = scratchAlloc((maxSegs as usize) * 4) as i32*;
  let segLens = scratchAlloc((maxSegs as usize) * 4) as i32*;
  let segCount = 0;

  let i: isize = 0;
  while (i < raw.len) {
    while (i < raw.len) {
      let ch = raw.data[i] as i32;
      if (ch != '/' && ch != '\\') break;
      i += 1;
    }
    if (i >= raw.len) break;
    let sStart = i;
    while (i < raw.len) {
      let ch = raw.data[i] as i32;
      if (ch == '/' || ch == '\\') break;
      i += 1;
    }
    let sLen = i - sStart;
    if (sLen == 1 && (raw.data[sStart] as i32) == '.') {
      continue;
    }
    if (isDotDot(raw.data, sStart, sLen)) {
      if (segCount > 0 && !isDotDot(raw.data, segStarts[segCount - 1], segLens[segCount - 1])) {
        segCount -= 1;
      } else if (!isAbs) {
        segStarts[segCount] = sStart;
        segLens[segCount] = 2;
        segCount += 1;
      }
      continue;
    }
    segStarts[segCount] = sStart;
    segLens[segCount] = sLen;
    segCount += 1;
  }

  if (segCount == 0) {
    scratchReset(scMark);
    let buf = alloc(2) as u8*;
    buf[0] = ('/' if isAbs else '.') as u8;
    return String.fromBytes(buf, 1);
  }

  let totalLen: isize = 1 if isAbs else 0;
  for (k in 0..segCount) {
    if (k > 0) totalLen += 1;
    totalLen += segLens[k];
  }

  let outBuf = alloc(totalLen + 1) as u8*;
  let pos: isize = 0;
  if (isAbs) {
    outBuf[0] = '/' as u8;
    pos = 1;
  }
  for (k in 0..segCount) {
    if (k > 0) {
      outBuf[pos] = '/' as u8;
      pos += 1;
    }
    let ss = segStarts[k];
    let sl = segLens[k];
    for (j in 0..sl) {
      outBuf[pos + j] = raw.data[ss + j];
    }
    pos += sl;
  }
  scratchReset(scMark);
  return String.fromBytes(outBuf, totalLen); }
}

function endsWithExt4(s: String, e0: i32, e1: i32, e2: i32, e3: i32): bool {
  if (!s.isValid() || s.len < 4) return false;
  let off = s.len - 4;
  unsafe { return (s.data[off] as i32) == e0 &&
    (s.data[off + 1] as i32) == e1 &&
    (s.data[off + 2] as i32) == e2 &&
    (s.data[off + 3] as i32) == e3; }
}

function isCppScopedImport(spec: String): bool {
  if (!spec.isValid() || spec.len <= 4) return false;
  unsafe {
    return (spec.data[0] as i32) == 'c' &&
      (spec.data[1] as i32) == 'p' &&
      (spec.data[2] as i32) == 'p' &&
      (spec.data[3] as i32) == ':';
  }
}

function fnv1a64Bytes(data: u8*, len: isize): u64 {
  let h: u64 = 0xcbf29ce484222325 as u64;
  let prime: u64 = 0x100000001b3 as u64;
  if ((data as usize) == 0 || len <= 0) return h;
  for (let i: isize = 0; i < len; i += 1) {
    unsafe {
      let b = (data[i] as u64) & (0xff as u64);
      h = (h ^ b) * prime;
    }
  }
  return h;
}

function joinLoaderStr2(a: String, b: String): String {
  let total = a.len + b.len;
  unsafe {
    let out = alloc((total + 1) as usize) as u8*;
    for (let i: isize = 0; i < a.len; i += 1) {
      out[i] = a.data[i];
    }
    for (let i: isize = 0; i < b.len; i += 1) {
      out[a.len + i] = b.data[i];
    }
    out[total] = 0 as u8;
    return String.fromBytes(out, total);
  }
}

function joinLoaderStr3(a: String, b: String, c: String): String {
  let total = a.len + b.len + c.len;
  unsafe {
    let out = alloc((total + 1) as usize) as u8*;
    let pos: isize = 0;
    for (let i: isize = 0; i < a.len; i += 1) {
      out[pos] = a.data[i];
      pos += 1;
    }
    for (let i: isize = 0; i < b.len; i += 1) {
      out[pos] = b.data[i];
      pos += 1;
    }
    for (let i: isize = 0; i < c.len; i += 1) {
      out[pos] = c.data[i];
      pos += 1;
    }
    out[total] = 0 as u8;
    return String.fromBytes(out, total);
  }
}

function trimLoaderTail(s: String): String {
  if (!s.isValid() || s.len <= 0) return String.new(0, 0);
  let end = s.len;
  while (end > 0) {
    unsafe {
      let ch = s.data[end - 1] as i32;
      if (ch == '\n' || ch == '\r' || ch == ' ' || ch == '\t') {
        end -= 1;
      } else {
        break;
      }
    }
  }
  return s.slice(0, end);
}

function loaderFileExists(path: String, probeBuf: usize): bool {
  if (!path.isValid() || path.len <= 0) return false;
  let probe = readFile(path.data as usize, path.len, probeBuf, 16);
  return probe >= 0 || probe == -2;
}

function tryResolveCppIndex(cacheDir: String, headerKey: String, probeBuf: usize): String {
  if (!cacheDir.isValid() || cacheDir.len <= 0 || !headerKey.isValid() || headerKey.len <= 0) {
    return String.new(0, 0);
  }
  let hHex = formatHash64Hex(fnv1a64Bytes(headerKey.data, headerKey.len));
  let idxPath = joinLoaderStr3(cacheDir, String.fromCString("/index_" as usize), joinLoaderStr2(hHex, String.fromCString(".txt" as usize)));
  let entryRaw = readFileToStringView(idxPath);
  if (!entryRaw.isValid() || entryRaw.len <= 0) {
    return String.new(0, 0);
  }
  let entry = trimLoaderTail(entryRaw);
  if (!entry.isValid() || entry.len <= 0) {
    return String.new(0, 0);
  }
  let candidate = String.new(0, 0);
  unsafe {
    let c0 = entry.data[0] as i32;
    if (c0 == '/' || c0 == '\\') {
      candidate = entry;
    } else {
      candidate = joinLoaderStr3(cacheDir, String.fromCString("/" as usize), entry);
    }
  }
  if (loaderFileExists(candidate, probeBuf)) {
    return canonicalizePath(candidate);
  }
  return String.new(0, 0);
}

function resolveCppBridgeInDir(cacheDir: String, importerPath: String, rawHeader: String, probeBuf: usize): String {
  let hit = tryResolveCppIndex(cacheDir, rawHeader, probeBuf);
  if (hit.isValid() && hit.len > 0) return hit;

  unsafe {
    if (rawHeader.len > 2 && (rawHeader.data[0] as i32) == '.' && (rawHeader.data[1] as i32) == '/') {
      let stripped = rawHeader.slice(2, rawHeader.len);
      hit = tryResolveCppIndex(cacheDir, stripped, probeBuf);
      if (hit.isValid() && hit.len > 0) return hit;
    }
  }

  let absHeader = buildImportPathRaw(importerPath, rawHeader);
  hit = tryResolveCppIndex(cacheDir, absHeader, probeBuf);
  if (hit.isValid() && hit.len > 0) return hit;

  return String.new(0, 0);
}

function resolveCppBridgeImport(importerPath: String, rawHeader: String, probeBuf: usize): String {
  let cppSub = String.fromCString("/cpp" as usize);
  if (gLoaderQueryDb != 0) {
    unsafe {
      let db = gLoaderQueryDb as CompilerDb;
      if (db.cacheDir.isValid() && db.cacheDir.len > 0) {
        let dbCppDir = joinLoaderStr2(db.cacheDir, cppSub);
        let hit = resolveCppBridgeInDir(dbCppDir, importerPath, rawHeader, probeBuf);
        if (hit.isValid() && hit.len > 0) return hit;
      }
    }
  }

  let cwdCache = String.fromCString(".msc-cache/cpp" as usize);
  let hitCwd = resolveCppBridgeInDir(cwdCache, importerPath, rawHeader, probeBuf);
  if (hitCwd.isValid() && hitCwd.len > 0) return hitCwd;

  // Walk up parent directories of the importing file (bounded to 16 levels).
  let dirLen = dirnameLen(importerPath);
  if (dirLen > 1) {
    unsafe {
      let ch = importerPath.data[dirLen - 1] as i32;
      if (ch == '/' || ch == '\\') dirLen -= 1;
    }
  }
  let cacheRel = String.fromCString("/.msc-cache/cpp" as usize);
  for (step in 0..16) {
    if (dirLen <= 0) break;
    let curDir = String.fromBytes(importerPath.data, dirLen);
    let candCache = joinLoaderStr2(curDir, cacheRel);
    let hitParent = resolveCppBridgeInDir(candCache, importerPath, rawHeader, probeBuf);
    if (hitParent.isValid() && hitParent.len > 0) return hitParent;
    unsafe {
      if (dirLen == 1 && (importerPath.data[0] as i32) == '/') break;
    }
    let nextLen = dirLen;
    unsafe {
      while (nextLen > 0 && (importerPath.data[nextLen - 1] as i32) != '/') {
        nextLen -= 1;
      }
      if (nextLen > 1 && (importerPath.data[nextLen - 1] as i32) == '/') {
        nextLen -= 1;
      }
    }
    if (nextLen == dirLen) break;
    dirLen = nextLen;
  }

  return String.new(0, 0);
}

function buildImportPathRaw(base: String, rel: String): String {
  if (rel.len > 0) {
    unsafe { let c0 = rel.data[0] as i32;
    if (c0 == '/' || c0 == '\\') return canonicalizePath(rel); }
  }
  let savedMark = scratchMark();
  let dirLen = dirnameLen(base);
  let rawLen = dirLen + rel.len;
  unsafe { let rawBuf = scratchAlloc((rawLen + 1) as usize) as u8*;
  for (i in 0..dirLen) {
    rawBuf[i] = base.data[i];
  }
  for (i in 0..rel.len) {
    rawBuf[dirLen + i] = rel.data[i];
  }
  let res = canonicalizePath(String.fromBytes(rawBuf, rawLen));
  scratchReset(savedMark);
  return res; }
}

function buildImportPath(
  base: String,
  rel: String,
  ext0: i32,
  ext1: i32,
  ext2: i32
): String {
  let scMark = scratchMark();
  let dirLen = dirnameLen(base);
  let rawLen = dirLen + rel.len + 3;
  unsafe { let rawBuf = scratchAlloc((rawLen + 1) as usize) as u8*;
  for (i in 0..dirLen) {
    rawBuf[i] = base.data[i];
  }
  for (i in 0..rel.len) {
    rawBuf[dirLen + i] = rel.data[i];
  }
  rawBuf[dirLen + rel.len] = ext0 as u8;
  rawBuf[dirLen + rel.len + 1] = ext1 as u8;
  rawBuf[dirLen + rel.len + 2] = ext2 as u8;
  let res = canonicalizePath(String.fromBytes(rawBuf, rawLen));
  scratchReset(scMark);
  return res; }
}

function buildImportPath4(
  base: String,
  rel: String,
  ext0: i32,
  ext1: i32,
  ext2: i32,
  ext3: i32
): String {
  let savedMark = scratchMark();
  let dirLen = dirnameLen(base);
  let rawLen = dirLen + rel.len + 4;
  unsafe { let rawBuf = scratchAlloc((rawLen + 1) as usize) as u8*;
  for (i in 0..dirLen) {
    rawBuf[i] = base.data[i];
  }
  for (i in 0..rel.len) {
    rawBuf[dirLen + i] = rel.data[i];
  }
  rawBuf[dirLen + rel.len] = ext0 as u8;
  rawBuf[dirLen + rel.len + 1] = ext1 as u8;
  rawBuf[dirLen + rel.len + 2] = ext2 as u8;
  rawBuf[dirLen + rel.len + 3] = ext3 as u8;
  let res = canonicalizePath(String.fromBytes(rawBuf, rawLen));
  scratchReset(savedMark);
  return res; }
}

function buildImportIndexPath(
  base: String,
  rel: String,
  ext0: i32,
  ext1: i32,
  ext2: i32
): String {
  let savedMark = scratchMark();
  let dirLen = dirnameLen(base);
  let prefixLen = dirLen + rel.len;
  let rawLen = prefixLen + 9;
  unsafe { let rawBuf = scratchAlloc((rawLen + 1) as usize) as u8*;
  for (i in 0..dirLen) {
    rawBuf[i] = base.data[i];
  }
  for (i in 0..rel.len) {
    rawBuf[dirLen + i] = rel.data[i];
  }
  rawBuf[prefixLen] = '/' as u8;
  rawBuf[prefixLen + 1] = 'i' as u8;
  rawBuf[prefixLen + 2] = 'n' as u8;
  rawBuf[prefixLen + 3] = 'd' as u8;
  rawBuf[prefixLen + 4] = 'e' as u8;
  rawBuf[prefixLen + 5] = 'x' as u8;
  rawBuf[prefixLen + 6] = ext0 as u8;
  rawBuf[prefixLen + 7] = ext1 as u8;
  rawBuf[prefixLen + 8] = ext2 as u8;
  let res = canonicalizePath(String.fromBytes(rawBuf, rawLen));
  scratchReset(savedMark);
  return res; }
}

function buildImportIndexPath4(
  base: String,
  rel: String,
  ext0: i32,
  ext1: i32,
  ext2: i32,
  ext3: i32
): String {
  let savedMark = scratchMark();
  let dirLen = dirnameLen(base);
  let prefixLen = dirLen + rel.len;
  let rawLen = prefixLen + 10;
  unsafe { let rawBuf = scratchAlloc((rawLen + 1) as usize) as u8*;
  for (i in 0..dirLen) {
    rawBuf[i] = base.data[i];
  }
  for (i in 0..rel.len) {
    rawBuf[dirLen + i] = rel.data[i];
  }
  rawBuf[prefixLen] = '/' as u8;
  rawBuf[prefixLen + 1] = 'i' as u8;
  rawBuf[prefixLen + 2] = 'n' as u8;
  rawBuf[prefixLen + 3] = 'd' as u8;
  rawBuf[prefixLen + 4] = 'e' as u8;
  rawBuf[prefixLen + 5] = 'x' as u8;
  rawBuf[prefixLen + 6] = ext0 as u8;
  rawBuf[prefixLen + 7] = ext1 as u8;
  rawBuf[prefixLen + 8] = ext2 as u8;
  rawBuf[prefixLen + 9] = ext3 as u8;
  let res = canonicalizePath(String.fromBytes(rawBuf, rawLen));
  scratchReset(savedMark);
  return res; }
}

function hasCstErrorNode(arena: CstArena, nodeId: i32, depth: i32): bool {
  if ((arena as usize) == 0 || nodeId < 0) return false;
  return arena.hasError(nodeId);
}

function emitSimpleLoaderError(path: String, msg: u8*): void {
  diagCountError();
  let out = `${path}${String.fromCString(msg as usize)}`;
  printError(out.data as usize, out.len);
}

function offsetToLineCol(src: String, offset: isize, outLine: i32*, outCol: i32*): void {
  let line = 1;
  let col = 1;
  for (i in 0..offset) {
    unsafe { if ((src.data[i] as i32) == '\n') {
      line += 1;
      col = 1;
    } else {
      col += 1;
    } }
  }
  unsafe { outLine[0] = line;
  outCol[0] = col; }
}

function reportCstErrors(
  fid: i32,
  arena: CstArena,
  nodeId: i32,
  prevEnd: i32,
  src: String,
  depth: i32,
  seenStarts: i32*,
  seenEnds: i32*,
  countOut: i32*,
  maxErrors: i32
): void {
  unsafe { if ((arena as usize) == 0 || depth > 1024 || nodeId < 0 || countOut[0] >= maxErrors) return;
  let n = arena.nodePtr(nodeId) as CstNode;
  let ns = (prevEnd + n.padLen) if n.byteLen >= 0 else -1;
  let ne = (ns + n.byteLen) if n.byteLen >= 0 else -1;
  if (n.kind == CST_ERROR) {
    let start: isize = ns as isize;
    if (start < 0) start = 0;
    if (start > src.len) start = src.len;
    let end: isize = ne as isize;
    if (end < start) end = start;
    if (end > src.len) end = src.len;
    // Deduplicate identical (start, end) spans produced by recovery unwinding.
    for (let si = 0; si < countOut[0]; si += 1) {
      if (seenStarts[si] == (start as i32) && seenEnds[si] == (end as i32)) return;
    }
    let idx = countOut[0];
    seenStarts[idx] = start as i32;
    seenEnds[idx] = end as i32;
    countOut[0] = idx + 1;

    let lcBuf = alloc(8) as i32*;
    offsetToLineCol(src, start, lcBuf, (lcBuf as usize + 4) as i32*);
    let line = lcBuf[0];
    let col = lcBuf[1];
    offsetToLineCol(src, end, lcBuf, (lcBuf as usize + 4) as i32*);
    let endLine = lcBuf[0];
    let endCol = lcBuf[1];

    let msg: String = aotGlrFormatRichError(arena, nodeId, start as i32, end as i32, src);
    diagErrorAtFileIdSpan(fid, line, col, endLine, endCol, msg);
    return;
  }
  let ch = n.firstChild;
  let cur = ns if ns >= 0 else 0;
  while (ch >= 0 && countOut[0] < maxErrors) {
    let cn = arena.nodePtr(ch) as CstNode;
    reportCstErrors(fid, arena, ch, cur, src, depth + 1, seenStarts, seenEnds, countOut, maxErrors);
    if (cn.byteLen >= 0) cur = cur + cn.padLen + cn.byteLen;
    ch = cn.nextSibling;
  } }
}

class ModuleLoader {
  private loaded: HashMap<String, LoadedPath>;
  private firstExportedSym: usize;
  private nextModuleId: i32;
  private mergedTail: AstNode?;
  private probeBuf: usize;

  constructor() {
    this.loaded = new HashMap<String, LoadedPath>(32);
    this.firstExportedSym = 0;
    this.nextModuleId = 0;
    this.mergedTail = null;
    this.probeBuf = alloc(16);
  }

  private findLoaded(path: String): LoadedPath {
    let loaded: HashMap<String, LoadedPath> = this.loaded;
    return loaded.getOr(path, 0 as LoadedPath);
  }

  private tryLoadIfPresent(candPath: String, mergedProg: AstNode): LoadedPath {
    let already = this.findLoaded(candPath);
    if ((already as usize) != 0) return already;
    let probe = readFile(candPath.data as usize, candPath.len, this.probeBuf, 16);
    if (probe >= 0 || probe == -2) {
      return this.loadModule(candPath, mergedProg);
    }
    return 0 as LoadedPath;
  }

  private markLoaded(path: String): LoadedPath {
    let lp = new LoadedPath(path);
    let loaded: HashMap<String, LoadedPath> = this.loaded;
    loaded.put(path, lp);
    return lp;
  }

  private claimExportedSym(name: String): void {
    let ss = ShadowedSymbol { ptr: name.data as usize, len: name.len as i32, next: this.firstExportedSym };
    this.firstExportedSym = ss as usize;
  }

  private pushPrivateSymbol(head: usize, oldName: String, newName: String): usize {
    let ps = PrivateSymbol {
      oldPtr: oldName.data as usize,
      oldLen: oldName.len as i32,
      newPtr: newName.data as usize,
      newLen: newName.len as i32,
      next: head,
    };
    return ps as usize;
  }

  private rewriteNamespaceChain(head: AstNode?, ns: String, expHead: usize, depth: i32): void {
    let cur = head;
    while (cur != null) {
      let nxt = cur.next;
      this.rewriteNamespaceRefs(cur, ns, expHead, depth);
      cur = nxt;
    }
  }

  private destructureShadowsName(firstChild: AstNode?, ns: String): bool {
    let ch = firstChild;
    while (ch != null) {
      if ((ch.kind == NodeKind.Ident || ch.kind == NodeKind.Prop) && ch.nameLen > 0 && ch.nameView().equals(ns)) {
        return true;
      }
      ch = ch.next;
    }
    return false;
  }

  // Rewrites `ns.member` into `Ident(resolvedName)` for `import * as ns from "..."`.
  private rewriteNamespaceRefs(node: AstNode?, ns: String, expHead: usize, depth: i32): void {
    if (node == null || depth > 256) return;
    let k = node.kind;
    if (k == NodeKind.TypeNamed && node.op == 2 && node.extLen > 0 && node.extView().equals(ns)) {
      let mapped = node.nameView();
      if (expHead != 0) {
        let psPtr = findPrivateSymbol(expHead, mapped);
        if (psPtr != 0) {
          unsafe { let ps = psPtr as PrivateSymbol;
          mapped = String.new(ps.newPtr, ps.newLen); }
        }
      }
      node.extPtr = 0;
      node.extLen = 0;
      node.op = 0;
      node.namePtr = mapped.data as usize;
      node.nameLen = mapped.len as i32;
      if (node.firstChild != null) this.rewriteNamespaceChain(node.firstChild, ns, expHead, depth + 1);
      return;
    }
    if (k == NodeKind.Member) {
      let base = node.left;
      if (base != null && base.kind == NodeKind.Ident) {
        if (base.nameView().equals(ns)) {
          let mapped = node.nameView();
          if (expHead != 0) {
            let psPtr = findPrivateSymbol(expHead, mapped);
            if (psPtr != 0) {
              unsafe { let ps = psPtr as PrivateSymbol;
              mapped = String.new(ps.newPtr, ps.newLen); }
            }
          }
          node.kind = NodeKind.Ident;
          node.left = null;
          node.namePtr = mapped.data as usize;
          node.nameLen = mapped.len as i32;
          if (node.extra != null) this.rewriteNamespaceChain(node.extra, ns, expHead, depth + 1);
          return;
        }
      }
    }
    if (k == NodeKind.Fn || k == NodeKind.MacroFn || k == NodeKind.Lambda) {
      if (node.typeNode != null) this.rewriteNamespaceChain(node.typeNode, ns, expHead, depth + 1);
      if (node.throwsType != null) this.rewriteNamespaceChain(node.throwsType, ns, expHead, depth + 1);
      if (node.extra != null) this.rewriteNamespaceChain(node.extra, ns, expHead, depth + 1);
      if (node.left != null) this.rewriteNamespaceChain(node.left, ns, expHead, depth + 1);
      let shadowed = false;
      let p = node.firstChild;
      while (p != null) {
        let nxt = p.next;
        if (!shadowed) this.rewriteNamespaceRefs(p, ns, expHead, depth + 1);
        else if (p.typeNode != null) this.rewriteNamespaceChain(p.typeNode, ns, expHead, depth + 1);
        if (p.kind == NodeKind.Param && p.nameLen > 0 && p.nameView().equals(ns)) {
          shadowed = true;
        }
        p = nxt;
      }
      if (!shadowed && node.right != null) {
        this.rewriteNamespaceRefs(node.right, ns, expHead, depth + 1);
      }
      return;
    }
    if (k == NodeKind.Block) {
      let ch = node.firstChild;
      while (ch != null) {
        let nxt = ch.next;
        this.rewriteNamespaceRefs(ch, ns, expHead, depth + 1);
        if (ch.kind == NodeKind.Let || ch.kind == NodeKind.Signal || ch.kind == NodeKind.Derived) {
          if ((ch.nameLen > 0 && ch.nameView().equals(ns)) || this.destructureShadowsName(ch.firstChild, ns)) {
            break;
          }
        }
        ch = nxt;
      }
      return;
    }
    if (k == NodeKind.ForIn) {
      if (node.left != null) this.rewriteNamespaceRefs(node.left, ns, expHead, depth + 1);
      let shadowed = (node.nameLen > 0 && node.nameView().equals(ns)) || this.destructureShadowsName(node.firstChild, ns);
      if (!shadowed && node.right != null) this.rewriteNamespaceRefs(node.right, ns, expHead, depth + 1);
      return;
    }
    if (k == NodeKind.For) {
      let ex = node.extra;
      if (ex != null) this.rewriteNamespaceRefs(ex, ns, expHead, depth + 1);
      let shadowed =
        ex != null &&
        ex.kind == NodeKind.Let &&
        ((ex.nameLen > 0 && ex.nameView().equals(ns)) || this.destructureShadowsName(ex.firstChild, ns));
      if (!shadowed) {
        if (node.left != null) this.rewriteNamespaceRefs(node.left, ns, expHead, depth + 1);
        if (node.right != null) this.rewriteNamespaceRefs(node.right, ns, expHead, depth + 1);
        if (node.firstChild != null) this.rewriteNamespaceChain(node.firstChild, ns, expHead, depth + 1);
      }
      return;
    }
    if (k == NodeKind.Try) {
      if (node.left != null) this.rewriteNamespaceRefs(node.left, ns, expHead, depth + 1);
      let shadowed = (node.op == 1 || node.op == 3) && node.nameLen > 0 && node.nameView().equals(ns);
      if (!shadowed && node.right != null) this.rewriteNamespaceRefs(node.right, ns, expHead, depth + 1);
      return;
    }
    if (k == NodeKind.SyncStmt) {
      if (node.firstChild != null) this.rewriteNamespaceChain(node.firstChild, ns, expHead, depth + 1);
      if (node.right != null) this.rewriteNamespaceRefs(node.right, ns, expHead, depth + 1);
      return;
    }
    if (node.typeNode != null) this.rewriteNamespaceChain(node.typeNode, ns, expHead, depth + 1);
    if (node.throwsType != null) this.rewriteNamespaceChain(node.throwsType, ns, expHead, depth + 1);
    if (node.left != null) this.rewriteNamespaceRefs(node.left, ns, expHead, depth + 1);
    if (node.right != null) this.rewriteNamespaceRefs(node.right, ns, expHead, depth + 1);
    if (node.extra != null) this.rewriteNamespaceChain(node.extra, ns, expHead, depth + 1);
    if (node.firstChild != null) this.rewriteNamespaceChain(node.firstChild, ns, expHead, depth + 1);
  }

  private collectImportAliases(head: usize, targetExpHead: usize, firstAlias: AstNode?): usize {
    let curHead = head;
    let aChild = firstAlias;
    while (aChild != null) {
      if (aChild.kind == NodeKind.Prop && aChild.extLen > 0) {
        let extName = String.new(aChild.extPtr, aChild.extLen);
        let localName = aChild.nameView() if aChild.nameLen > 0 else extName;
        let mappedName = extName;
        if (targetExpHead != 0) {
          let expPsPtr = findPrivateSymbol(targetExpHead, extName);
          if (expPsPtr != 0) {
            unsafe { let expPs = expPsPtr as PrivateSymbol;
            mappedName = String.new(expPs.newPtr, expPs.newLen); }
          }
        }
        if (!localName.equals(mappedName)) {
          curHead = this.pushPrivateSymbol(curHead, localName, mappedName);
        }
      }
      aChild = aChild.next;
    }
    return curHead;
  }

  private loadModule(path: String, mergedProg: AstNode): LoadedPath {
    let existingLp = this.findLoaded(path);
    if ((existingLp as usize) != 0) return existingLp;
    let lp = this.markLoaded(path);

    let src = readFileToStringView(path);
    if (!src.isValid()) {
      emitSimpleLoaderError(path, ":1:1: error: could not read file\n");
      if (getCheckerExitOnError()) exit(2);
      return lp;
    }

    let srcHash = computeContentHash64(src.data as usize, src.len as i32);
    let srcNormHash = computeNormalizedContentHash64(src.data as usize, src.len as i32);
    let fid = diagRegisterFile(path);
    diagRegisterFileSource(fid, src.data as usize, src.len as i32);

    let prog: AstNode? = null;
    let sigHash: u64 = 0 as u64;
    let srcHashHex = String.new(0, 0);
    let astCacheHit = false;
    if (gLoaderQueryDb != 0) {
      unsafe { let db = gLoaderQueryDb as CompilerDb;
      srcHashHex = formatHash64Hex(srcHash);
      let sigBox = alloc(8) as u64*;
      let cachedProg = tryLoadCachedAst(
        db.cacheDir,
        srcHashHex,
        srcHash,
        src.data as usize,
        src.len as i32,
        fid,
        sigBox
      );
      if (cachedProg != null) {
        prog = cachedProg;
        sigHash = sigBox[0];
        astCacheHit = true;
        gAstCacheHits += 1;
      } else {
        gAstCacheMisses += 1;
      } }
    }

    if (!astCacheHit) {
      ensureAotTablesLoaded();
      let cstMark = scratchMarkPool(1);
      let root = parseWithAotPool1(src);
      let cstArena = aotGlrLastArena();
      if (root < 0) {
        releaseAotGlrArena(cstArena);
        scratchResetPool(1, cstMark);
        emitSimpleLoaderError(path, ":1:1: error: parse failed\n");
        if (getCheckerExitOnError()) exit(1);
        return lp;
      }
      if (hasCstErrorNode(cstArena, root, 0)) {
        let maxParseErrors = 20;
        unsafe { let seenStarts = alloc(maxParseErrors * 4) as i32*;
        let seenEnds = alloc(maxParseErrors * 4) as i32*;
        let countOut = alloc(4) as i32*;
        countOut[0] = 0;
        reportCstErrors(fid, cstArena, root, 0, src, 0, seenStarts, seenEnds, countOut, maxParseErrors);
        releaseAotGlrArena(cstArena);
        scratchResetPool(1, cstMark);
        if (countOut[0] == 0) {
          emitSimpleLoaderError(path, ":1:1: error: syntax error\n");
        } }
        if (getCheckerExitOnError()) {
          diagFlushStructured();
          exit(1);
        }
        return lp;
      }
      setLowerFileId(fid);
      let lowered = lowerGlrCstToAst(cstArena, root, src.data as usize);
      releaseAotGlrArena(cstArena);
      scratchResetPool(1, cstMark);
      if (glrLowerErrorCount() > 0) {
        emitSimpleLoaderError(path, ":1:1: error: CST lowering failed\n");
        if (getCheckerExitOnError()) exit(1);
        return lp;
      }
      prog = lowered;
      sigHash = computeFileExportedSignatureHash(lowered, -1);
      if (gLoaderQueryDb != 0) {
        unsafe { let db = gLoaderQueryDb as CompilerDb;
        saveCachedAst(
          db.cacheDir,
          srcHashHex,
          srcHash,
          sigHash,
          lowered,
          src.data as usize,
          src.len as i32
        ); }
      }
    }
    if (prog == null) return lp;
    let modId = this.nextModuleId;
    this.nextModuleId += 1;
    lp.modId = modId;
    recordLoadedModule(modId, path, srcHash, srcNormHash, sigHash);
    if (modId == 0) {
      if (synthesizeMainFromTopStmts(prog) < 0) {
        emitSimpleLoaderError(path, ":1:1: error: cannot define both top-level statements and 'main()'\n");
        if (getCheckerExitOnError()) exit(1);
        return lp;
      }
    } else if (hasTopExecStmts(prog)) {
      emitSimpleLoaderError(path, ":1:1: error: top-level statements are only allowed in the entry module\n");
      if (getCheckerExitOnError()) exit(1);
      return lp;
    }

    let privHead: usize = 0;
    let expHead: usize = 0;
    let claimedInMod: usize = 0;
    let mCur = prog.firstChild;
    while (mCur != null) {
      let md = mCur;
      let isPriv: bool =
        (
          ((md.kind == NodeKind.Fn || md.kind == NodeKind.MacroFn) && (md.op & (DECL_FLAG_EXPORT | DECL_FLAG_DECLARE)) == 0) ||
          (md.kind == NodeKind.GlobalLet && (md.op & DECL_FLAG_EXPORT) == 0) ||
          ((md.kind == NodeKind.Struct || md.kind == NodeKind.Class || md.kind == NodeKind.Enum || md.kind == NodeKind.Newtype || md.kind == NodeKind.Mmio || md.kind == NodeKind.Trait) && (md.op & DECL_FLAG_EXPORT) == 0 && modId > 0)
        ) &&
        md.nameLen > 0;
      let isExp: bool =
        !isPriv &&
        md.nameLen > 0 &&
        (md.kind == NodeKind.Fn || md.kind == NodeKind.MacroFn || md.kind == NodeKind.GlobalLet || md.kind == NodeKind.Struct || md.kind == NodeKind.Class || md.kind == NodeKind.Enum || md.kind == NodeKind.Newtype || md.kind == NodeKind.Mmio || md.kind == NodeKind.Trait || md.kind == NodeKind.Entity || md.kind == NodeKind.Metaclass) &&
        (md.op & DECL_FLAG_EXPORT) != 0;

      if (isPriv) {
        let origName = md.nameView();
        let mangled = makeMangledName(modId, origName);
        privHead = this.pushPrivateSymbol(privHead, origName, mangled);
        md.namePtr = mangled.data as usize;
        md.nameLen = mangled.len as i32;
      } else if (isExp) {
        let origName = md.nameView();
        let expSym = ShadowedSymbol { ptr: origName.data as usize, len: origName.len as i32, next: lp.allExportsHead };
        lp.allExportsHead = expSym as usize;
        if (modId > 0 && isShadowed(claimedInMod, origName)) {
          // Reuse the exact decision already made for this symbol name in the current module
          // so multiple `export function foo(...)` overloads share one base family name.
          let prevPs = findPrivateSymbol(expHead, origName);
          if (prevPs != 0) {
            unsafe { let ps = prevPs as PrivateSymbol;
            md.namePtr = ps.newPtr;
            md.nameLen = ps.newLen; }
            if (md.kind == NodeKind.Fn) {
              md.op = md.op & (~DECL_FLAG_EXPORT);
            }
          }
        } else if (modId > 0 && isShadowed(this.firstExportedSym, origName)) {
          let mangled = makeMangledName(modId, origName);
          privHead = this.pushPrivateSymbol(privHead, origName, mangled);
          expHead = this.pushPrivateSymbol(expHead, origName, mangled);
          let modSym = ShadowedSymbol { ptr: origName.data as usize, len: origName.len as i32, next: claimedInMod };
          claimedInMod = modSym as usize;

          md.setNameView(mangled);
          if (md.kind == NodeKind.Fn) {
            md.op = md.op & (~DECL_FLAG_EXPORT);
          }
        } else {
          let modSym = ShadowedSymbol { ptr: origName.data as usize, len: origName.len as i32, next: claimedInMod };
          claimedInMod = modSym as usize;
          this.claimExportedSym(origName);
        }
      }
      mCur = md.next;
    }
    lp.expHead = expHead;

    if (privHead != 0) {
      mCur = prog.firstChild;
      while (mCur != null) {
        let nxt = mCur.next;
        mangleAstRefs(mCur, privHead, 0);
        mCur = nxt;
      }
    }

    let impHead: usize = 0;
    let cur = prog.firstChild;
    while (cur != null) {
      let decl = cur;
      if (decl.kind == NodeKind.Import) {
        let targetLp = 0 as LoadedPath;
        let importSpec = decl.nameView();
        if (isCppScopedImport(importSpec)) {
          let cppHeader = importSpec.slice(4, importSpec.len);
          let cppMsPath = resolveCppBridgeImport(path, cppHeader, this.probeBuf);
          if (cppMsPath.isValid() && cppMsPath.len > 0) {
            targetLp = this.loadModule(canonicalizePath(cppMsPath), mergedProg);
          } else {
            diagErrorAtFileId(
              fid,
              decl.line,
              decl.col,
              `C++ bridge bindings not found for '${cppHeader}'; run: node tools/cpp-bridge/bridge.mjs --header ${cppHeader}`
            );
            cur = decl.next;
            continue;
          }
        } else {
          unsafe { let firstCh = (importSpec.data[0] as i32) if importSpec.len > 0 else 0;
          if (firstCh != '.' && firstCh != '/' && firstCh != 0) {
            let pkgRes = resolvePackageImport(path, importSpec);
            if (pkgRes.isValid() && pkgRes.len > 0) {
              targetLp = this.loadModule(canonicalizePath(pkgRes), mergedProg);
            }
          } }
        }
        if ((targetLp as usize) == 0) {
          if (endsWithExt4(importSpec, '.', 'm', 's', 'x')) {
            let directMsxPath = buildImportPathRaw(path, importSpec);
            targetLp = this.tryLoadIfPresent(directMsxPath, mergedProg);
            if ((targetLp as usize) == 0) {
              targetLp = this.loadModule(directMsxPath, mergedProg);
            }
          } else {
            let msPath = buildImportPath(path, importSpec, '.', 'm', 's');
            targetLp = this.tryLoadIfPresent(msPath, mergedProg);
            if ((targetLp as usize) == 0) {
              let msxPath = buildImportPath4(path, importSpec, '.', 'm', 's', 'x');
              targetLp = this.tryLoadIfPresent(msxPath, mergedProg);
            }
            if ((targetLp as usize) == 0) {
              let idxMsPath = buildImportIndexPath(path, importSpec, '.', 'm', 's');
              targetLp = this.tryLoadIfPresent(idxMsPath, mergedProg);
            }
            if ((targetLp as usize) == 0) {
              let idxMsxPath = buildImportIndexPath4(path, importSpec, '.', 'm', 's', 'x');
              targetLp = this.tryLoadIfPresent(idxMsxPath, mergedProg);
            }
            if ((targetLp as usize) == 0) {
              let tsPath = buildImportPath(path, importSpec, '.', 't', 's');
              targetLp = this.loadModule(tsPath, mergedProg);
            }
          }
        }
        if ((targetLp as usize) != 0 && targetLp.modId >= 0 && gLoaderQueryDb != 0) {
          unsafe { compilerDbRecordImport(gLoaderQueryDb as CompilerDb, modId, targetLp.modId); }
        }
        let targetExpHead: usize = targetLp.expHead if (targetLp as usize) != 0 else 0;
        if (decl.intVal == 1) {
          if (decl.firstChild == null) {
            let te = targetExpHead;
            while (te != 0) {
              unsafe { let ten = te as PrivateSymbol;
              lp.expHead = this.pushPrivateSymbol(
                lp.expHead,
                String.new(ten.oldPtr, ten.oldLen),
                String.new(ten.newPtr, ten.newLen)
              );
              te = ten.next; }
            }
            if ((targetLp as usize) != 0) {
              let ae = targetLp.allExportsHead;
              while (ae != 0) {
                unsafe { let aen = ae as ShadowedSymbol;
                let copySym = ShadowedSymbol { ptr: aen.ptr, len: aen.len, next: lp.allExportsHead };
                lp.allExportsHead = copySym as usize;
                ae = aen.next; }
              }
            }
          } else {
            lp.expHead = this.collectImportAliases(lp.expHead, targetExpHead, decl.firstChild);
            let rx = decl.firstChild;
            while (rx != null) {
              if (rx.kind == NodeKind.Prop && rx.extLen > 0) {
                let rexpName = rx.nameView() if rx.nameLen > 0 else String.new(rx.extPtr, rx.extLen);
                let rs = ShadowedSymbol { ptr: rexpName.data as usize, len: rexpName.len as i32, next: lp.allExportsHead };
                lp.allExportsHead = rs as usize;
              }
              rx = rx.next;
            }
          }
          cur = decl.next;
          continue;
        }
        if (decl.intVal == 2 && decl.extLen > 0) {
          let ns = String.new(decl.extPtr, decl.extLen);
          let rc = prog.firstChild;
          while (rc != null) {
            let nxtRc = rc.next;
            if (rc.kind != NodeKind.Import) {
              this.rewriteNamespaceRefs(rc, ns, targetExpHead, 0);
            }
            rc = nxtRc;
          }
          cur = decl.next;
          continue;
        }
        if ((targetLp as usize) != 0 && targetLp.loadedDone && decl.firstChild != null) {
          let chk: AstNode? = decl.firstChild;
          while (chk != null) {
            if (chk.kind == NodeKind.Prop && chk.extLen > 0) {
              let wanted = String.new(chk.extPtr, chk.extLen);
              if (!isShadowed(targetLp.allExportsHead, wanted)) {
                let errLine = chk.line if chk.line > 0 else decl.line;
                let errCol = chk.col if chk.col > 0 else decl.col;
                diagErrorAtFileId(fid, errLine, errCol, `module '${importSpec}' does not export '${wanted}'`);
              }
            }
            chk = chk.next;
          }
        }
        impHead = this.collectImportAliases(impHead, targetExpHead, decl.firstChild);
      }
      cur = decl.next;
    }

    if (impHead != 0) {
      mCur = prog.firstChild;
      while (mCur != null) {
        let nxt = mCur.next;
        mangleAstRefs(mCur, impHead, 0);
        mCur = nxt;
      }
    }

    let tail = this.mergedTail ?? mergedProg.firstChild;
    if (tail != null) {
      while (true) {
        let nxt = tail.next;
        if (nxt == null) break;
        tail = nxt;
      }
    }
    cur = prog.firstChild;
    while (cur != null) {
      let nextDecl = cur.next;
      if (cur.kind != NodeKind.Import || cur.resolvedIdx > 0) {
        cur.next = null;
        if (tail == null) {
          mergedProg.firstChild = cur;
        } else {
          tail.next = cur;
        }
        tail = cur;
      }
      cur = nextDecl;
    }
    this.mergedTail = tail;
    invalidateAppendChildCache();
    lp.loadedDone = true;
    return lp;
  }

  private astHasHeapAllocAnn(node: AstNode?, depth: i32): bool {
    if (node == null || depth > 128) return false;
    let cur: AstNode? = node;
    while (cur != null) {
      let n = cur;
      if (n.kind == NodeKind.Annotation && n.nameView() == "alloc") {
        let arg = n.firstChild;
        if (arg != null && (arg.kind == NodeKind.Ident || arg.kind == NodeKind.Member) && arg.nameView() == "Heap") {
          return true;
        }
      }
      if (n.typeNode != null && this.astHasHeapAllocAnn(n.typeNode, depth + 1)) return true;
      if (n.extra != null && this.astHasHeapAllocAnn(n.extra, depth + 1)) return true;
      if (n.left != null && this.astHasHeapAllocAnn(n.left, depth + 1)) return true;
      if (n.right != null && this.astHasHeapAllocAnn(n.right, depth + 1)) return true;
      if (n.firstChild != null && this.astHasHeapAllocAnn(n.firstChild, depth + 1)) return true;
      cur = n.next;
    }
    return false;
  }

  private astHasTemplate(node: AstNode?, depth: i32): bool {
    if (node == null || depth > 128) return false;
    let cur: AstNode? = node;
    while (cur != null) {
      let n = cur;
      if (n.kind == NodeKind.Template) return true;
      if (n.typeNode != null && this.astHasTemplate(n.typeNode, depth + 1)) return true;
      if (n.extra != null && this.astHasTemplate(n.extra, depth + 1)) return true;
      if (n.left != null && this.astHasTemplate(n.left, depth + 1)) return true;
      if (n.right != null && this.astHasTemplate(n.right, depth + 1)) return true;
      if (n.firstChild != null && this.astHasTemplate(n.firstChild, depth + 1)) return true;
      cur = n.next;
    }
    return false;
  }

  private astUsesIdent(node: AstNode?, name: String, depth: i32): bool {
    if (node == null || depth > 128) return false;
    let cur: AstNode? = node;
    while (cur != null) {
      let n = cur;
      if ((n.kind == NodeKind.TypeNamed || n.kind == NodeKind.Ident) && n.hasName(name)) return true;
      if (n.typeNode != null && this.astUsesIdent(n.typeNode, name, depth + 1)) return true;
      if (n.extra != null && this.astUsesIdent(n.extra, name, depth + 1)) return true;
      if (n.left != null && this.astUsesIdent(n.left, name, depth + 1)) return true;
      if (n.right != null && this.astUsesIdent(n.right, name, depth + 1)) return true;
      if (n.firstChild != null && this.astUsesIdent(n.firstChild, name, depth + 1)) return true;
      cur = n.next;
    }
    return false;
  }

  private astUsesCall(node: AstNode?, name: String, depth: i32): bool {
    if (node == null || depth > 128) return false;
    let cur: AstNode? = node;
    while (cur != null) {
      let n = cur;
      if (n.kind == NodeKind.Call) {
        let callee = n.left;
        if (callee != null && callee.kind == NodeKind.Ident && callee.hasName(name)) {
          return true;
        }
      }
      if (n.typeNode != null && this.astUsesCall(n.typeNode, name, depth + 1)) return true;
      if (n.extra != null && this.astUsesCall(n.extra, name, depth + 1)) return true;
      if (n.left != null && this.astUsesCall(n.left, name, depth + 1)) return true;
      if (n.right != null && this.astUsesCall(n.right, name, depth + 1)) return true;
      if (n.firstChild != null && this.astUsesCall(n.firstChild, name, depth + 1)) return true;
      cur = n.next;
    }
    return false;
  }

  private progDeclaresTopName(prog: AstNode, name: String): bool {
    let cur = prog.firstChild;
    while (cur != null) {
      if (
        (cur.kind == NodeKind.Struct ||
          cur.kind == NodeKind.Class ||
          cur.kind == NodeKind.Trait ||
          cur.kind == NodeKind.Newtype ||
          cur.kind == NodeKind.Enum ||
          cur.kind == NodeKind.Fn ||
          cur.kind == NodeKind.GlobalLet) &&
        cur.hasName(name)
      ) {
        return true;
      }
      cur = cur.next;
    }
    return false;
  }

  private astRewriteTypeName(node: AstNode?, fromName: String, toName: String, depth: i32): void {
    if (node == null || depth > 128) return;
    let cur: AstNode? = node;
    while (cur != null) {
      let n = cur;
      if (n.kind == NodeKind.TypeNamed && n.hasName(fromName)) {
        n.setNameView(toName);
      }
      if (n.typeNode != null) this.astRewriteTypeName(n.typeNode, fromName, toName, depth + 1);
      if (n.extra != null) this.astRewriteTypeName(n.extra, fromName, toName, depth + 1);
      if (n.left != null) this.astRewriteTypeName(n.left, fromName, toName, depth + 1);
      if (n.right != null) this.astRewriteTypeName(n.right, fromName, toName, depth + 1);
      if (n.firstChild != null) this.astRewriteTypeName(n.firstChild, fromName, toName, depth + 1);
      cur = n.next;
    }
  }

  private tryLoadPreludeSymbol(entryPath: String, mergedProg: AstNode, sym: String, pkgSpec: String): void {
    if (this.progDeclaresTopName(mergedProg, sym)) return;
    if (!this.astUsesIdent(mergedProg.firstChild, sym, 0)) return;
    let resolved = resolvePackageImport(entryPath, pkgSpec);
    if (resolved.isValid() && resolved.len > 0) {
      this.loadModule(canonicalizePath(resolved), mergedProg);
    }
  }

  private tryLoadPreludeCall(entryPath: String, mergedProg: AstNode, sym: String, pkgSpec: String): void {
    if (this.progDeclaresTopName(mergedProg, sym)) return;
    if (!this.astUsesCall(mergedProg.firstChild, sym, 0)) return;
    let resolved = resolvePackageImport(entryPath, pkgSpec);
    if (resolved.isValid() && resolved.len > 0) {
      this.loadModule(canonicalizePath(resolved), mergedProg);
    }
  }

  private scanPreludeFlags(node: AstNode?, flagsBox: i32*, checkStdSyms: bool, depth: i32): void {
    if (node == null || depth > 128) return;
    unsafe {
      let cur: AstNode? = node;
      while (cur != null) {
        let n = cur;
        let k = n.kind;
        if (k == NodeKind.Template) {
          flagsBox[0] = flagsBox[0] | 4096;
        } else if (k == NodeKind.Annotation && n.nameLen == 5 && n.nameView() == "alloc") {
          let arg = n.firstChild;
          if (arg != null && (arg.kind == NodeKind.Ident || arg.kind == NodeKind.Member) && arg.nameLen == 4 && arg.nameView() == "Heap") {
            flagsBox[0] = flagsBox[0] | 8192;
          }
        } else if (checkStdSyms) {
          if (k == NodeKind.TypeNamed || k == NodeKind.Ident) {
            let nl = n.nameLen;
            if (nl >= 5 && nl <= 7) {
              let nm = n.nameView();
              if (nm == "String") flagsBox[0] = flagsBox[0] | 1;
              else if (nm == "Vector") flagsBox[0] = flagsBox[0] | 2;
              else if (nm == "HashMap") flagsBox[0] = flagsBox[0] | 4;
              else if (nm == "HashSet") flagsBox[0] = flagsBox[0] | 8;
              else if (nm == "Display") flagsBox[0] = flagsBox[0] | 16;
              else if (nm == "Error") flagsBox[0] = flagsBox[0] | 32;
            }
          } else if (k == NodeKind.Call) {
            let callee = n.left;
            if (callee != null && callee.kind == NodeKind.Ident) {
              let cl = callee.nameLen;
              if (cl >= 6 && cl <= 14) {
                let cnm = callee.nameView();
                if (cnm == "printLine") flagsBox[0] = flagsBox[0] | 64;
                else if (cnm == "printErrorView") flagsBox[0] = flagsBox[0] | 128;
                else if (cnm == "println") flagsBox[0] = flagsBox[0] | 256;
                else if (cnm == "eprintln") flagsBox[0] = flagsBox[0] | 512;
                else if (cnm == "format") flagsBox[0] = flagsBox[0] | 1024;
                else if (cnm == "assertTrue") flagsBox[0] = flagsBox[0] | 2048;
              }
            }
          }
        }
        if (n.typeNode != null) this.scanPreludeFlags(n.typeNode, flagsBox, checkStdSyms, depth + 1);
        if (n.extra != null) this.scanPreludeFlags(n.extra, flagsBox, checkStdSyms, depth + 1);
        if (n.left != null) this.scanPreludeFlags(n.left, flagsBox, checkStdSyms, depth + 1);
        if (n.right != null) this.scanPreludeFlags(n.right, flagsBox, checkStdSyms, depth + 1);
        if (n.firstChild != null) this.scanPreludeFlags(n.firstChild, flagsBox, checkStdSyms, depth + 1);
        cur = n.next;
      }
    }
  }

  private loadPreludeIfFlag(entryPath: String, mergedProg: AstNode, flags: i32, bit: i32, sym: String, pkgSpec: String): void {
    if ((flags & bit) == 0) return;
    if (this.progDeclaresTopName(mergedProg, sym)) return;
    let resolved = resolvePackageImport(entryPath, pkgSpec);
    if (resolved.isValid() && resolved.len > 0) {
      this.loadModule(canonicalizePath(resolved), mergedProg);
    }
  }

  // Compiler-generated code (`Type.new(...)` constructors, closures) calls the arena `alloc`, so the arena
  // module is always part of the program; user modules no longer have to import it. A missing std package is
  // not an error here (programs that never allocate still compile).
  private loadPrelude(entryPath: String, mergedProg: AstNode): void {
    let spec: String = "@modelscript/std/mem/arena";
    let resolved = resolvePackageImport(entryPath, spec);
    if (resolved.isValid() && resolved.len > 0) {
      this.loadModule(canonicalizePath(resolved), mergedProg);
    }
    let checkStd = !entryPath.contains("/packages/std/");
    unsafe { let flagsBox = alloc(4) as i32*;
    flagsBox[0] = 0;
    this.scanPreludeFlags(mergedProg.firstChild, flagsBox, checkStd, 0);
    let flags: i32 = flagsBox[0];
    // Implicitly load commonly used stdlib types and helpers when referenced and not locally declared.
    if (checkStd) {
      let prevTail = this.mergedTail;
      this.loadPreludeIfFlag(entryPath, mergedProg, flags, 1, "String", "@modelscript/std/text/string");
      this.loadPreludeIfFlag(entryPath, mergedProg, flags, 2, "Vector", "@modelscript/std/coll/vector");
      this.loadPreludeIfFlag(entryPath, mergedProg, flags, 4, "HashMap", "@modelscript/std/coll/hash-map");
      this.loadPreludeIfFlag(entryPath, mergedProg, flags, 8, "HashSet", "@modelscript/std/coll/hash-set");
      this.loadPreludeIfFlag(entryPath, mergedProg, flags, 16, "Display", "@modelscript/std/core/ops");
      this.loadPreludeIfFlag(entryPath, mergedProg, flags, 32, "Error", "@modelscript/std/core/error");
      this.loadPreludeIfFlag(entryPath, mergedProg, flags, 64, "printLine", "@modelscript/std/sys/bootstrap/io");
      this.loadPreludeIfFlag(entryPath, mergedProg, flags, 128, "printErrorView", "@modelscript/std/sys/bootstrap/io");
      this.loadPreludeIfFlag(entryPath, mergedProg, flags, 256, "println", "@modelscript/std/io/print");
      this.loadPreludeIfFlag(entryPath, mergedProg, flags, 512, "eprintln", "@modelscript/std/io/print");
      this.loadPreludeIfFlag(entryPath, mergedProg, flags, 1024, "format", "@modelscript/std/fmt/format");
      this.loadPreludeIfFlag(entryPath, mergedProg, flags, 2048, "assertTrue", "@modelscript/std/test/assert");
      // Scan only newly appended prelude nodes for Template / @alloc(Heap) flags and transitive std helpers.
      let newlyAdded: AstNode? = prevTail.next if prevTail != null else null;
      if (newlyAdded != null) {
        let prevFlags = flags;
        this.scanPreludeFlags(newlyAdded, flagsBox, true, 0);
        flags = flagsBox[0];
        let addedFlags = flags & (~prevFlags);
        if ((addedFlags & 4095) != 0) {
          this.loadPreludeIfFlag(entryPath, mergedProg, addedFlags, 1, "String", "@modelscript/std/text/string");
          this.loadPreludeIfFlag(entryPath, mergedProg, addedFlags, 2, "Vector", "@modelscript/std/coll/vector");
          this.loadPreludeIfFlag(entryPath, mergedProg, addedFlags, 4, "HashMap", "@modelscript/std/coll/hash-map");
          this.loadPreludeIfFlag(entryPath, mergedProg, addedFlags, 8, "HashSet", "@modelscript/std/coll/hash-set");
          this.loadPreludeIfFlag(entryPath, mergedProg, addedFlags, 16, "Display", "@modelscript/std/core/ops");
          this.loadPreludeIfFlag(entryPath, mergedProg, addedFlags, 32, "Error", "@modelscript/std/core/error");
          this.loadPreludeIfFlag(entryPath, mergedProg, addedFlags, 64, "printLine", "@modelscript/std/sys/bootstrap/io");
          this.loadPreludeIfFlag(entryPath, mergedProg, addedFlags, 128, "printErrorView", "@modelscript/std/sys/bootstrap/io");
          this.loadPreludeIfFlag(entryPath, mergedProg, addedFlags, 256, "println", "@modelscript/std/io/print");
          this.loadPreludeIfFlag(entryPath, mergedProg, addedFlags, 512, "eprintln", "@modelscript/std/io/print");
          this.loadPreludeIfFlag(entryPath, mergedProg, addedFlags, 1024, "format", "@modelscript/std/fmt/format");
          this.loadPreludeIfFlag(entryPath, mergedProg, addedFlags, 2048, "assertTrue", "@modelscript/std/test/assert");
        }
      }
    }
    if ((flags & 4096) != 0) {
      let bbSpec: String = "@modelscript/std/text/byte-buffer";
      let bbRes = resolvePackageImport(entryPath, bbSpec);
      if (bbRes.isValid() && bbRes.len > 0) {
        this.loadModule(canonicalizePath(bbRes), mergedProg);
      }
    }
    let fb = getAllocFallback();
    if (fb == ALLOC_FALLBACK_HEAP || fb == ALLOC_FALLBACK_RC || (flags & 8192) != 0) {
      let heapSpec: String = "@modelscript/std/mem/heap";
      let heapRes = resolvePackageImport(entryPath, heapSpec);
      if (heapRes.isValid() && heapRes.len > 0) {
        this.loadModule(canonicalizePath(heapRes), mergedProg);
      }
    }
    if (fb == ALLOC_FALLBACK_RC) {
      let rcSpec: String = "@modelscript/std/mem/rc";
      let rcRes = resolvePackageImport(entryPath, rcSpec);
      if (rcRes.isValid() && rcRes.len > 0) {
        this.loadModule(canonicalizePath(rcRes), mergedProg);
      }
    } }
  }

  public loadEntry(inPath: String): AstNode? {
    let mergedProg = newNode(NodeKind.Program, 1, 1);
    let entryPath = canonicalizePath(inPath);
    this.loadModule(entryPath, mergedProg);
    this.loadPrelude(entryPath, mergedProg);
    return mergedProg;
  }
}

export function canonicalizeLoaderPath(raw: String): String {
  return canonicalizePath(raw);
}

// Parses and lowers a single source file into an unmangled AST without touching
// the module graph, returning `null` on any parse/CST/lowering error so callers
// can safely fall back to full `loadEntryProgram` with rich diagnostics.
export function parseSingleFileAstForDelta(src: String, fid: i32): AstNode? {
  if (!src.isValid()) return null;
  ensureAotTablesLoaded();
  let cstMark = scratchMarkPool(1);
  let root = parseWithAotPool1(src);
  let cstArena = aotGlrLastArena();
  if (root < 0) {
    releaseAotGlrArena(cstArena);
    scratchResetPool(1, cstMark);
    return null;
  }
  if (hasCstErrorNode(cstArena, root, 0)) {
    releaseAotGlrArena(cstArena);
    scratchResetPool(1, cstMark);
    return null;
  }
  setLowerFileId(fid);
  let lowered = lowerGlrCstToAst(cstArena, root, src.data as usize);
  releaseAotGlrArena(cstArena);
  scratchResetPool(1, cstMark);
  if (glrLowerErrorCount() > 0 || lowered == null) return null;
  if (hasTopExecStmts(lowered)) return null;
  return lowered;
}

export function loadEntryProgram(inPath: String): AstNode? {
  resetLoadedModules();
  let loader = new ModuleLoader();
  return loader.loadEntry(inPath);
}
