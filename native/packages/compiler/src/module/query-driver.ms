// SPDX-License-Identifier: AGPL-3.0-or-later
// Salsa-2022 incremental query driver, 3-tier durability classifier,
// early-cutoff per-file exported signature & per-function body hashing,
// QDB2 snapshot persistence (per-module + per-function tables + embedded QDB1),
// reverse-importer dirty classification, and content-addressed MIRB2 module cache for `msc`.
// Zero generics; Stage-0 compatible.
import {
  QUERY_DUR_HIGH,
  QUERY_DUR_LOW,
  QUERY_DUR_MED,
  QUERY_STATUS_HIT,
  QueryDb,
  queryBeginCompute,
  queryCheckMemo,
  queryCompact,
  queryEndCompute,
  queryHashHi,
  queryHashLo,
  queryLoadSnapshot,
  queryMemoValLen,
  queryMemoValPtr,
  queryNew,
  querySaveSnapshot,
  querySetInput,
} from "@modelscript/query/query";
import {
  WS_DOMAIN_MS,
  WorkspaceIndex,
  wsBeginResourceUpdate,
  wsFinishResourceUpdate,
  wsNew,
  wsUpsertSymbol,
} from "@modelscript/query/workspace-index";
import { alloc, scratchAlloc, scratchMark, scratchReset } from "@modelscript/std/mem/arena";
import { bytesSliceEqual, copyBytes } from "@modelscript/std/mem/bytes";
import { readFile, writeFile } from "@modelscript/std/sys/bootstrap/fs";
import { closeDescriptor } from "@modelscript/std/sys/pal";
import {
  FileKind,
  makeDirectory,
  openDirectory,
  pathKind,
  pathStat,
  readDirectoryRaw,
  removeDirectory,
  unlinkPath,
} from "@modelscript/std/sys/pal/wasi-fs";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import {
  AstNode,
  DECL_FLAG_DECLARE,
  DECL_FLAG_EXPORT,
  DECL_FLAG_OVERRIDE,
  DECL_FLAG_PRIVATE,
  DECL_FLAG_PROTECTED,
  DECL_FLAG_STATIC,
  NodeKind,
  newNode,
} from "../ir/ast";
import { MirModule } from "../ir/mir";
import { MirModuleIndex, decodeMirModule, decodeMirModuleIndex, encodeMirModule, encodeMirModuleWithHashes } from "../ir/mir-codec";

export const QUERY_KIND_EXPORTED_SIG: i32 = 1;
export const QUERY_KIND_MIR_KEY: i32 = 2;

export const QDB2_MAGIC: i32 = 0x32424451; // "QDB2" little-endian
export const QDB2_VERSION: i32 = 2;
export const QDB2_HEADER_BYTES: i32 = 24;

export const DIRTY_CLEAN: i32 = 0;
export const DIRTY_BODY_ONLY: i32 = 1;
export const DIRTY_SIG_CHANGED: i32 = 2;
export const DIRTY_NEW_FILE: i32 = 3;
export const DIRTY_REMOVED: i32 = 4;

const COMPILER_DB_VAL_SLAB_BYTES: i32 = 65536;
const COMPILER_DB_WS_STR_CAP: i32 = 65536;
const COMPILER_DB_SNAP_INIT_BYTES: i32 = 262144;
const COMPILER_DB_SNAP_MAX_BYTES: i32 = 16777216;
const CACHE_READ_INIT_BYTES: usize = 65536;
const CACHE_READ_MAX_BYTES: usize = 67108864;

const FNV_OFFSET_64: u64 = 0xcbf29ce484222325 as u64;
const FNV_PRIME_64: u64 = 0x100000001b3 as u64;

const SIG_RELEVANT_FLAGS: i32 =
  DECL_FLAG_EXPORT |
  DECL_FLAG_DECLARE |
  DECL_FLAG_PRIVATE |
  DECL_FLAG_PROTECTED |
  DECL_FLAG_STATIC |
  DECL_FLAG_OVERRIDE;

export class CompilerDb {
  qdb: QueryDb;
  ws: WorkspaceIndex;
  cacheDir: String;
  snapshotLoaded: bool;

  // Per-module metadata table (persisted in QDB2)
  modCount: i32;
  modCap: i32;
  modPathPtrs: usize*;
  modPathLens: i32*;
  modSrcHashes: u64*;
  modSigHashes: u64*;

  // Per-function metadata table (persisted in QDB2)
  fnCount: i32;
  fnCap: i32;
  fnNameHashes: u64*;
  fnFileIds: i32*;
  fnBodyHashes: u64*;
  fnSigHashes: u64*;

  // Import edges: edgeFrom[k] imports edgeTo[k] (file indices in mod* arrays)
  impEdgeCount: i32;
  impEdgeCap: i32;
  impFromIds: i32*;
  impToIds: i32*;

  constructor(qdb: QueryDb, ws: WorkspaceIndex, cacheDir: String) {
    this.qdb = qdb;
    this.ws = ws;
    this.cacheDir = cacheDir;
    this.snapshotLoaded = false;

    this.modCount = 0;
    this.modCap = 0;
    this.modPathPtrs = 0 as usize*;
    this.modPathLens = 0 as i32*;
    this.modSrcHashes = 0 as u64*;
    this.modSigHashes = 0 as u64*;

    this.fnCount = 0;
    this.fnCap = 0;
    this.fnNameHashes = 0 as u64*;
    this.fnFileIds = 0 as i32*;
    this.fnBodyHashes = 0 as u64*;
    this.fnSigHashes = 0 as u64*;

    this.impEdgeCount = 0;
    this.impEdgeCap = 0;
    this.impFromIds = 0 as i32*;
    this.impToIds = 0 as i32*;
  }
}

export function compilerDbNew(cacheDir: String): CompilerDb {
  let qdb = queryNew(COMPILER_DB_VAL_SLAB_BYTES);
  let ws = wsNew(qdb as usize, COMPILER_DB_WS_STR_CAP);
  return new CompilerDb(qdb, ws, cacheDir);
}

export function classifyPathDurability(path: String): i32 {
  if (!path.isValid() || path.len <= 0) return QUERY_DUR_LOW;
  if (
    path.contains("/packages/std/") ||
    path.contains(".modelscript/lock.json") ||
    path.contains("/vendor/") ||
    path.contains("/node_modules/")
  ) {
    return QUERY_DUR_HIGH;
  }
  if (path.contains("/packages/query/") || path.contains("/packages/")) {
    return QUERY_DUR_MED;
  }
  return QUERY_DUR_LOW;
}

export function computeContentHash64(dataPtr: usize, dataLen: i32): u64 {
  if (dataPtr == 0 || dataLen <= 0) return FNV_OFFSET_64;
  let lo = (queryHashLo(dataPtr, dataLen) as u32) as u64;
  let hi = (queryHashHi(dataPtr, dataLen) as u32) as u64;
  return lo | (hi << (32 as u64));
}

export function hashMixU64(h: u64, v: u64): u64 {
  let x = h ^ v;
  return x * FNV_PRIME_64;
}

export function hashMixI32(h: u64, v: i32): u64 {
  return hashMixU64(h, (v as u32) as u64);
}

export function hashMixBytes(h: u64, ptr: usize, len: i32): u64 {
  let x = hashMixI32(h, len);
  if (ptr == 0 || len <= 0) return x;
  return hashMixU64(x, computeContentHash64(ptr, len));
}

export function formatHash64Hex(h: u64): String {
  let out = alloc(17) as u8*;
  let hex = "0123456789abcdef" as u8*;
  for (let i: i32 = 0; i < 16; i += 1) {
    let shift = ((15 - i) * 4) as u64;
    let nib = ((h >> shift) & (0xf as u64)) as i32;
    out[i] = hex[nib];
  }
  out[16] = 0 as u8;
  return String.fromBytes(out, 16);
}

function hashTypeSubtree(hBox: u64*, node: AstNode?, depth: i32): void {
  if (node == null || depth > 64) {
    hBox[0] = hashMixI32(hBox[0], 0);
    return;
  }
  let cur: AstNode? = node;
  while (cur != null) {
    let n = cur;
    let h = hBox[0];
    h = hashMixI32(h, n.kind);
    h = hashMixI32(h, n.op);
    h = hashMixI32(h, n.intVal);
    h = hashMixBytes(h, n.namePtr, n.nameLen);
    h = hashMixBytes(h, n.extPtr, n.extLen);
    hBox[0] = h;
    if (n.typeNode != null) hashTypeSubtree(hBox, n.typeNode, depth + 1);
    if (n.left != null) hashTypeSubtree(hBox, n.left, depth + 1);
    if (n.right != null) hashTypeSubtree(hBox, n.right, depth + 1);
    if (n.extra != null) hashTypeSubtree(hBox, n.extra, depth + 1);
    if (n.firstChild != null) hashTypeSubtree(hBox, n.firstChild, depth + 1);
    cur = n.next;
  }
  hBox[0] = hashMixI32(hBox[0], -1);
}

function hashFnSignature(hBox: u64*, fn: AstNode): void {
  let h = hBox[0];
  h = hashMixI32(h, fn.kind);
  h = hashMixI32(h, fn.op & SIG_RELEVANT_FLAGS);
  h = hashMixBytes(h, fn.namePtr, fn.nameLen);
  hBox[0] = h;
  // Generic type parameters
  hashTypeSubtree(hBox, fn.left, 0);
  // Parameter list (names, flags, types — intentionally excludes default value bodies if any)
  let p = fn.firstChild;
  while (p != null) {
    let hp = hBox[0];
    hp = hashMixI32(hp, p.kind);
    hp = hashMixI32(hp, p.op);
    hp = hashMixBytes(hp, p.namePtr, p.nameLen);
    hBox[0] = hp;
    hashTypeSubtree(hBox, p.typeNode, 0);
    p = p.next;
  }
  hBox[0] = hashMixI32(hBox[0], -2);
  // Return type & throws clause (intentionally excludes `fn.right` function body for early cutoff!)
  hashTypeSubtree(hBox, fn.extra, 0);
  hashTypeSubtree(hBox, fn.throwsType, 0);
}

function hashAggregateMembers(hBox: u64*, agg: AstNode): void {
  let h = hBox[0];
  h = hashMixI32(h, agg.kind);
  h = hashMixI32(h, agg.op & SIG_RELEVANT_FLAGS);
  h = hashMixBytes(h, agg.namePtr, agg.nameLen);
  h = hashMixBytes(h, agg.extPtr, agg.extLen);
  hBox[0] = h;
  // Type params & base/implements clauses
  hashTypeSubtree(hBox, agg.left, 0);
  hashTypeSubtree(hBox, agg.extra, 0);
  let m = agg.firstChild;
  while (m != null) {
    let mk = m.kind;
    if (mk == NodeKind.Fn || mk == NodeKind.MacroFn) {
      if ((m.op & DECL_FLAG_PRIVATE) == 0) {
        hashFnSignature(hBox, m);
      }
    } else if (
      mk == NodeKind.Field ||
      mk == NodeKind.Prop ||
      mk == NodeKind.MmioReg ||
      mk == NodeKind.MmioField
    ) {
      let hm = hBox[0];
      hm = hashMixI32(hm, mk);
      hm = hashMixI32(hm, m.op & SIG_RELEVANT_FLAGS);
      hm = hashMixI32(hm, m.intVal);
      hm = hashMixBytes(hm, m.namePtr, m.nameLen);
      hm = hashMixBytes(hm, m.extPtr, m.extLen);
      hBox[0] = hm;
      hashTypeSubtree(hBox, m.typeNode, 0);
    }
    m = m.next;
  }
  hBox[0] = hashMixI32(hBox[0], -3);
}

// Structural AST hash of a normalized node subtree, intentionally excluding
// source locations (`line`, `col`, `endSpan`, `fileId`) so comments, whitespace,
// and line-number shifts do not affect the hash.
function hashAstSubtreeStructural(hBox: u64*, node: AstNode?, includeSiblings: bool, depth: i32): void {
  if (node == null || depth > 256) {
    hBox[0] = hashMixI32(hBox[0], -99);
    return;
  }
  let cur: AstNode? = node;
  while (cur != null) {
    let n = cur;
    let h = hBox[0];
    h = hashMixI32(h, n.kind);
    h = hashMixI32(h, n.op);
    h = hashMixI32(h, n.intVal);
    h = hashMixU64(h, n.intVal64 as u64);
    h = hashMixBytes(h, n.namePtr, n.nameLen);
    h = hashMixBytes(h, n.extPtr, n.extLen);
    hBox[0] = h;
    if (n.typeNode != null) {
      hBox[0] = hashMixI32(hBox[0], -10);
      hashAstSubtreeStructural(hBox, n.typeNode, true, depth + 1);
    }
    if (n.left != null) {
      hBox[0] = hashMixI32(hBox[0], -11);
      hashAstSubtreeStructural(hBox, n.left, true, depth + 1);
    }
    if (n.right != null) {
      hBox[0] = hashMixI32(hBox[0], -12);
      hashAstSubtreeStructural(hBox, n.right, true, depth + 1);
    }
    if (n.extra != null) {
      hBox[0] = hashMixI32(hBox[0], -13);
      hashAstSubtreeStructural(hBox, n.extra, true, depth + 1);
    }
    if (n.throwsType != null) {
      hBox[0] = hashMixI32(hBox[0], -14);
      hashAstSubtreeStructural(hBox, n.throwsType, true, depth + 1);
    }
    if (n.firstChild != null) {
      hBox[0] = hashMixI32(hBox[0], -15);
      hashAstSubtreeStructural(hBox, n.firstChild, true, depth + 1);
    }
    hBox[0] = hashMixI32(hBox[0], -16);
    if (!includeSiblings) break;
    cur = n.next;
  }
  if (includeSiblings) {
    hBox[0] = hashMixI32(hBox[0], -17);
  }
}

// Computes a deterministic 64-bit structural hash of a function's normalized signature
// and body AST, independent of comments, whitespace, line/column numbers, and sibling position.
export function computeFnBodyHash(fnNode: AstNode?): u64 {
  let hBox = alloc(8) as u64*;
  hBox[0] = FNV_OFFSET_64;
  if (fnNode == null) return hBox[0];
  hashAstSubtreeStructural(hBox, fnNode, false, 0);
  return hBox[0];
}

// Computes a deterministic 64-bit exported API signature hash for a single file
// (`fileId >= 0`), or for all files in `prog` when `fileId < 0`.
// Excludes function bodies so body-only edits trigger early cutoff.
export function computeFileExportedSignatureHash(prog: AstNode?, fileId: i32): u64 {
  let hBox = alloc(8) as u64*;
  hBox[0] = FNV_OFFSET_64;
  if (prog == null) return hBox[0];
  let cur = prog.firstChild;
  while (cur != null) {
    let d = cur;
    let fileMatch = (fileId < 0) || (d.fileId == fileId);
    let isExported = (d.op & (DECL_FLAG_EXPORT | DECL_FLAG_DECLARE)) != 0;
    if (fileMatch && isExported) {
      let k = d.kind;
      if (k == NodeKind.Fn || k == NodeKind.MacroFn) {
        hashFnSignature(hBox, d);
      } else if (
        k == NodeKind.Struct ||
        k == NodeKind.Class ||
        k == NodeKind.Enum ||
        k == NodeKind.Trait ||
        k == NodeKind.Newtype ||
        k == NodeKind.Mmio ||
        k == NodeKind.Entity ||
        k == NodeKind.Metaclass
      ) {
        hashAggregateMembers(hBox, d);
      } else if (k == NodeKind.GlobalLet) {
        let hg = hBox[0];
        hg = hashMixI32(hg, k);
        hg = hashMixI32(hg, d.op & SIG_RELEVANT_FLAGS);
        hg = hashMixBytes(hg, d.namePtr, d.nameLen);
        hBox[0] = hg;
        hashTypeSubtree(hBox, d.typeNode, 0);
      }
    }
    cur = d.next;
  }
  return hBox[0];
}

// Hashes all top-level exported structs, classes, enums, interfaces/traits, newtypes,
// global types, and function/method signatures while excluding function bodies.
// Two programs with identical exported API surface produce the same 64-bit hash,
// enabling Salsa early-cutoff backdating on body-only edits.
export function computeExportedSignatureHash(prog: AstNode?): u64 {
  return computeFileExportedSignatureHash(prog, -1);
}

// Computes the signature-only hash of a single function declaration node (excluding body).
export function computeSingleFnSignatureHash(fnNode: AstNode?): u64 {
  let hBox = alloc(8) as u64*;
  hBox[0] = FNV_OFFSET_64;
  if (fnNode == null) return hBox[0];
  hashFnSignature(hBox, fnNode);
  return hBox[0];
}

function ensureModCap(db: CompilerDb, need: i32): void {
  if (need <= db.modCap) return;
  let nc = (db.modCap * 2) if db.modCap > 0 else 64;
  while (nc < need) nc = nc * 2;
  let np = alloc((nc as usize) * sizeof(usize)) as usize*;
  let nl = alloc((nc as usize) * 4) as i32*;
  let ns = alloc((nc as usize) * 8) as u64*;
  let ng = alloc((nc as usize) * 8) as u64*;
  for (let i: i32 = 0; i < db.modCount; i += 1) {
    np[i] = db.modPathPtrs[i];
    nl[i] = db.modPathLens[i];
    ns[i] = db.modSrcHashes[i];
    ng[i] = db.modSigHashes[i];
  }
  db.modPathPtrs = np;
  db.modPathLens = nl;
  db.modSrcHashes = ns;
  db.modSigHashes = ng;
  db.modCap = nc;
}

function ensureFnCap(db: CompilerDb, need: i32): void {
  if (need <= db.fnCap) return;
  let nc = (db.fnCap * 2) if db.fnCap > 0 else 128;
  while (nc < need) nc = nc * 2;
  let nn = alloc((nc as usize) * 8) as u64*;
  let nf = alloc((nc as usize) * 4) as i32*;
  let nb = alloc((nc as usize) * 8) as u64*;
  let ns = alloc((nc as usize) * 8) as u64*;
  for (let i: i32 = 0; i < db.fnCount; i += 1) {
    nn[i] = db.fnNameHashes[i];
    nf[i] = db.fnFileIds[i];
    nb[i] = db.fnBodyHashes[i];
    ns[i] = db.fnSigHashes[i];
  }
  db.fnNameHashes = nn;
  db.fnFileIds = nf;
  db.fnBodyHashes = nb;
  db.fnSigHashes = ns;
  db.fnCap = nc;
}

function ensureImpEdgeCap(db: CompilerDb, need: i32): void {
  if (need <= db.impEdgeCap) return;
  let nc = (db.impEdgeCap * 2) if db.impEdgeCap > 0 else 128;
  while (nc < need) nc = nc * 2;
  let nfrom = alloc((nc as usize) * 4) as i32*;
  let nto = alloc((nc as usize) * 4) as i32*;
  for (let i: i32 = 0; i < db.impEdgeCount; i += 1) {
    nfrom[i] = db.impFromIds[i];
    nto[i] = db.impToIds[i];
  }
  db.impFromIds = nfrom;
  db.impToIds = nto;
  db.impEdgeCap = nc;
}

export function compilerDbFindModuleIndex(db: CompilerDb, pathPtr: usize, pathLen: i32): i32 {
  if ((db as usize) == 0 || pathPtr == 0 || pathLen <= 0) return -1;
  for (let i: i32 = 0; i < db.modCount; i += 1) {
    if (db.modPathLens[i] == pathLen && bytesSliceEqual(db.modPathPtrs[i], pathLen, pathPtr, pathLen)) {
      return i;
    }
  }
  return -1;
}

export function compilerDbRecordModule(
  db: CompilerDb,
  path: String,
  srcHash: u64,
  sigHash: u64
): i32 {
  if ((db as usize) == 0 || !path.isValid() || path.len <= 0) return -1;
  let existing = compilerDbFindModuleIndex(db, path.data as usize, path.len as i32);
  let idx = existing;
  if (idx < 0) {
    idx = db.modCount;
    ensureModCap(db, idx + 1);
    let pCopy = alloc((path.len + 1) as usize) as u8*;
    copyBytes(pCopy as usize, path.data as usize, path.len as usize);
    pCopy[path.len] = 0 as u8;
    db.modPathPtrs[idx] = pCopy as usize;
    db.modPathLens[idx] = path.len as i32;
    db.modCount = idx + 1;
  }
  db.modSrcHashes[idx] = srcHash;
  db.modSigHashes[idx] = sigHash;
  // Sync module entry into WorkspaceIndex when within resource bounds.
  if (idx < 256) {
    let dur = classifyPathDurability(path);
    let fp = (sigHash ^ (sigHash >> (32 as u64))) as i32;
    wsBeginResourceUpdate(db.ws, idx);
    wsUpsertSymbol(
      db.ws,
      idx + 1,
      0,
      WS_DOMAIN_MS,
      idx,
      NodeKind.Program,
      0,
      0,
      db.modPathPtrs[idx],
      db.modPathLens[idx],
      db.modPathPtrs[idx],
      db.modPathLens[idx],
      fp,
      dur
    );
    wsFinishResourceUpdate(db.ws, idx);
  }
  return idx;
}

export function compilerDbRecordFn(
  db: CompilerDb,
  nameHash: u64,
  fileId: i32,
  bodyHash: u64,
  sigHash: u64
): i32 {
  if ((db as usize) == 0) return -1;
  for (let i: i32 = 0; i < db.fnCount; i += 1) {
    if (db.fnFileIds[i] == fileId && db.fnNameHashes[i] == nameHash) {
      db.fnBodyHashes[i] = bodyHash;
      db.fnSigHashes[i] = sigHash;
      return i;
    }
  }
  let idx = db.fnCount;
  ensureFnCap(db, idx + 1);
  db.fnNameHashes[idx] = nameHash;
  db.fnFileIds[idx] = fileId;
  db.fnBodyHashes[idx] = bodyHash;
  db.fnSigHashes[idx] = sigHash;
  db.fnCount = idx + 1;
  return idx;
}

export function compilerDbLookupFn(
  db: CompilerDb,
  nameHash: u64,
  fileId: i32,
  outBodyHash: u64*,
  outSigHash: u64*
): bool {
  if ((db as usize) == 0) return false;
  for (let i: i32 = 0; i < db.fnCount; i += 1) {
    if (db.fnFileIds[i] == fileId && db.fnNameHashes[i] == nameHash) {
      if ((outBodyHash as usize) != 0) outBodyHash[0] = db.fnBodyHashes[i];
      if ((outSigHash as usize) != 0) outSigHash[0] = db.fnSigHashes[i];
      return true;
    }
  }
  return false;
}

export function compilerDbRecordImport(
  db: CompilerDb,
  importerFileId: i32,
  importedFileId: i32
): void {
  if ((db as usize) == 0 || importerFileId < 0 || importedFileId < 0 || importerFileId == importedFileId) return;
  for (let i: i32 = 0; i < db.impEdgeCount; i += 1) {
    if (db.impFromIds[i] == importerFileId && db.impToIds[i] == importedFileId) return;
  }
  let idx = db.impEdgeCount;
  ensureImpEdgeCap(db, idx + 1);
  db.impFromIds[idx] = importerFileId;
  db.impToIds[idx] = importedFileId;
  db.impEdgeCount = idx + 1;
}

// Classifies each module in `curDb` relative to `prevDb` into:
// - DIRTY_CLEAN (0): srcHash unchanged (unless transitively invalidated by a signature change)
// - DIRTY_BODY_ONLY (1): srcHash changed, exported sigHash unchanged (early cutoff; no dependents invalidated)
// - DIRTY_SIG_CHANGED (2): srcHash changed AND exported sigHash changed (propagates to reverse importers)
// - DIRTY_NEW_FILE (3): not present in prevDb
// Returns total number of invalidated modules (`outInvalidated[i] != 0`).
export function compilerDbClassifyDirtyModules(
  curDb: CompilerDb,
  prevDb: CompilerDb,
  outStatus: i32*,
  outInvalidated: u8*,
  maxCount: i32
): i32 {
  if ((curDb as usize) == 0 || maxCount <= 0) return 0;
  let n = curDb.modCount if curDb.modCount < maxCount else maxCount;
  let queue = alloc((n as usize) * 4) as i32*;
  let qHead: i32 = 0;
  let qTail: i32 = 0;
  let hasPrev = (prevDb as usize) != 0;

  for (let i: i32 = 0; i < n; i += 1) {
    outInvalidated[i] = 0u8;
    if (!hasPrev) {
      outStatus[i] = DIRTY_NEW_FILE;
      outInvalidated[i] = 1u8;
      continue;
    }
    let pi = compilerDbFindModuleIndex(prevDb, curDb.modPathPtrs[i], curDb.modPathLens[i]);
    if (pi < 0) {
      outStatus[i] = DIRTY_NEW_FILE;
      outInvalidated[i] = 1u8;
      continue;
    }
    if (curDb.modSrcHashes[i] == prevDb.modSrcHashes[pi]) {
      outStatus[i] = DIRTY_CLEAN;
    } else if (curDb.modSigHashes[i] == prevDb.modSigHashes[pi]) {
      // Early cutoff: exported signature unchanged, do NOT enqueue reverse importers!
      outStatus[i] = DIRTY_BODY_ONLY;
      outInvalidated[i] = 1u8;
    } else {
      outStatus[i] = DIRTY_SIG_CHANGED;
      outInvalidated[i] = 1u8;
      queue[qTail] = i;
      qTail += 1;
    }
  }

  // BFS over reverse importers (importer imports imported -> edge impFromIds -> impToIds).
  while (qHead < qTail) {
    let changedId = queue[qHead];
    qHead += 1;
    for (let e: i32 = 0; e < curDb.impEdgeCount; e += 1) {
      if (curDb.impToIds[e] == changedId) {
        let importerId = curDb.impFromIds[e];
        if (importerId >= 0 && importerId < n && outInvalidated[importerId] == 0u8) {
          outInvalidated[importerId] = 1u8;
          queue[qTail] = importerId;
          qTail += 1;
        }
      }
    }
  }

  let dirtyCount: i32 = 0;
  for (let i: i32 = 0; i < n; i += 1) {
    if (outInvalidated[i] != 0u8) dirtyCount += 1;
  }
  return dirtyCount;
}

export function compilerDbRecordInput(
  db: CompilerDb,
  keyId: i32,
  path: String,
  srcPtr: usize,
  srcLen: i32
): i32 {
  if ((db as usize) == 0) return 0;
  let dur = classifyPathDurability(path);
  return querySetInput(db.qdb, keyId, srcPtr, srcLen, dur);
}

// Records the exported signature hash in QueryDb so body-only edits trigger backdating.
export function compilerDbRecordSignature(db: CompilerDb, keyId: i32, sigHash: u64): i32 {
  if ((db as usize) == 0) return -1;
  let buf = alloc(8) as u64*;
  buf[0] = sigHash;
  let memoIdx = queryBeginCompute(db.qdb, QUERY_KIND_EXPORTED_SIG, keyId);
  if (memoIdx < 0) return -1;
  return queryEndCompute(db.qdb, memoIdx, buf as usize, 8);
}

export function compilerDbLookupSignature(db: CompilerDb, keyId: i32, outHash: u64*): bool {
  if ((db as usize) == 0) return false;
  let memoIdx = queryCheckMemo(db.qdb, QUERY_KIND_EXPORTED_SIG, keyId);
  if (memoIdx < 0) return false;
  let vLen = queryMemoValLen(db.qdb, memoIdx);
  if (vLen != 8) return false;
  let vPtr = queryMemoValPtr(db.qdb, memoIdx);
  if (vPtr == 0) return false;
  outHash[0] = (vPtr as u64*)[0];
  return true;
}

export function joinCachePath(base: String, rel: String): String {
  let needSlash: isize = 1 if (base.len > 0 && (base.data[base.len - 1] as i32) != '/') else 0;
  let total = base.len + needSlash + rel.len;
  let out = alloc((total + 1) as usize) as u8*;
  for (let i: isize = 0; i < base.len; i += 1) {
    out[i] = base.data[i];
  }
  if (needSlash != 0) out[base.len] = '/' as u8;
  for (let i: isize = 0; i < rel.len; i += 1) {
    out[base.len + needSlash + i] = rel.data[i];
  }
  out[total] = 0 as u8;
  return String.fromBytes(out, total);
}

export function ensureDirRecursive(dir: String): bool {
  if (!dir.isValid() || dir.len <= 0) return false;
  let kind = pathKind(dir.data as usize, dir.len as usize);
  if (kind == FileKind.Directory) return true;
  if (kind >= 0) return false;
  let i: isize = 1;
  while (i < dir.len) {
    if ((dir.data[i] as i32) == '/') {
      let prefix = dir.slice(0, i);
      let pk = pathKind(prefix.data as usize, prefix.len as usize);
      if (pk < 0) {
        let rc = makeDirectory(prefix.data as usize, prefix.len as usize);
        if (rc < 0 && pathKind(prefix.data as usize, prefix.len as usize) != FileKind.Directory) {
          return false;
        }
      } else if (pk != FileKind.Directory) {
        return false;
      }
    }
    i += 1;
  }
  let rcFinal = makeDirectory(dir.data as usize, dir.len as usize);
  if (rcFinal < 0 && pathKind(dir.data as usize, dir.len as usize) != FileKind.Directory) {
    return false;
  }
  return true;
}

function readLeU32(base: usize): u32 {
  let p = base as u8*;
  return (p[0] as u32)
    | ((p[1] as u32) << (8 as u32))
    | ((p[2] as u32) << (16 as u32))
    | ((p[3] as u32) << (24 as u32));
}

function readLeI64(base: usize): i64 {
  let lo = readLeU32(base) as u64;
  let hi = readLeU32(base + 4) as u64;
  return (lo | (hi << (32 as u64))) as i64;
}

export function removeDirRecursive(dir: String): i32 {
  if (!dir.isValid() || dir.len <= 0) return -1;
  let kind = pathKind(dir.data as usize, dir.len as usize);
  if (kind < 0) return 0;
  if (kind != FileKind.Directory) {
    return 1 if unlinkPath(dir.data as usize, dir.len as usize) == 0 else -1;
  }
  let fd = openDirectory(dir.data as usize, dir.len as usize);
  if (fd < 0) return -1;
  let removed: i32 = 0;
  let bufCap: usize = 8192;
  let buf = alloc(bufCap);
  let cookie: i64 = 0 as i64;
  while (true) {
    let used = readDirectoryRaw(fd, buf, bufCap, cookie);
    if (used <= 0) break;
    let pos: usize = 0;
    let end = used as usize;
    let progressed = false;
    while (pos + (24 as usize) <= end) {
      let nextCookie = readLeI64(buf + pos);
      let nameLen = readLeU32(buf + pos + (16 as usize)) as usize;
      let dKind = ((buf + pos + (20 as usize)) as u8*)[0] as i32;
      if (nameLen > bufCap - (24 as usize) || pos + (24 as usize) + nameLen > end) break;
      let namePtr = (buf + pos + (24 as usize)) as u8*;
      let isDot = nameLen == (1 as usize) && (namePtr[0] as i32) == '.';
      let isDotDot = nameLen == (2 as usize) && (namePtr[0] as i32) == '.' && (namePtr[1] as i32) == '.';
      if (!isDot && !isDotDot) {
        let childName = String.fromBytes(namePtr, nameLen as isize);
        let childPath = joinCachePath(dir, childName);
        if (dKind == FileKind.Directory) {
          let sub = removeDirRecursive(childPath);
          if (sub > 0) removed += sub;
        } else {
          if (unlinkPath(childPath.data as usize, childPath.len as usize) == 0) {
            removed += 1;
          }
        }
      }
      cookie = nextCookie;
      pos = pos + (24 as usize) + nameLen;
      progressed = true;
    }
    if (!progressed) break;
  }
  closeDescriptor(fd);
  if (removeDirectory(dir.data as usize, dir.len as usize) == 0) {
    removed += 1;
  }
  return removed;
}

export function cleanCacheDir(cacheDir: String): i32 {
  return removeDirRecursive(cacheDir);
}

@alloc(ManualScratch)
function readWholeFileBytes(path: String, outLen: i32*): usize {
  outLen[0] = 0;
  if (!path.isValid() || path.len <= 0) return 0;
  let savedSc = scratchMark();
  let statBuf = scratchAlloc(40);
  let sr = pathStat(path.data as usize, path.len as usize, true, statBuf);
  if (sr != 0) {
    scratchReset(savedSc);
    return 0;
  }
  let statArr = statBuf as i64*;
  let fKind = statArr[0] as i32;
  let fSize = statArr[1];
  scratchReset(savedSc);
  if (fKind != FileKind.Regular) return 0;
  if (fSize == (0 as i64)) return 0;
  if (fSize > (0 as i64) && fSize <= (CACHE_READ_MAX_BYTES as i64)) {
    let want = fSize as usize;
    let buf = alloc(want + (1 as usize));
    let n = readFile(path.data as usize, path.len as usize, buf, want + (1 as usize));
    if (n >= 0) {
      outLen[0] = n;
      return buf;
    }
    if (n != -2) return 0;
  }
  let cap: usize = CACHE_READ_INIT_BYTES;
  while (cap <= CACHE_READ_MAX_BYTES) {
    let buf = alloc(cap);
    let n = readFile(path.data as usize, path.len as usize, buf, cap);
    if (n == -2) {
      cap = cap * (2 as usize);
      continue;
    }
    if (n < 0) return 0;
    outLen[0] = n;
    return buf;
  }
  return 0;
}

function writeLeU32(base: usize, v: u32): void {
  let p = base as u8*;
  p[0] = (v & (0xff as u32)) as u8;
  p[1] = ((v >> (8 as u32)) & (0xff as u32)) as u8;
  p[2] = ((v >> (16 as u32)) & (0xff as u32)) as u8;
  p[3] = ((v >> (24 as u32)) & (0xff as u32)) as u8;
}

function writeLeU64(base: usize, v: u64): void {
  writeLeU32(base, (v & (0xffffffff as u64)) as u32);
  writeLeU32(base + (4 as usize), ((v >> (32 as u64)) & (0xffffffff as u64)) as u32);
}

function readLeU64(base: usize): u64 {
  let lo = readLeU32(base) as u64;
  let hi = readLeU32(base + (4 as usize)) as u64;
  return lo | (hi << (32 as u64));
}

function fnv1a32Bytes(data: usize, len: i32): u32 {
  let raw = data as u8*;
  let h: u32 = 0x811c9dc5 as u32;
  for (let i: i32 = 0; i < len; i += 1) {
    h = h ^ (raw[i] as u32);
    h = h * (0x01000193 as u32);
  }
  return h;
}

// Serializes CompilerDb (per-module + per-function tables + embedded QDB1 snapshot) in QDB2 format.
// Returns total byte length written, or -1 if `maxCap` is insufficient.
export function compilerDbSaveQdb2(db: CompilerDb, outPtr: usize, maxCap: i32): i32 {
  if ((db as usize) == 0 || outPtr == 0 || maxCap < QDB2_HEADER_BYTES + 4) return -1;
  let pos: i32 = QDB2_HEADER_BYTES;

  // Module entries: { srcHash: u64, sigHash: u64, pathLen: u32, pathBytes[pathLen] }
  for (let i: i32 = 0; i < db.modCount; i += 1) {
    let pLen = db.modPathLens[i];
    if (pLen < 0 || pLen > maxCap - pos - 24) return -1;
    writeLeU64(outPtr + (pos as usize), db.modSrcHashes[i]);
    pos += 8;
    writeLeU64(outPtr + (pos as usize), db.modSigHashes[i]);
    pos += 8;
    writeLeU32(outPtr + (pos as usize), pLen as u32);
    pos += 4;
    if (pLen > 0) {
      copyBytes(outPtr + (pos as usize), db.modPathPtrs[i], pLen as usize);
      pos += pLen;
    }
  }

  // Function entries: { nameHash: u64, fileId: i32, reserved: i32, bodyHash: u64, sigHash: u64 }
  for (let i: i32 = 0; i < db.fnCount; i += 1) {
    if (32 > maxCap - pos - 4) return -1;
    writeLeU64(outPtr + (pos as usize), db.fnNameHashes[i]);
    pos += 8;
    writeLeU32(outPtr + (pos as usize), db.fnFileIds[i] as u32);
    pos += 4;
    writeLeU32(outPtr + (pos as usize), 0 as u32);
    pos += 4;
    writeLeU64(outPtr + (pos as usize), db.fnBodyHashes[i]);
    pos += 8;
    writeLeU64(outPtr + (pos as usize), db.fnSigHashes[i]);
    pos += 8;
  }

  // Embedded QDB1 snapshot bytes
  let qAvail = maxCap - pos - 4;
  if (qAvail < 40) return -1;
  let qLen = querySaveSnapshot(db.qdb, outPtr + (pos as usize), qAvail);
  if (qLen < 0) return -1;
  pos += qLen;

  // Write QDB2 header
  writeLeU32(outPtr, QDB2_MAGIC as u32);
  writeLeU32(outPtr + (4 as usize), QDB2_VERSION as u32);
  writeLeU32(outPtr + (8 as usize), 0 as u32);
  writeLeU32(outPtr + (12 as usize), db.modCount as u32);
  writeLeU32(outPtr + (16 as usize), db.fnCount as u32);
  writeLeU32(outPtr + (20 as usize), qLen as u32);

  // Trailer checksum (FNV-1a 32-bit over header + tables + QDB1 payload)
  let sum = fnv1a32Bytes(outPtr, pos);
  writeLeU32(outPtr + (pos as usize), sum);
  return pos + 4;
}

// Loads a QDB2 snapshot into `db`, validating magic, version, bounds, and checksum.
// Returns 0 on success, or negative error code on failure.
export function compilerDbLoadQdb2(db: CompilerDb, inPtr: usize, inLen: i32): i32 {
  if ((db as usize) == 0 || inPtr == 0 || inLen < QDB2_HEADER_BYTES + 4) return -1;
  let magic = readLeU32(inPtr) as i32;
  let version = readLeU32(inPtr + (4 as usize)) as i32;
  let _flags = readLeU32(inPtr + (8 as usize));
  let modCount = readLeU32(inPtr + (12 as usize)) as i32;
  let fnCount = readLeU32(inPtr + (16 as usize)) as i32;
  let qLen = readLeU32(inPtr + (20 as usize)) as i32;
  if (magic != QDB2_MAGIC || version != QDB2_VERSION) return -2;
  if (modCount < 0 || fnCount < 0 || qLen < 0) return -3;

  let bodyEnd = inLen - 4;
  let expectedSum = readLeU32(inPtr + (bodyEnd as usize));
  let actualSum = fnv1a32Bytes(inPtr, bodyEnd);
  if (actualSum != expectedSum) return -4;

  let pos: i32 = QDB2_HEADER_BYTES;
  // Pre-validate module table
  let scanPos: i32 = pos;
  for (let i: i32 = 0; i < modCount; i += 1) {
    if (bodyEnd - scanPos < 20) return -5;
    let pLen = readLeU32(inPtr + ((scanPos + 16) as usize)) as i32;
    if (pLen < 0 || pLen > bodyEnd - scanPos - 20) return -5;
    scanPos = scanPos + 20 + pLen;
  }
  if (fnCount > (bodyEnd - scanPos) / 32) return -6;
  let qStart = scanPos + fnCount * 32;
  if (qLen != bodyEnd - qStart) return -7;

  // Hydrate embedded QDB1 snapshot first
  if (queryLoadSnapshot(db.qdb, inPtr + (qStart as usize), qLen) < 0) return -8;

  // Hydrate module table
  db.modCount = 0;
  if (modCount > 0) ensureModCap(db, modCount);
  for (let i: i32 = 0; i < modCount; i += 1) {
    let srcHash = readLeU64(inPtr + (pos as usize));
    let sigHash = readLeU64(inPtr + ((pos + 8) as usize));
    let pLen = readLeU32(inPtr + ((pos + 16) as usize)) as i32;
    pos += 20;
    let pCopy = alloc((pLen + 1) as usize) as u8*;
    if (pLen > 0) {
      copyBytes(pCopy as usize, inPtr + (pos as usize), pLen as usize);
      pos += pLen;
    }
    pCopy[pLen] = 0 as u8;
    db.modPathPtrs[i] = pCopy as usize;
    db.modPathLens[i] = pLen;
    db.modSrcHashes[i] = srcHash;
    db.modSigHashes[i] = sigHash;
  }
  db.modCount = modCount;

  // Hydrate function table
  db.fnCount = 0;
  if (fnCount > 0) ensureFnCap(db, fnCount);
  for (let i: i32 = 0; i < fnCount; i += 1) {
    db.fnNameHashes[i] = readLeU64(inPtr + (pos as usize));
    db.fnFileIds[i] = readLeU32(inPtr + ((pos + 8) as usize)) as i32;
    db.fnBodyHashes[i] = readLeU64(inPtr + ((pos + 16) as usize));
    db.fnSigHashes[i] = readLeU64(inPtr + ((pos + 24) as usize));
    pos += 32;
  }
  db.fnCount = fnCount;
  db.snapshotLoaded = true;
  return 0;
}

export function compilerDbLoadSnapshot(db: CompilerDb, cacheDir: String): bool {
  if ((db as usize) == 0 || !cacheDir.isValid() || cacheDir.len <= 0) return false;
  let snapPath = joinCachePath(cacheDir, "compiler.qdb2");
  let lenBox = alloc(4) as i32*;
  let ptr = readWholeFileBytes(snapPath, lenBox);
  if (ptr == 0 || lenBox[0] < QDB2_HEADER_BYTES + 4) return false;
  return compilerDbLoadQdb2(db, ptr, lenBox[0]) == 0;
}

export function compilerDbSaveSnapshot(db: CompilerDb, cacheDir: String): bool {
  if ((db as usize) == 0 || !cacheDir.isValid() || cacheDir.len <= 0) return false;
  if (!ensureDirRecursive(cacheDir)) return false;
  queryCompact(db.qdb);
  let cap: i32 = COMPILER_DB_SNAP_INIT_BYTES;
  while (cap <= COMPILER_DB_SNAP_MAX_BYTES) {
    let buf = alloc(cap as usize);
    let n = compilerDbSaveQdb2(db, buf, cap);
    if (n >= 0) {
      let snapPath = joinCachePath(cacheDir, "compiler.qdb2");
      return writeFile(snapPath.data as usize, snapPath.len as usize, buf, n as usize) == 0;
    }
    cap = cap * 2;
  }
  return false;
}

export function tryLoadCachedMir(cacheDir: String, keyHex: String): MirModule? {
  if (!cacheDir.isValid() || cacheDir.len <= 0 || keyHex.len <= 0) return null;
  let mirDir = joinCachePath(cacheDir, "mir");
  let nameBuf = new ByteBuffer(keyHex.len + 8);
  nameBuf.writeView(keyHex);
  nameBuf.writeString(".mirb" as u8*);
  let mirPath = joinCachePath(mirDir, nameBuf.toView());
  let lenBox = alloc(4) as i32*;
  let ptr = readWholeFileBytes(mirPath, lenBox);
  if (ptr == 0 || lenBox[0] <= 0) return null;
  return decodeMirModule(ptr, lenBox[0], null);
}

export function tryLoadCachedMirIndex(cacheDir: String, keyHex: String): MirModuleIndex? {
  if (!cacheDir.isValid() || cacheDir.len <= 0 || keyHex.len <= 0) return null;
  let mirDir = joinCachePath(cacheDir, "mir");
  let nameBuf = new ByteBuffer(keyHex.len + 8);
  nameBuf.writeView(keyHex);
  nameBuf.writeString(".mirb" as u8*);
  let mirPath = joinCachePath(mirDir, nameBuf.toView());
  let lenBox = alloc(4) as i32*;
  let ptr = readWholeFileBytes(mirPath, lenBox);
  if (ptr == 0 || lenBox[0] <= 0) return null;
  return decodeMirModuleIndex(ptr, lenBox[0], null);
}

export function saveCachedMir(cacheDir: String, keyHex: String, mod: MirModule): bool {
  if (!cacheDir.isValid() || cacheDir.len <= 0 || keyHex.len <= 0) return false;
  let mirDir = joinCachePath(cacheDir, "mir");
  if (!ensureDirRecursive(mirDir)) return false;
  let encoded = encodeMirModule(mod);
  if ((encoded as usize) == 0 || encoded.len <= 0) return false;
  let nameBuf = new ByteBuffer(keyHex.len + 8);
  nameBuf.writeView(keyHex);
  nameBuf.writeString(".mirb" as u8*);
  let mirPath = joinCachePath(mirDir, nameBuf.toView());
  return writeFile(mirPath.data as usize, mirPath.len as usize, encoded.data as usize, encoded.len as usize) == 0;
}

export function saveCachedMirWithHashes(
  cacheDir: String,
  keyHex: String,
  mod: MirModule,
  fnBodyHashes: u64*,
  fnHashCount: i32
): bool {
  if (!cacheDir.isValid() || cacheDir.len <= 0 || keyHex.len <= 0) return false;
  let mirDir = joinCachePath(cacheDir, "mir");
  if (!ensureDirRecursive(mirDir)) return false;
  let encoded = encodeMirModuleWithHashes(mod, fnBodyHashes, fnHashCount);
  if ((encoded as usize) == 0 || encoded.len <= 0) return false;
  let nameBuf = new ByteBuffer(keyHex.len + 8);
  nameBuf.writeView(keyHex);
  nameBuf.writeString(".mirb" as u8*);
  let mirPath = joinCachePath(mirDir, nameBuf.toView());
  return writeFile(mirPath.data as usize, mirPath.len as usize, encoded.data as usize, encoded.len as usize) == 0;
}

// Reads only the previously recorded `mirKeyHex` from `entryKeyHex.deps` without verifying source hashes.
export function readDepsManifestMirKey(cacheDir: String, entryKeyHex: String): String {
  let empty = String.new(0, 0);
  if (!cacheDir.isValid() || cacheDir.len <= 0 || entryKeyHex.len <= 0) return empty;
  let depsDir = joinCachePath(cacheDir, "deps");
  let nameBuf = new ByteBuffer(entryKeyHex.len + 8);
  nameBuf.writeView(entryKeyHex);
  nameBuf.writeString(".deps" as u8*);
  let depsPath = joinCachePath(depsDir, nameBuf.toView());
  let lenBox = alloc(4) as i32*;
  let ptr = readWholeFileBytes(depsPath, lenBox);
  if (ptr == 0 || lenBox[0] < 17) return empty;
  let data = ptr as u8*;
  let pos: i32 = 0;
  while (pos < lenBox[0] && (data[pos] as i32) != 10) pos += 1;
  if (pos != 16) return empty;
  return String.fromBytes(data, 16);
}

// Writes a dependency manifest for `entryKeyHex` so subsequent warm runs can
// verify all loaded module source hashes before loading the cached `.mirb`.
export function saveDepsManifest(
  cacheDir: String,
  entryKeyHex: String,
  mirKeyHex: String,
  sigHashHex: String,
  modCount: i32,
  modPathPtrs: usize*,
  modPathLens: i32*,
  modHashes: u64*
): bool {
  if (!cacheDir.isValid() || cacheDir.len <= 0 || entryKeyHex.len <= 0) return false;
  let depsDir = joinCachePath(cacheDir, "deps");
  if (!ensureDirRecursive(depsDir)) return false;
  let out = new ByteBuffer(1024);
  out.writeView(mirKeyHex);
  out.writeByte(10);
  out.writeView(sigHashHex);
  out.writeByte(10);
  for (let i: i32 = 0; i < modCount; i += 1) {
    let hHex = formatHash64Hex(modHashes[i]);
    out.writeView(hHex);
    out.writeByte(32);
    out.writeBytes(modPathPtrs[i] as u8*, modPathLens[i] as isize);
    out.writeByte(10);
  }
  let nameBuf = new ByteBuffer(entryKeyHex.len + 8);
  nameBuf.writeView(entryKeyHex);
  nameBuf.writeString(".deps" as u8*);
  let depsPath = joinCachePath(depsDir, nameBuf.toView());
  return writeFile(depsPath.data as usize, depsPath.len as usize, out.data as usize, out.len as usize) == 0;
}

// Checks whether the dependency manifest for `entryKeyHex` exists and every
// referenced source file still matches its recorded 64-bit content hash.
// Returns the matching `mirKeyHex` on hit, or empty `String` on miss.
export function verifyDepsManifest(cacheDir: String, entryKeyHex: String): String {
  let empty = String.new(0, 0);
  if (!cacheDir.isValid() || cacheDir.len <= 0 || entryKeyHex.len <= 0) return empty;
  let depsDir = joinCachePath(cacheDir, "deps");
  let nameBuf = new ByteBuffer(entryKeyHex.len + 8);
  nameBuf.writeView(entryKeyHex);
  nameBuf.writeString(".deps" as u8*);
  let depsPath = joinCachePath(depsDir, nameBuf.toView());
  let lenBox = alloc(4) as i32*;
  let ptr = readWholeFileBytes(depsPath, lenBox);
  if (ptr == 0 || lenBox[0] <= 0) return empty;
  let data = ptr as u8*;
  let total = lenBox[0];
  let pos: i32 = 0;

  // Line 0: mirKeyHex
  let l0Start = pos;
  while (pos < total && (data[pos] as i32) != 10) pos += 1;
  let mirKeyLen = pos - l0Start;
  if (mirKeyLen != 16 || pos >= total) return empty;
  let mirKeyHex = String.fromBytes((ptr + (l0Start as usize)) as u8*, mirKeyLen as isize);
  pos += 1;

  // Line 1: sigHashHex
  let l1Start = pos;
  while (pos < total && (data[pos] as i32) != 10) pos += 1;
  if (pos - l1Start != 16 || pos >= total) return empty;
  pos += 1;

  let fileCount: i32 = 0;
  let fileLenBox = alloc(4) as i32*;
  while (pos < total) {
    let lineStart = pos;
    while (pos < total && (data[pos] as i32) != 10) pos += 1;
    let lineLen = pos - lineStart;
    pos += 1;
    if (lineLen <= 0) continue;
    // Expect: <16 hex chars> <path>
    if (lineLen < 18 || (data[lineStart + 16] as i32) != 32) return empty;
    let expectedHex = String.fromBytes((ptr + (lineStart as usize)) as u8*, 16);
    let pathLen = lineLen - 17;
    let pathBuf = alloc((pathLen + 1) as usize) as u8*;
    for (let k: i32 = 0; k < pathLen; k += 1) {
      pathBuf[k] = data[lineStart + 17 + k];
    }
    pathBuf[pathLen] = 0 as u8;
    let modPath = String.fromBytes(pathBuf, pathLen as isize);
    let fPtr = readWholeFileBytes(modPath, fileLenBox);
    if (fPtr == 0 && fileLenBox[0] == 0) {
      if (pathKind(modPath.data as usize, modPath.len as usize) != FileKind.Regular) return empty;
    }
    let actualHash = computeContentHash64(fPtr, fileLenBox[0]);
    let actualHex = formatHash64Hex(actualHash);
    if (!actualHex.equals(expectedHex)) return empty;
    fileCount += 1;
  }
  if (fileCount <= 0) return empty;
  return mirKeyHex;
}

// Sanity helper exported for unit tests.
export function queryDriverHasMemoHit(db: CompilerDb, keyId: i32): bool {
  return queryCheckMemo(db.qdb, QUERY_KIND_EXPORTED_SIG, keyId) >= 0 &&
    (QUERY_STATUS_HIT >= 0);
}

// Per-module parsed/lowered AST binary cache (ASTC1).
// Stores unmangled AstNode trees keyed by source content hash so unchanged
// imported modules skip GLR parsing, CST validation, and CST->AST lowering.
// Format:
//   Header (40B):
//     0: magic u32 = 0x43545341 ("ASTC")
//     4: version u32 = 1
//     8: nodeCount u32
//    12: strBytesLen u32
//    16: srcHash u64
//    24: sigHash u64
//    32: srcLen u32
//    36: flags u32
//   Nodes (nodeCount * 84B)
//   Extra string table (strBytesLen B; only non-source-slice strings)
//   Trailer (4B): FNV-1a 32-bit checksum over Header + Nodes + Extra strings

export const ASTC_MAGIC: i32 = 0x43545341; // "ASTC" little-endian
export const ASTC_VERSION: i32 = 1;
export const ASTC_HEADER_BYTES: i32 = 40;
export const ASTC_NODE_BYTES: i32 = 84;

function astHashPtrSlot(ptr: usize, capMask: i32): i32 {
  let x = (ptr >> (3 as usize)) ^ (ptr >> (11 as usize));
  x = x * (0x9e3779b1 as usize);
  return (x as i32) & capMask;
}

function astInternNode(
  node: AstNode?,
  htKeysBox: usize*,
  htValsBox: usize*,
  htCapBox: i32*,
  queueBox: usize*,
  queueCapBox: i32*,
  countBox: i32*
): i32 {
  if (node == null) return -1;
  let ptr = node as usize;
  let cap = htCapBox[0];
  let mask = cap - 1;
  let keys = htKeysBox[0] as usize*;
  let vals = htValsBox[0] as i32*;
  let slot = astHashPtrSlot(ptr, mask);
  while (true) {
    let k = ((keys as usize) + (slot as usize) * (sizeof(usize) as usize)) as usize*;
    let kv = k[0];
    if (kv == ptr) {
      let vp = ((vals as usize) + (slot as usize) * 4) as i32*;
      return vp[0];
    }
    if (kv == 0) break;
    slot = (slot + 1) & mask;
  }

  let count = countBox[0];
  // Grow hash table when load factor exceeds 50%.
  if ((count + 1) * 2 > cap) {
    let newCap = cap * 2;
    let newMask = newCap - 1;
    let newKeys = alloc((newCap as usize) * (sizeof(usize) as usize)) as usize*;
    let newVals = alloc((newCap as usize) * 4) as i32*;
    for (let i: i32 = 0; i < newCap; i += 1) {
      let nk = ((newKeys as usize) + (i as usize) * (sizeof(usize) as usize)) as usize*;
      nk[0] = 0;
    }
    for (let i: i32 = 0; i < cap; i += 1) {
      let ok = ((keys as usize) + (i as usize) * (sizeof(usize) as usize)) as usize*;
      let okv = ok[0];
      if (okv != 0) {
        let ov = ((vals as usize) + (i as usize) * 4) as i32*;
        let ns = astHashPtrSlot(okv, newMask);
        while (true) {
          let nk = ((newKeys as usize) + (ns as usize) * (sizeof(usize) as usize)) as usize*;
          if (nk[0] == 0) {
            nk[0] = okv;
            let nv = ((newVals as usize) + (ns as usize) * 4) as i32*;
            nv[0] = ov[0];
            break;
          }
          ns = (ns + 1) & newMask;
        }
      }
    }
    keys = newKeys;
    vals = newVals;
    htKeysBox[0] = newKeys as usize;
    htValsBox[0] = newVals as usize;
    htCapBox[0] = newCap;
    mask = newMask;
    slot = astHashPtrSlot(ptr, mask);
    while (true) {
      let nk = ((keys as usize) + (slot as usize) * (sizeof(usize) as usize)) as usize*;
      if (nk[0] == 0) break;
      slot = (slot + 1) & mask;
    }
  }

  let qCap = queueCapBox[0];
  let qPtr = queueBox[0];
  if (count >= qCap) {
    let newQCap = qCap * 2;
    let newQ = alloc((newQCap as usize) * (sizeof(usize) as usize));
    copyBytes(newQ, qPtr, (count as usize) * (sizeof(usize) as usize));
    qPtr = newQ;
    queueBox[0] = newQ;
    queueCapBox[0] = newQCap;
  }

  let kp = ((keys as usize) + (slot as usize) * (sizeof(usize) as usize)) as usize*;
  let vp = ((vals as usize) + (slot as usize) * 4) as i32*;
  kp[0] = ptr;
  vp[0] = count;
  let qp = (qPtr + (count as usize) * (sizeof(usize) as usize)) as usize*;
  qp[0] = ptr;
  countBox[0] = count + 1;
  return count;
}

function astLookupNodeId(ptr: usize, keys: usize*, vals: i32*, mask: i32): i32 {
  if (ptr == 0) return -1;
  let slot = astHashPtrSlot(ptr, mask);
  while (true) {
    let kp = ((keys as usize) + (slot as usize) * (sizeof(usize) as usize)) as usize*;
    let kv = kp[0];
    if (kv == ptr) {
      let vp = ((vals as usize) + (slot as usize) * 4) as i32*;
      return vp[0];
    }
    if (kv == 0) return -1;
    slot = (slot + 1) & mask;
  }
}

function encodeAstStrSlice(
  ptr: usize,
  len: i32,
  srcPtr: usize,
  srcLen: i32,
  extraStrs: ByteBuffer,
  outOff: i32*,
  outLen: i32*
): void {
  if (ptr == 0 || len <= 0) {
    outOff[0] = 0;
    outLen[0] = 0;
    return;
  }
  let sLen = srcLen as usize;
  let nLen = len as usize;
  if (ptr >= srcPtr && ptr - srcPtr <= sLen && nLen <= sLen - (ptr - srcPtr)) {
    outOff[0] = (ptr - srcPtr) as i32;
    outLen[0] = len;
    return;
  }
  let extraOff = extraStrs.len as i32;
  extraStrs.writeBytes(ptr as u8*, len as isize);
  outOff[0] = -(extraOff + 1);
  outLen[0] = len;
}

function decodeAstStrSlice(
  off: i32,
  len: i32,
  srcPtr: usize,
  srcLen: i32,
  strBase: usize,
  strBytesLen: i32,
  outPtr: usize*,
  outLen: i32*
): bool {
  if (len < 0) return false;
  if (len == 0) {
    outPtr[0] = 0;
    outLen[0] = 0;
    return true;
  }
  if (off >= 0) {
    if (off > srcLen || len > srcLen - off) return false;
    outPtr[0] = srcPtr + (off as usize);
    outLen[0] = len;
    return true;
  }
  if (off == -2147483648) return false;
  let extraOff = -(off + 1);
  if (extraOff < 0 || extraOff > strBytesLen || len > strBytesLen - extraOff) return false;
  outPtr[0] = strBase + (extraOff as usize);
  outLen[0] = len;
  return true;
}

@alloc(ManualScratch)
export function encodeAstModule(
  prog: AstNode,
  srcHash: u64,
  sigHash: u64,
  srcPtr: usize,
  srcLen: i32,
  outLen: i32*
): usize {
  outLen[0] = 0;
  if ((prog as usize) == 0 || srcLen < 0) return 0;

  let savedSc = scratchMark();
  let initCap: i32 = 1024;
  let htCapBox = alloc(4) as i32*;
  let qCapBox = alloc(4) as i32*;
  let countBox = alloc(4) as i32*;
  let htKeysBox = alloc(sizeof(usize) as usize) as usize*;
  let htValsBox = alloc(sizeof(usize) as usize) as usize*;
  let queueBox = alloc(sizeof(usize) as usize) as usize*;

  let initKeys = alloc((initCap as usize) * (sizeof(usize) as usize)) as usize*;
  for (let i: i32 = 0; i < initCap; i += 1) {
    let kp = ((initKeys as usize) + (i as usize) * (sizeof(usize) as usize)) as usize*;
    kp[0] = 0;
  }
  htKeysBox[0] = initKeys as usize;
  htValsBox[0] = alloc((initCap as usize) * 4);
  htCapBox[0] = initCap;
  queueBox[0] = alloc((initCap as usize) * (sizeof(usize) as usize));
  qCapBox[0] = initCap;
  countBox[0] = 0;

  // Iterative BFS over all reachable AstNode pointers (zero recursion / stack-overflow safe).
  astInternNode(prog, htKeysBox, htValsBox, htCapBox, queueBox, qCapBox, countBox);
  let qi: i32 = 0;
  while (qi < countBox[0]) {
    let qp = (queueBox[0] + (qi as usize) * (sizeof(usize) as usize)) as usize*;
    let n = qp[0] as AstNode;
    astInternNode(n.typeNode, htKeysBox, htValsBox, htCapBox, queueBox, qCapBox, countBox);
    astInternNode(n.left, htKeysBox, htValsBox, htCapBox, queueBox, qCapBox, countBox);
    astInternNode(n.right, htKeysBox, htValsBox, htCapBox, queueBox, qCapBox, countBox);
    astInternNode(n.extra, htKeysBox, htValsBox, htCapBox, queueBox, qCapBox, countBox);
    astInternNode(n.firstChild, htKeysBox, htValsBox, htCapBox, queueBox, qCapBox, countBox);
    astInternNode(n.next, htKeysBox, htValsBox, htCapBox, queueBox, qCapBox, countBox);
    astInternNode(n.throwsType, htKeysBox, htValsBox, htCapBox, queueBox, qCapBox, countBox);
    qi += 1;
  }

  let nodeCount = countBox[0];
  let keys = htKeysBox[0] as usize*;
  let vals = htValsBox[0] as i32*;
  let mask = htCapBox[0] - 1;
  let qBase = queueBox[0];
  let extraStrs = new ByteBuffer(256);

  let nodesBytes = nodeCount * ASTC_NODE_BYTES;
  let nodesBuf = alloc(nodesBytes as usize);
  let sliceOffBox = scratchAlloc(4) as i32*;
  let sliceLenBox = scratchAlloc(4) as i32*;

  for (let i: i32 = 0; i < nodeCount; i += 1) {
    let qp = (qBase + (i as usize) * (sizeof(usize) as usize)) as usize*;
    let n = qp[0] as AstNode;
    let rec = nodesBuf + ((i * ASTC_NODE_BYTES) as usize);

    writeLeU64(rec, n.intVal64 as u64);
    writeLeU32(rec + (8 as usize), n.kind as u32);
    writeLeU32(rec + (12 as usize), n.line as u32);
    writeLeU32(rec + (16 as usize), n.col as u32);
    writeLeU32(rec + (20 as usize), n.op as u32);
    writeLeU32(rec + (24 as usize), n.intVal as u32);
    writeLeU32(rec + (28 as usize), n.resolvedType as u32);
    writeLeU32(rec + (32 as usize), n.resolvedIdx as u32);
    writeLeU32(rec + (36 as usize), n.endSpan as u32);

    encodeAstStrSlice(n.namePtr, n.nameLen, srcPtr, srcLen, extraStrs, sliceOffBox, sliceLenBox);
    writeLeU32(rec + (40 as usize), sliceOffBox[0] as u32);
    writeLeU32(rec + (44 as usize), sliceLenBox[0] as u32);

    encodeAstStrSlice(n.extPtr, n.extLen, srcPtr, srcLen, extraStrs, sliceOffBox, sliceLenBox);
    writeLeU32(rec + (48 as usize), sliceOffBox[0] as u32);
    writeLeU32(rec + (52 as usize), sliceLenBox[0] as u32);

    let tyIdx = astLookupNodeId((n.typeNode as usize) if n.typeNode != null else 0, keys, vals, mask);
    let lIdx = astLookupNodeId((n.left as usize) if n.left != null else 0, keys, vals, mask);
    let rIdx = astLookupNodeId((n.right as usize) if n.right != null else 0, keys, vals, mask);
    let exIdx = astLookupNodeId((n.extra as usize) if n.extra != null else 0, keys, vals, mask);
    let fcIdx = astLookupNodeId((n.firstChild as usize) if n.firstChild != null else 0, keys, vals, mask);
    let nxIdx = astLookupNodeId((n.next as usize) if n.next != null else 0, keys, vals, mask);
    let thIdx = astLookupNodeId((n.throwsType as usize) if n.throwsType != null else 0, keys, vals, mask);

    writeLeU32(rec + (56 as usize), tyIdx as u32);
    writeLeU32(rec + (60 as usize), lIdx as u32);
    writeLeU32(rec + (64 as usize), rIdx as u32);
    writeLeU32(rec + (68 as usize), exIdx as u32);
    writeLeU32(rec + (72 as usize), fcIdx as u32);
    writeLeU32(rec + (76 as usize), nxIdx as u32);
    writeLeU32(rec + (80 as usize), thIdx as u32);
  }

  let strBytesLen = extraStrs.len as i32;
  let bodyLen = ASTC_HEADER_BYTES + nodesBytes + strBytesLen;
  let totalLen = bodyLen + 4;
  let out = alloc(totalLen as usize);

  writeLeU32(out, ASTC_MAGIC as u32);
  writeLeU32(out + (4 as usize), ASTC_VERSION as u32);
  writeLeU32(out + (8 as usize), nodeCount as u32);
  writeLeU32(out + (12 as usize), strBytesLen as u32);
  writeLeU64(out + (16 as usize), srcHash);
  writeLeU64(out + (24 as usize), sigHash);
  writeLeU32(out + (32 as usize), srcLen as u32);
  writeLeU32(out + (36 as usize), 0 as u32);

  if (nodesBytes > 0) {
    copyBytes(out + (ASTC_HEADER_BYTES as usize), nodesBuf, nodesBytes as usize);
  }
  if (strBytesLen > 0) {
    copyBytes(out + ((ASTC_HEADER_BYTES + nodesBytes) as usize), extraStrs.data as usize, strBytesLen as usize);
  }

  let sum = fnv1a32Bytes(out, bodyLen);
  writeLeU32(out + (bodyLen as usize), sum);
  scratchReset(savedSc);
  outLen[0] = totalLen;
  return out;
}

@alloc(ManualScratch)
export function decodeAstModule(
  inPtr: usize,
  inLen: i32,
  expectedSrcHash: u64,
  srcPtr: usize,
  srcLen: i32,
  fid: i32,
  outSigHash: u64*
): AstNode? {
  if (inPtr == 0 || inLen < ASTC_HEADER_BYTES + 4) return null;
  let magic = readLeU32(inPtr) as i32;
  let version = readLeU32(inPtr + (4 as usize)) as i32;
  if (magic != ASTC_MAGIC || version != ASTC_VERSION) return null;

  let nodeCount = readLeU32(inPtr + (8 as usize)) as i32;
  let strBytesLen = readLeU32(inPtr + (12 as usize)) as i32;
  let hdrSrcHash = readLeU64(inPtr + (16 as usize));
  let hdrSigHash = readLeU64(inPtr + (24 as usize));
  let hdrSrcLen = readLeU32(inPtr + (32 as usize)) as i32;
  if (hdrSrcHash != expectedSrcHash || hdrSrcLen != srcLen) return null;
  if (nodeCount <= 0 || strBytesLen < 0) return null;

  let bodyEnd = inLen - 4;
  let payloadAvail = bodyEnd - ASTC_HEADER_BYTES;
  if (strBytesLen > payloadAvail) return null;
  let nodesAvail = payloadAvail - strBytesLen;
  if (nodeCount > nodesAvail / ASTC_NODE_BYTES) return null;
  let nodesBytes = nodeCount * ASTC_NODE_BYTES;
  if (nodesBytes != nodesAvail) return null;

  let expectedSum = readLeU32(inPtr + (bodyEnd as usize));
  if (fnv1a32Bytes(inPtr, bodyEnd) != expectedSum) return null;

  let nodesBase = inPtr + (ASTC_HEADER_BYTES as usize);
  let strBase = nodesBase + (nodesBytes as usize);

  let savedSc = scratchMark();
  let ptrTable = scratchAlloc((nodeCount as usize) * (sizeof(usize) as usize));
  let outPtrBox = scratchAlloc(sizeof(usize) as usize) as usize*;
  let outLenBox = scratchAlloc(4) as i32*;

  // Pass 1: allocate all AstNode objects directly in the active AST pool.
  for (let i: i32 = 0; i < nodeCount; i += 1) {
    let rec = nodesBase + ((i * ASTC_NODE_BYTES) as usize);
    let kind = readLeU32(rec + (8 as usize)) as i32;
    let line = readLeU32(rec + (12 as usize)) as i32;
    let col = readLeU32(rec + (16 as usize)) as i32;
    let node = newNode(kind, line, col);
    let slot = (ptrTable + (i as usize) * (sizeof(usize) as usize)) as usize*;
    slot[0] = node as usize;
  }

  // Pass 2: populate all scalar fields, zero-copy string slices, and child links.
  for (let i: i32 = 0; i < nodeCount; i += 1) {
    let rec = nodesBase + ((i * ASTC_NODE_BYTES) as usize);
    let slot = (ptrTable + (i as usize) * (sizeof(usize) as usize)) as usize*;
    let n = slot[0] as AstNode;

    n.intVal64 = readLeU64(rec) as i64;
    n.op = readLeU32(rec + (20 as usize)) as i32;
    n.intVal = readLeU32(rec + (24 as usize)) as i32;
    n.resolvedType = readLeU32(rec + (28 as usize)) as i32;
    n.resolvedIdx = readLeU32(rec + (32 as usize)) as i32;
    n.endSpan = readLeU32(rec + (36 as usize)) as i32;
    n.fileId = fid;

    let nameOff = readLeU32(rec + (40 as usize)) as i32;
    let nameLen = readLeU32(rec + (44 as usize)) as i32;
    if (!decodeAstStrSlice(nameOff, nameLen, srcPtr, srcLen, strBase, strBytesLen, outPtrBox, outLenBox)) {
      scratchReset(savedSc);
      return null;
    }
    n.namePtr = outPtrBox[0];
    n.nameLen = outLenBox[0];

    let extOff = readLeU32(rec + (48 as usize)) as i32;
    let extLen = readLeU32(rec + (52 as usize)) as i32;
    if (!decodeAstStrSlice(extOff, extLen, srcPtr, srcLen, strBase, strBytesLen, outPtrBox, outLenBox)) {
      scratchReset(savedSc);
      return null;
    }
    n.extPtr = outPtrBox[0];
    n.extLen = outLenBox[0];

    let tyIdx = readLeU32(rec + (56 as usize)) as i32;
    let lIdx = readLeU32(rec + (60 as usize)) as i32;
    let rIdx = readLeU32(rec + (64 as usize)) as i32;
    let exIdx = readLeU32(rec + (68 as usize)) as i32;
    let fcIdx = readLeU32(rec + (72 as usize)) as i32;
    let nxIdx = readLeU32(rec + (76 as usize)) as i32;
    let thIdx = readLeU32(rec + (80 as usize)) as i32;

    if (tyIdx < -1 || tyIdx >= nodeCount ||
        lIdx < -1 || lIdx >= nodeCount ||
        rIdx < -1 || rIdx >= nodeCount ||
        exIdx < -1 || exIdx >= nodeCount ||
        fcIdx < -1 || fcIdx >= nodeCount ||
        nxIdx < -1 || nxIdx >= nodeCount ||
        thIdx < -1 || thIdx >= nodeCount) {
      scratchReset(savedSc);
      return null;
    }

    if (tyIdx >= 0) {
      let sp = (ptrTable + (tyIdx as usize) * (sizeof(usize) as usize)) as usize*;
      n.typeNode = sp[0] as AstNode;
    }
    if (lIdx >= 0) {
      let sp = (ptrTable + (lIdx as usize) * (sizeof(usize) as usize)) as usize*;
      n.left = sp[0] as AstNode;
    }
    if (rIdx >= 0) {
      let sp = (ptrTable + (rIdx as usize) * (sizeof(usize) as usize)) as usize*;
      n.right = sp[0] as AstNode;
    }
    if (exIdx >= 0) {
      let sp = (ptrTable + (exIdx as usize) * (sizeof(usize) as usize)) as usize*;
      n.extra = sp[0] as AstNode;
    }
    if (fcIdx >= 0) {
      let sp = (ptrTable + (fcIdx as usize) * (sizeof(usize) as usize)) as usize*;
      n.firstChild = sp[0] as AstNode;
    }
    if (nxIdx >= 0) {
      let sp = (ptrTable + (nxIdx as usize) * (sizeof(usize) as usize)) as usize*;
      n.next = sp[0] as AstNode;
    }
    if (thIdx >= 0) {
      let sp = (ptrTable + (thIdx as usize) * (sizeof(usize) as usize)) as usize*;
      n.throwsType = sp[0] as AstNode;
    }
  }

  let rootSlot = ptrTable as usize*;
  let rootNode = rootSlot[0] as AstNode;
  scratchReset(savedSc);
  if ((outSigHash as usize) != 0) outSigHash[0] = hdrSigHash;
  return rootNode;
}

export function tryLoadCachedAst(
  cacheDir: String,
  srcHashHex: String,
  srcHash: u64,
  srcPtr: usize,
  srcLen: i32,
  fid: i32,
  outSigHash: u64*
): AstNode? {
  if (!cacheDir.isValid() || cacheDir.len <= 0 || srcHashHex.len <= 0) return null;
  let astDir = joinCachePath(cacheDir, "ast");
  let nameBuf = new ByteBuffer(srcHashHex.len + 8);
  nameBuf.writeView(srcHashHex);
  nameBuf.writeString(".astc" as u8*);
  let astPath = joinCachePath(astDir, nameBuf.toView());
  let lenBox = alloc(4) as i32*;
  let ptr = readWholeFileBytes(astPath, lenBox);
  if (ptr == 0 || lenBox[0] < ASTC_HEADER_BYTES + 4) return null;
  return decodeAstModule(ptr, lenBox[0], srcHash, srcPtr, srcLen, fid, outSigHash);
}

export function saveCachedAst(
  cacheDir: String,
  srcHashHex: String,
  srcHash: u64,
  sigHash: u64,
  prog: AstNode,
  srcPtr: usize,
  srcLen: i32
): bool {
  if (!cacheDir.isValid() || cacheDir.len <= 0 || srcHashHex.len <= 0) return false;
  let astDir = joinCachePath(cacheDir, "ast");
  if (!ensureDirRecursive(astDir)) return false;
  let lenBox = alloc(4) as i32*;
  let encoded = encodeAstModule(prog, srcHash, sigHash, srcPtr, srcLen, lenBox);
  if (encoded == 0 || lenBox[0] <= 0) return false;
  let nameBuf = new ByteBuffer(srcHashHex.len + 8);
  nameBuf.writeView(srcHashHex);
  nameBuf.writeString(".astc" as u8*);
  let astPath = joinCachePath(astDir, nameBuf.toView());
  return writeFile(astPath.data as usize, astPath.len as usize, encoded, lenBox[0] as usize) == 0;
}
