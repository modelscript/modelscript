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
import {
  alloc,
  scratchAlloc,
  scratchAllocPool,
  scratchMark,
  scratchMarkPool,
  scratchReset,
  scratchResetPool,
} from "@modelscript/std/mem/arena";
import { bytesSliceEqual, copyBytes } from "@modelscript/std/mem/bytes";
import { readFile, writeFile } from "@modelscript/std/sys/bootstrap/fs";
import { OpenFlags, closeDescriptor, openPath, writeDescriptor } from "@modelscript/std/sys/pal";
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
import { MirFunc, MirModule } from "../ir/mir";
import { MIR_OP_CALL } from "../ir/mir-types";
import {
  TK_AMP,
  TK_ANDAND,
  TK_BANG,
  TK_CARET,
  TK_EQEQ,
  TK_GT,
  TK_GTE,
  TK_LT,
  TK_LTE,
  TK_MINUS,
  TK_NEQ,
  TK_OROR,
  TK_PIPE,
  TK_PLUS,
  TK_STAR,
  TK_TILDE,
} from "../parse/tokens";
import {
  MIRB_FLAG_HAS_FN_INDEX,
  MIRB_FN_MAGIC,
  MIRB_HEADER_BYTES,
  MIRB_MAGIC,
  MIRB_VERSION,
  MirModuleIndex,
  decodeMirFuncByIndex,
  decodeMirModule,
  decodeMirModuleIndex,
  encodeMirFunc,
  encodeMirModule,
  encodeMirModuleWithHashes,
} from "../ir/mir-codec";
import { WASM_MIR_WBC_VERSION, WBC_HEADER_BYTES, WBC_MAGIC } from "../emit/wasm-mir";
import { exportEscapeSummaries, importEscapeSummaries } from "../passes/alloc-analysis";
import { MODELSCRIPT_TBLB_EMBEDDED_LEN, loadEmbeddedModelscriptTblb } from "../../gen/modelscript-tblb";
import { MIR_TBLB_EMBEDDED_LEN, loadEmbeddedMirTblb } from "../../gen/mir-tblb";

export const COMPILER_CACHE_VERSION: i32 = 3;

export const QUERY_KIND_EXPORTED_SIG: i32 = 1;
export const QUERY_KIND_MIR_KEY: i32 = 2;

export const QDB2_MAGIC: i32 = 0x32424451; // "QDB2" little-endian
export const QDB2_VERSION: i32 = 3;
export const QDB2_HEADER_BYTES: i32 = 32;

// Compiler-versioned outer envelope wrapping on-disk MIRB2 cache files (`.mirb`).
export const MCV_MAGIC: i32 = 0x3156434d; // "MCV1" little-endian
export const MCV_VERSION: i32 = 1;
export const MCV_HEADER_BYTES: i32 = 16;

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
const CACHE_READ_MAX_BYTES: usize = 268435456;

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

function fnvMixByte64(h: u64, b: i32): u64 {
  let x = h ^ ((b & 255) as u64);
  return x * FNV_PRIME_64;
}

// FNV-1a 64-bit hash over normalized source bytes:
// - skips `//...\n` line comments and `/*...*/` block comments (treating them as separator whitespace),
// - collapses unquoted ASCII whitespace runs to a single space (trimming leading/trailing),
// - preserves "...", '...', and `...` literals including backslash escapes verbatim so
//   sequences like "http://a" or "//" inside quotes are never stripped.
export function computeNormalizedContentHash64(ptr: usize, len: i32): u64 {
  if (ptr == 0 || len <= 0) return FNV_OFFSET_64;
  unsafe { let data = ptr as u8*;
  let h: u64 = FNV_OFFSET_64;
  let i: i32 = 0;
  let emittedAny: bool = false;
  let pendingSpace: bool = false;
  while (i < len) {
    let ch = data[i] as i32;
    // Line comment: //...\n
    if (ch == 47 && i + 1 < len && (data[i + 1] as i32) == 47) {
      i += 2;
      while (i < len && (data[i] as i32) != 10) i += 1;
      if (emittedAny) pendingSpace = true;
      continue;
    }
    // Block comment: /*...*/
    if (ch == 47 && i + 1 < len && (data[i + 1] as i32) == 42) {
      i += 2;
      while (i < len) {
        if ((data[i] as i32) == 42 && i + 1 < len && (data[i + 1] as i32) == 47) {
          i += 2;
          break;
        }
        i += 1;
      }
      if (emittedAny) pendingSpace = true;
      continue;
    }
    // Unquoted ASCII whitespace
    if (ch == 32 || ch == 9 || ch == 10 || ch == 13 || ch == 11 || ch == 12) {
      if (emittedAny) pendingSpace = true;
      i += 1;
      continue;
    }
    if (pendingSpace) {
      h = fnvMixByte64(h, 32);
      pendingSpace = false;
    }
    // Quoted literals preserved verbatim with backslash escapes
    if (ch == 34 || ch == 39 || ch == 96) {
      let delim = ch;
      h = fnvMixByte64(h, ch);
      emittedAny = true;
      i += 1;
      while (i < len) {
        let sc = data[i] as i32;
        h = fnvMixByte64(h, sc);
        i += 1;
        if (sc == 92) {
          if (i < len) {
            h = fnvMixByte64(h, data[i] as i32);
            i += 1;
          }
        } else if (sc == delim) {
          break;
        }
      }
      continue;
    }
    h = fnvMixByte64(h, ch);
    emittedAny = true;
    i += 1;
  }
  return h; }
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

// Optional override hook for deterministic cache-version mismatch testing.
let gCompilerCacheFpOverrideSet: bool = false;
let gCompilerCacheFpOverride: u64 = 0 as u64;
let gCompilerCacheFpComputed: bool = false;
let gCompilerCacheFpCached: u64 = 0 as u64;

export function setCompilerCacheFingerprintOverride(fp: u64): void {
  gCompilerCacheFpOverrideSet = true;
  gCompilerCacheFpOverride = fp;
}

export function clearCompilerCacheFingerprintOverride(): void {
  gCompilerCacheFpOverrideSet = false;
  gCompilerCacheFpOverride = 0 as u64;
}

// Computes a deterministic 64-bit compiler build/ABI fingerprint mixing
// `COMPILER_CACHE_VERSION` with FNV-1a checksums over the embedded ModelScript
// and MIR GLR grammar tables (`modelscript.tblb` and `mir.tblb`).
// Computed lazily once per process unless overridden for testing.
export function getCompilerCacheFingerprint(): u64 {
  if (gCompilerCacheFpOverrideSet) return gCompilerCacheFpOverride;
  if (gCompilerCacheFpComputed) return gCompilerCacheFpCached;
  let h: u64 = FNV_OFFSET_64;
  h = hashMixI32(h, COMPILER_CACHE_VERSION);
  h = hashMixI32(h, WASM_MIR_WBC_VERSION);
  h = hashMixI32(h, MODELSCRIPT_TBLB_EMBEDDED_LEN);
  h = hashMixI32(h, MIR_TBLB_EMBEDDED_LEN);
  unsafe {
    let msLenBox = alloc(4) as i32*;
    let msPtr = loadEmbeddedModelscriptTblb(msLenBox);
    if (msPtr != 0 && msLenBox[0] > 0) {
      h = hashMixBytes(h, msPtr, msLenBox[0]);
    }
    let mirLenBox = alloc(4) as i32*;
    let mirPtr = loadEmbeddedMirTblb(mirLenBox);
    if (mirPtr != 0 && mirLenBox[0] > 0) {
      h = hashMixBytes(h, mirPtr, mirLenBox[0]);
    }
  }
  gCompilerCacheFpCached = h;
  gCompilerCacheFpComputed = true;
  return h;
}

export function getCompilerCacheFingerprint32(): u32 {
  let fp = getCompilerCacheFingerprint();
  return ((fp ^ (fp >> (32 as u64))) & (0xffffffff as u64)) as u32;
}

export function formatHash64Hex(h: u64): String {
  unsafe { let out = alloc(17) as u8*;
  let hex = "0123456789abcdef" as u8*;
  for (let i: i32 = 0; i < 16; i += 1) {
    let shift = ((15 - i) * 4) as u64;
    let nib = ((h >> shift) & (0xf as u64)) as i32;
    out[i] = hex[nib];
  }
  out[16] = 0 as u8;
  return String.fromBytes(out, 16); }
}

function hashTypeSubtree(hBox: u64*, node: AstNode?, depth: i32): void {
  if (node == null || depth > 64) {
    unsafe { hBox[0] = hashMixI32(hBox[0], 0); }
    return;
  }
  let cur: AstNode? = node;
  while (cur != null) {
    let n = cur;
    unsafe { let h = hBox[0];
    h = hashMixI32(h, n.kind);
    h = hashMixI32(h, n.op);
    h = hashMixI32(h, n.intVal);
    h = hashMixBytes(h, n.namePtr, n.nameLen);
    h = hashMixBytes(h, n.extPtr, n.extLen);
    hBox[0] = h; }
    if (n.typeNode != null) hashTypeSubtree(hBox, n.typeNode, depth + 1);
    if (n.left != null) hashTypeSubtree(hBox, n.left, depth + 1);
    if (n.right != null) hashTypeSubtree(hBox, n.right, depth + 1);
    if (n.extra != null) hashTypeSubtree(hBox, n.extra, depth + 1);
    if (n.firstChild != null) hashTypeSubtree(hBox, n.firstChild, depth + 1);
    cur = n.next;
  }
  unsafe { hBox[0] = hashMixI32(hBox[0], -1); }
}

function hashFnSignature(hBox: u64*, fn: AstNode): void {
  unsafe { let h = hBox[0];
  h = hashMixI32(h, fn.kind);
  h = hashMixI32(h, fn.op & SIG_RELEVANT_FLAGS);
  h = hashMixBytes(h, fn.namePtr, fn.nameLen);
  hBox[0] = h; }
  // Generic type parameters
  hashTypeSubtree(hBox, fn.left, 0);
  // Parameter list (names, flags, types — intentionally excludes default value bodies if any)
  let p = fn.firstChild;
  while (p != null) {
    unsafe { let hp = hBox[0];
    hp = hashMixI32(hp, p.kind);
    hp = hashMixI32(hp, p.op);
    hp = hashMixBytes(hp, p.namePtr, p.nameLen);
    hBox[0] = hp; }
    hashTypeSubtree(hBox, p.typeNode, 0);
    p = p.next;
  }
  unsafe { hBox[0] = hashMixI32(hBox[0], -2); }
  // Return type & throws clause (intentionally excludes `fn.right` function body for early cutoff!)
  hashTypeSubtree(hBox, fn.extra, 0);
  hashTypeSubtree(hBox, fn.throwsType, 0);
}

function hashAggregateMembers(hBox: u64*, agg: AstNode): void {
  unsafe { let h = hBox[0];
  h = hashMixI32(h, agg.kind);
  h = hashMixI32(h, agg.op & SIG_RELEVANT_FLAGS);
  h = hashMixBytes(h, agg.namePtr, agg.nameLen);
  h = hashMixBytes(h, agg.extPtr, agg.extLen);
  hBox[0] = h; }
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
      unsafe { let hm = hBox[0];
      hm = hashMixI32(hm, mk);
      hm = hashMixI32(hm, m.op & SIG_RELEVANT_FLAGS);
      hm = hashMixI32(hm, m.intVal);
      hm = hashMixBytes(hm, m.namePtr, m.nameLen);
      hm = hashMixBytes(hm, m.extPtr, m.extLen);
      hBox[0] = hm; }
      hashTypeSubtree(hBox, m.typeNode, 0);
    }
    m = m.next;
  }
  unsafe { hBox[0] = hashMixI32(hBox[0], -3); }
}

// Structural AST hash of a normalized node subtree, intentionally excluding
// source locations (`line`, `col`, `endSpan`, `fileId`) so comments, whitespace,
// and line-number shifts do not affect the hash.
function hashAstSubtreeStructural(hBox: u64*, node: AstNode?, includeSiblings: bool, depth: i32): void {
  if (node == null || depth > 256) {
    unsafe { hBox[0] = hashMixI32(hBox[0], -99); }
    return;
  }
  let cur: AstNode? = node;
  while (cur != null) {
    let n = cur;
    unsafe { let h = hBox[0];
    h = hashMixI32(h, n.kind);
    h = hashMixI32(h, n.op);
    h = hashMixI32(h, n.intVal);
    h = hashMixU64(h, n.intVal64 as u64);
    h = hashMixBytes(h, n.namePtr, n.nameLen);
    h = hashMixBytes(h, n.extPtr, n.extLen);
    hBox[0] = h; }
    if (n.typeNode != null) {
      unsafe { hBox[0] = hashMixI32(hBox[0], -10); }
      hashAstSubtreeStructural(hBox, n.typeNode, true, depth + 1);
    }
    if (n.left != null) {
      unsafe { hBox[0] = hashMixI32(hBox[0], -11); }
      hashAstSubtreeStructural(hBox, n.left, true, depth + 1);
    }
    if (n.right != null) {
      unsafe { hBox[0] = hashMixI32(hBox[0], -12); }
      hashAstSubtreeStructural(hBox, n.right, true, depth + 1);
    }
    if (n.extra != null) {
      unsafe { hBox[0] = hashMixI32(hBox[0], -13); }
      hashAstSubtreeStructural(hBox, n.extra, true, depth + 1);
    }
    if (n.throwsType != null) {
      unsafe { hBox[0] = hashMixI32(hBox[0], -14); }
      hashAstSubtreeStructural(hBox, n.throwsType, true, depth + 1);
    }
    if (n.firstChild != null) {
      unsafe { hBox[0] = hashMixI32(hBox[0], -15); }
      hashAstSubtreeStructural(hBox, n.firstChild, true, depth + 1);
    }
    unsafe { hBox[0] = hashMixI32(hBox[0], -16); }
    if (!includeSiblings) break;
    cur = n.next;
  }
  if (includeSiblings) {
    unsafe { hBox[0] = hashMixI32(hBox[0], -17); }
  }
}

// Computes a deterministic 64-bit structural hash of a function's normalized signature
// and body AST, independent of comments, whitespace, line/column numbers, and sibling position.
export function computeFnBodyHash(fnNode: AstNode?): u64 {
  unsafe { let hBox = alloc(8) as u64*;
  hBox[0] = FNV_OFFSET_64;
  if (fnNode == null) return hBox[0];
  hashAstSubtreeStructural(hBox, fnNode, false, 0);
  return hBox[0]; }
}

// Computes a deterministic 64-bit exported API signature hash for a single file
// (`fileId >= 0`), or for all files in `prog` when `fileId < 0`.
// Excludes function bodies so body-only edits trigger early cutoff.
export function computeFileExportedSignatureHash(prog: AstNode?, fileId: i32): u64 {
  unsafe { let hBox = alloc(8) as u64*;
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
  return hBox[0]; }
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
  unsafe { let hBox = alloc(8) as u64*;
  hBox[0] = FNV_OFFSET_64;
  if (fnNode == null) return hBox[0];
  hashFnSignature(hBox, fnNode);
  return hBox[0]; }
}

function ensureModCap(db: CompilerDb, need: i32): void {
  if (need <= db.modCap) return;
  let nc = (db.modCap * 2) if db.modCap > 0 else 64;
  while (nc < need) nc = nc * 2;
  unsafe { let np = alloc((nc as usize) * sizeof(usize)) as usize*;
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
  db.modSigHashes = ng; }
  db.modCap = nc;
}

function ensureFnCap(db: CompilerDb, need: i32): void {
  if (need <= db.fnCap) return;
  let nc = (db.fnCap * 2) if db.fnCap > 0 else 128;
  while (nc < need) nc = nc * 2;
  unsafe { let nn = alloc((nc as usize) * 8) as u64*;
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
  db.fnSigHashes = ns; }
  db.fnCap = nc;
}

function ensureImpEdgeCap(db: CompilerDb, need: i32): void {
  if (need <= db.impEdgeCap) return;
  let nc = (db.impEdgeCap * 2) if db.impEdgeCap > 0 else 128;
  while (nc < need) nc = nc * 2;
  unsafe { let nfrom = alloc((nc as usize) * 4) as i32*;
  let nto = alloc((nc as usize) * 4) as i32*;
  for (let i: i32 = 0; i < db.impEdgeCount; i += 1) {
    nfrom[i] = db.impFromIds[i];
    nto[i] = db.impToIds[i];
  }
  db.impFromIds = nfrom;
  db.impToIds = nto; }
  db.impEdgeCap = nc;
}

export function compilerDbFindModuleIndex(db: CompilerDb, pathPtr: usize, pathLen: i32): i32 {
  if ((db as usize) == 0 || pathPtr == 0 || pathLen <= 0) return -1;
  for (let i: i32 = 0; i < db.modCount; i += 1) {
    unsafe { if (db.modPathLens[i] == pathLen && bytesSliceEqual(db.modPathPtrs[i], pathLen, pathPtr, pathLen)) {
      return i;
    } }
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
    unsafe { let pCopy = alloc((path.len + 1) as usize) as u8*;
    copyBytes(pCopy as usize, path.data as usize, path.len as usize);
    pCopy[path.len] = 0 as u8;
    db.modPathPtrs[idx] = pCopy as usize;
    db.modPathLens[idx] = path.len as i32; }
    db.modCount = idx + 1;
  }
  unsafe { db.modSrcHashes[idx] = srcHash;
  db.modSigHashes[idx] = sigHash; }
  // Sync module entry into WorkspaceIndex when within resource bounds.
  if (idx < 256) {
    let dur = classifyPathDurability(path);
    let fp = (sigHash ^ (sigHash >> (32 as u64))) as i32;
    wsBeginResourceUpdate(db.ws, idx);
    unsafe { wsUpsertSymbol(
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
    ); }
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
    unsafe { if (db.fnFileIds[i] == fileId && db.fnNameHashes[i] == nameHash) {
      db.fnBodyHashes[i] = bodyHash;
      db.fnSigHashes[i] = sigHash;
      return i;
    } }
  }
  let idx = db.fnCount;
  ensureFnCap(db, idx + 1);
  unsafe { db.fnNameHashes[idx] = nameHash;
  db.fnFileIds[idx] = fileId;
  db.fnBodyHashes[idx] = bodyHash;
  db.fnSigHashes[idx] = sigHash; }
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
    unsafe { if (db.fnFileIds[i] == fileId && db.fnNameHashes[i] == nameHash) {
      if ((outBodyHash as usize) != 0) outBodyHash[0] = db.fnBodyHashes[i];
      if ((outSigHash as usize) != 0) outSigHash[0] = db.fnSigHashes[i];
      return true;
    } }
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
    unsafe { if (db.impFromIds[i] == importerFileId && db.impToIds[i] == importedFileId) return; }
  }
  let idx = db.impEdgeCount;
  ensureImpEdgeCap(db, idx + 1);
  unsafe { db.impFromIds[idx] = importerFileId;
  db.impToIds[idx] = importedFileId; }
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
  unsafe { let queue = alloc((n as usize) * 4) as i32*;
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
  } }

  let dirtyCount: i32 = 0;
  for (let i: i32 = 0; i < n; i += 1) {
    unsafe { if (outInvalidated[i] != 0u8) dirtyCount += 1; }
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
  unsafe { let buf = alloc(8) as u64*;
  buf[0] = sigHash;
  let memoIdx = queryBeginCompute(db.qdb, QUERY_KIND_EXPORTED_SIG, keyId);
  if (memoIdx < 0) return -1;
  return queryEndCompute(db.qdb, memoIdx, buf as usize, 8); }
}

export function compilerDbLookupSignature(db: CompilerDb, keyId: i32, outHash: u64*): bool {
  if ((db as usize) == 0) return false;
  let memoIdx = queryCheckMemo(db.qdb, QUERY_KIND_EXPORTED_SIG, keyId);
  if (memoIdx < 0) return false;
  let vLen = queryMemoValLen(db.qdb, memoIdx);
  if (vLen != 8) return false;
  let vPtr = queryMemoValPtr(db.qdb, memoIdx);
  if (vPtr == 0) return false;
  unsafe { outHash[0] = (vPtr as u64*)[0]; }
  return true;
}

export function joinCachePath(base: String, rel: String): String {
  unsafe { let needSlash: isize = 1 if (base.len > 0 && (base.data[base.len - 1] as i32) != '/') else 0;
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
  return String.fromBytes(out, total); }
}

export function ensureDirRecursive(dir: String): bool {
  if (!dir.isValid() || dir.len <= 0) return false;
  let kind = pathKind(dir.data as usize, dir.len as usize);
  if (kind == FileKind.Directory) return true;
  if (kind >= 0) return false;
  let i: isize = 1;
  while (i < dir.len) {
    unsafe { if ((dir.data[i] as i32) == '/') {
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
    } }
    i += 1;
  }
  let rcFinal = makeDirectory(dir.data as usize, dir.len as usize);
  if (rcFinal < 0 && pathKind(dir.data as usize, dir.len as usize) != FileKind.Directory) {
    return false;
  }
  return true;
}

function readLeU32(base: usize): u32 {
  unsafe { let p = base as u8*;
  return (p[0] as u32)
    | ((p[1] as u32) << (8 as u32))
    | ((p[2] as u32) << (16 as u32))
    | ((p[3] as u32) << (24 as u32)); }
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
      unsafe { let dKind = ((buf + pos + (20 as usize)) as u8*)[0] as i32;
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
      } }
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
function readWholeFileBytesOptScratch(path: String, outLen: i32*, useScratch: bool): usize {
  unsafe { outLen[0] = 0; }
  if (!path.isValid() || path.len <= 0) return 0;
  let savedSc = scratchMark();
  let statBuf = scratchAlloc(40);
  let sr = pathStat(path.data as usize, path.len as usize, true, statBuf);
  if (sr != 0) {
    scratchReset(savedSc);
    return 0;
  }
  unsafe { let statArr = statBuf as i64*;
  let fKind = statArr[0] as i32;
  let fSize = statArr[1];
  scratchReset(savedSc);
  if (fKind != FileKind.Regular) return 0;
  if (fSize == (0 as i64)) return 0;
  if (fSize > (CACHE_READ_MAX_BYTES as i64)) return 0;
  if (fSize > (0 as i64) && fSize <= (CACHE_READ_MAX_BYTES as i64)) {
    let want = fSize as usize;
    let buf = scratchAlloc(want + (1 as usize)) if useScratch else alloc(want + (1 as usize));
    let n = readFile(path.data as usize, path.len as usize, buf, want + (1 as usize));
    if (n >= 0) {
      outLen[0] = n;
      return buf;
    }
    if (n != -2) return 0;
  } }
  let cap: usize = CACHE_READ_INIT_BYTES;
  while (cap <= CACHE_READ_MAX_BYTES) {
    let buf = scratchAlloc(cap) if useScratch else alloc(cap);
    let n = readFile(path.data as usize, path.len as usize, buf, cap);
    if (n == -2) {
      cap = cap * (2 as usize);
      continue;
    }
    if (n < 0) return 0;
    unsafe { outLen[0] = n; }
    return buf;
  }
  return 0;
}

function readWholeFileBytes(path: String, outLen: i32*): usize {
  return readWholeFileBytesOptScratch(path, outLen, false);
}

function writeLeU32(base: usize, v: u32): void {
  unsafe { let p = base as u8*;
  p[0] = (v & (0xff as u32)) as u8;
  p[1] = ((v >> (8 as u32)) & (0xff as u32)) as u8;
  p[2] = ((v >> (16 as u32)) & (0xff as u32)) as u8;
  p[3] = ((v >> (24 as u32)) & (0xff as u32)) as u8; }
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
  unsafe { let raw = data as u8*;
  let h: u32 = 0x811c9dc5 as u32;
  for (let i: i32 = 0; i < len; i += 1) {
    h = h ^ (raw[i] as u32);
    h = h * (0x01000193 as u32);
  }
  return h; }
}

// Serializes CompilerDb (per-module + per-function tables + embedded QDB1 snapshot) in QDB2 format.
// Returns total byte length written, or -1 if `maxCap` is insufficient.
export function compilerDbSaveQdb2(db: CompilerDb, outPtr: usize, maxCap: i32): i32 {
  if ((db as usize) == 0 || outPtr == 0 || maxCap < QDB2_HEADER_BYTES + 4) return -1;
  let pos: i32 = QDB2_HEADER_BYTES;

  // Module entries: { srcHash: u64, sigHash: u64, pathLen: u32, pathBytes[pathLen] }
  for (let i: i32 = 0; i < db.modCount; i += 1) {
    unsafe { let pLen = db.modPathLens[i];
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
    } }
  }

  // Function entries: { nameHash: u64, fileId: i32, reserved: i32, bodyHash: u64, sigHash: u64 }
  for (let i: i32 = 0; i < db.fnCount; i += 1) {
    if (32 > maxCap - pos - 4) return -1;
    unsafe { writeLeU64(outPtr + (pos as usize), db.fnNameHashes[i]); }
    pos += 8;
    unsafe { writeLeU32(outPtr + (pos as usize), db.fnFileIds[i] as u32); }
    pos += 4;
    writeLeU32(outPtr + (pos as usize), 0 as u32);
    pos += 4;
    unsafe { writeLeU64(outPtr + (pos as usize), db.fnBodyHashes[i]); }
    pos += 8;
    unsafe { writeLeU64(outPtr + (pos as usize), db.fnSigHashes[i]); }
    pos += 8;
  }

  // Embedded QDB1 snapshot bytes
  let qAvail = maxCap - pos - 4;
  if (qAvail < 40) return -1;
  let qLen = querySaveSnapshot(db.qdb, outPtr + (pos as usize), qAvail);
  if (qLen < 0) return -1;
  pos += qLen;

  // Write QDB2 header (32B: magic, version, flags, modCount, fnCount, qLen, compilerFp:u64)
  writeLeU32(outPtr, QDB2_MAGIC as u32);
  writeLeU32(outPtr + (4 as usize), QDB2_VERSION as u32);
  writeLeU32(outPtr + (8 as usize), 0 as u32);
  writeLeU32(outPtr + (12 as usize), db.modCount as u32);
  writeLeU32(outPtr + (16 as usize), db.fnCount as u32);
  writeLeU32(outPtr + (20 as usize), qLen as u32);
  writeLeU64(outPtr + (24 as usize), getCompilerCacheFingerprint());

  // Trailer checksum (FNV-1a 32-bit over header + tables + QDB1 payload)
  let sum = fnv1a32Bytes(outPtr, pos);
  writeLeU32(outPtr + (pos as usize), sum);
  return pos + 4;
}

// Loads a QDB2 snapshot into `db`, validating magic, version, compiler fingerprint, bounds, and checksum.
// Returns 0 on success, or negative error code on failure.
export function compilerDbLoadQdb2(db: CompilerDb, inPtr: usize, inLen: i32): i32 {
  if ((db as usize) == 0 || inPtr == 0 || inLen < QDB2_HEADER_BYTES + 4) return -1;
  let magic = readLeU32(inPtr) as i32;
  let version = readLeU32(inPtr + (4 as usize)) as i32;
  let _flags = readLeU32(inPtr + (8 as usize));
  let modCount = readLeU32(inPtr + (12 as usize)) as i32;
  let fnCount = readLeU32(inPtr + (16 as usize)) as i32;
  let qLen = readLeU32(inPtr + (20 as usize)) as i32;
  let compilerFp = readLeU64(inPtr + (24 as usize));
  if (magic != QDB2_MAGIC || version != QDB2_VERSION) return -2;
  if (modCount < 0 || fnCount < 0 || qLen < 0) return -3;

  let bodyEnd = inLen - 4;
  let expectedSum = readLeU32(inPtr + (bodyEnd as usize));
  let actualSum = fnv1a32Bytes(inPtr, bodyEnd);
  if (actualSum != expectedSum) return -4;
  if (compilerFp != getCompilerCacheFingerprint()) return -9;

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
    unsafe { let pCopy = alloc((pLen + 1) as usize) as u8*;
    if (pLen > 0) {
      copyBytes(pCopy as usize, inPtr + (pos as usize), pLen as usize);
      pos += pLen;
    }
    pCopy[pLen] = 0 as u8;
    db.modPathPtrs[i] = pCopy as usize;
    db.modPathLens[i] = pLen;
    db.modSrcHashes[i] = srcHash;
    db.modSigHashes[i] = sigHash; }
  }
  db.modCount = modCount;

  // Hydrate function table
  db.fnCount = 0;
  if (fnCount > 0) ensureFnCap(db, fnCount);
  for (let i: i32 = 0; i < fnCount; i += 1) {
    unsafe { db.fnNameHashes[i] = readLeU64(inPtr + (pos as usize));
    db.fnFileIds[i] = readLeU32(inPtr + ((pos + 8) as usize)) as i32;
    db.fnBodyHashes[i] = readLeU64(inPtr + ((pos + 16) as usize));
    db.fnSigHashes[i] = readLeU64(inPtr + ((pos + 24) as usize)); }
    pos += 32;
  }
  db.fnCount = fnCount;
  db.snapshotLoaded = true;
  return 0;
}

export function compilerDbLoadSnapshot(db: CompilerDb, cacheDir: String): bool {
  if ((db as usize) == 0 || !cacheDir.isValid() || cacheDir.len <= 0) return false;
  let snapPath = joinCachePath(cacheDir, "compiler.qdb2");
  unsafe { let lenBox = alloc(4) as i32*;
  let ptr = readWholeFileBytes(snapPath, lenBox);
  if (ptr == 0 || lenBox[0] < QDB2_HEADER_BYTES + 4) return false;
  return compilerDbLoadQdb2(db, ptr, lenBox[0]) == 0; }
}

@alloc(ManualScratch)
export function compilerDbSaveSnapshot(db: CompilerDb, cacheDir: String): bool {
  if ((db as usize) == 0 || !cacheDir.isValid() || cacheDir.len <= 0) return false;
  if (!ensureDirRecursive(cacheDir)) return false;
  queryCompact(db.qdb);
  let snapPath = joinCachePath(cacheDir, "compiler.qdb2");
  let cap: i32 = COMPILER_DB_SNAP_INIT_BYTES;
  while (cap <= COMPILER_DB_SNAP_MAX_BYTES) {
    let scMark = scratchMark();
    let buf = scratchAlloc(cap as usize);
    let n = compilerDbSaveQdb2(db, buf, cap);
    if (n >= 0) {
      let ok = writeFile(snapPath.data as usize, snapPath.len as usize, buf, n as usize) == 0;
      scratchReset(scMark);
      return ok;
    }
    scratchReset(scMark);
    cap = cap * 2;
  }
  return false;
}

function writeMirCacheFile(mirPath: String, encoded: ByteBuffer): bool {
  let fd = openPath(mirPath.data as usize, mirPath.len as usize, OpenFlags.Write | OpenFlags.Create | OpenFlags.Truncate);
  if (fd < 0) return false;
  let hdr = alloc(MCV_HEADER_BYTES as usize);
  writeLeU32(hdr, MCV_MAGIC as u32);
  writeLeU32(hdr + (4 as usize), MCV_VERSION as u32);
  writeLeU64(hdr + (8 as usize), getCompilerCacheFingerprint());
  let wHdr = writeDescriptor(fd, hdr, MCV_HEADER_BYTES as usize);
  let payloadLen = encoded.len as usize;
  let wBody: i32 = 0;
  if (wHdr == MCV_HEADER_BYTES && payloadLen > (0 as usize)) {
    wBody = writeDescriptor(fd, encoded.data as usize, payloadLen);
  }
  closeDescriptor(fd);
  return wHdr == MCV_HEADER_BYTES && (payloadLen == (0 as usize) || (wBody as usize) == payloadLen);
}

function isValidWbcHeader(ptr: usize, totalLen: i32): bool {
  if (ptr == 0 || totalLen < WBC_HEADER_BYTES + 4) return false;
  let magic = readLeU32(ptr) as i32;
  let version = readLeU32(ptr + (4 as usize)) as i32;
  if (magic != WBC_MAGIC || version != WASM_MIR_WBC_VERSION) return false;
  let hdrFp = readLeU64(ptr + (16 as usize));
  return hdrFp == getCompilerCacheFingerprint();
}

@alloc(ManualScratch)
function tryLoadCachedWasmBodiesOptScratch(
  cacheDir: String,
  keyHex: String,
  outLen: i32*,
  useScratch: bool
): usize {
  unsafe { outLen[0] = 0; }
  if (!cacheDir.isValid() || cacheDir.len <= 0 || keyHex.len <= 0) return 0;
  let wasmDir = joinCachePath(cacheDir, "wasm");
  let nameBuf = new ByteBuffer(keyHex.len + 8);
  nameBuf.writeView(keyHex);
  nameBuf.writeString(".wbc" as u8*);
  let wbcPath = joinCachePath(wasmDir, nameBuf.toView());
  let ptr = readWholeFileBytesOptScratch(wbcPath, outLen, useScratch);
  if (ptr == 0) return 0;
  unsafe { if (!isValidWbcHeader(ptr, outLen[0])) {
    outLen[0] = 0;
    return 0;
  } }
  return ptr;
}

export function tryLoadCachedWasmBodies(cacheDir: String, keyHex: String, outLen: i32*): usize {
  return tryLoadCachedWasmBodiesOptScratch(cacheDir, keyHex, outLen, false);
}

@alloc(ManualScratch)
export function tryLoadCachedWasmBodiesScratch(cacheDir: String, keyHex: String, outLen: i32*): usize {
  return tryLoadCachedWasmBodiesOptScratch(cacheDir, keyHex, outLen, true);
}

export function saveCachedWasmBodies(
  cacheDir: String,
  keyHex: String,
  dataPtr: usize,
  dataLen: i32
): bool {
  if (!cacheDir.isValid() || cacheDir.len <= 0 || keyHex.len <= 0 || dataPtr == 0 || dataLen <= 0) {
    return false;
  }
  let wasmDir = joinCachePath(cacheDir, "wasm");
  if (!ensureDirRecursive(wasmDir)) return false;
  let nameBuf = new ByteBuffer(keyHex.len + 8);
  nameBuf.writeView(keyHex);
  nameBuf.writeString(".wbc" as u8*);
  let wbcPath = joinCachePath(wasmDir, nameBuf.toView());
  return writeFile(wbcPath.data as usize, wbcPath.len as usize, dataPtr, dataLen as usize) == 0;
}

function unwrapMirCachePayload(ptr: usize, totalLen: i32, outPayloadLen: i32*): usize {
  if (ptr == 0 || totalLen <= MCV_HEADER_BYTES) return 0;
  let magic = readLeU32(ptr) as i32;
  let version = readLeU32(ptr + (4 as usize)) as i32;
  if (magic != MCV_MAGIC || version != MCV_VERSION) return 0;
  let hdrFp = readLeU64(ptr + (8 as usize));
  if (hdrFp != getCompilerCacheFingerprint()) return 0;
  unsafe { outPayloadLen[0] = totalLen - MCV_HEADER_BYTES; }
  return ptr + (MCV_HEADER_BYTES as usize);
}

export function tryLoadCachedMir(cacheDir: String, keyHex: String): MirModule? {
  if (!cacheDir.isValid() || cacheDir.len <= 0 || keyHex.len <= 0) return null;
  let mirDir = joinCachePath(cacheDir, "mir");
  let nameBuf = new ByteBuffer(keyHex.len + 8);
  nameBuf.writeView(keyHex);
  nameBuf.writeString(".mirb" as u8*);
  let mirPath = joinCachePath(mirDir, nameBuf.toView());
  unsafe { let lenBox = alloc(4) as i32*;
  let ptr = readWholeFileBytes(mirPath, lenBox);
  if (ptr == 0 || lenBox[0] <= 0) return null;
  let payloadLenBox = alloc(4) as i32*;
  let payloadPtr = unwrapMirCachePayload(ptr, lenBox[0], payloadLenBox);
  if (payloadPtr == 0 || payloadLenBox[0] <= 0) return null;
  return decodeMirModule(payloadPtr, payloadLenBox[0], null); }
}

@alloc(ManualScratch)
function tryLoadCachedMirIndexOptScratch(
  cacheDir: String,
  keyHex: String,
  useScratch: bool
): MirModuleIndex? {
  if (!cacheDir.isValid() || cacheDir.len <= 0 || keyHex.len <= 0) return null;
  let mirDir = joinCachePath(cacheDir, "mir");
  let nameBuf = new ByteBuffer(keyHex.len + 8);
  nameBuf.writeView(keyHex);
  nameBuf.writeString(".mirb" as u8*);
  let mirPath = joinCachePath(mirDir, nameBuf.toView());
  unsafe { let lenBox = alloc(4) as i32*;
  let ptr = readWholeFileBytesOptScratch(mirPath, lenBox, useScratch);
  if (ptr == 0 || lenBox[0] <= 0) return null;
  let payloadLenBox = alloc(4) as i32*;
  let payloadPtr = unwrapMirCachePayload(ptr, lenBox[0], payloadLenBox);
  if (payloadPtr == 0 || payloadLenBox[0] <= 0) return null;
  return decodeMirModuleIndex(payloadPtr, payloadLenBox[0], null); }
}

export function tryLoadCachedMirIndex(cacheDir: String, keyHex: String): MirModuleIndex? {
  return tryLoadCachedMirIndexOptScratch(cacheDir, keyHex, false);
}

@alloc(ManualScratch)
export function tryLoadCachedMirIndexScratch(cacheDir: String, keyHex: String): MirModuleIndex? {
  return tryLoadCachedMirIndexOptScratch(cacheDir, keyHex, true);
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
  return writeMirCacheFile(mirPath, encoded);
}

@alloc(ManualScratch)
function newQdScratchBufPool1(cap: isize): ByteBuffer {
  let b = new ByteBuffer(1);
  b.initWithPool(cap, 2);
  return b;
}

function qdWriteBytesBlob(buf: ByteBuffer, ptr: usize, len: i32): void {
  let n = len if (len > 0 && ptr != 0) else 0;
  buf.writeU32(n);
  if (n > 0) {
    unsafe { buf.writeBytes(ptr as u8*, n as isize); }
  }
}

function qdWriteI64(buf: ByteBuffer, v: i64): void {
  let lo = (v & (0xffffffff as i64)) as i32;
  let hi = ((v >> (32 as i64)) & (0xffffffff as i64)) as i32;
  buf.writeU32(lo);
  buf.writeU32(hi);
}

function encodeMirTablesToBuf(buf: ByteBuffer, mod: MirModule): void {
  // Types
  let tc = mod.tyCount;
  buf.writeU32(tc);
  if (tc > 0) {
    unsafe {
      buf.writeBytes(mod.tyKind as u8*, (tc as isize) * 4);
      buf.writeBytes(mod.tyBits as u8*, (tc as isize) * 4);
      buf.writeBytes(mod.tyElem as u8*, (tc as isize) * 4);
      buf.writeBytes(mod.tyLenOrRank as u8*, (tc as isize) * 4);
      buf.writeBytes(mod.tyAddrSpace as u8*, (tc as isize) * 4);
      buf.writeBytes(mod.tyExtraStart as u8*, (tc as isize) * 4);
      buf.writeBytes(mod.tyExtraCount as u8*, (tc as isize) * 4);
    }
  }
  let tex = mod.tyExtraUsed;
  buf.writeU32(tex);
  if (tex > 0) {
    unsafe { buf.writeBytes(mod.tyExtra as u8*, (tex as isize) * 4); }
  }

  // Structs
  let sc = mod.structCount;
  buf.writeU32(sc);
  for (let i: i32 = 0; i < sc; i += 1) {
    unsafe {
      qdWriteBytesBlob(buf, mod.structNamePtr[i], mod.structNameLen[i]);
      buf.writeU32(mod.structSize[i]);
      buf.writeU32(mod.structAlign[i]);
      buf.writeU32(mod.structRepr[i]);
      buf.writeByte(mod.structIsValue[i] as i32);
      buf.writeByte(mod.structIsManaged[i] as i32);
      buf.writeU32(mod.structFieldStart[i]);
      buf.writeU32(mod.structFieldCount[i]);
    }
  }

  // Struct fields
  let fc = mod.fieldCount;
  buf.writeU32(fc);
  for (let i: i32 = 0; i < fc; i += 1) {
    unsafe {
      qdWriteBytesBlob(buf, mod.fieldNamePtr[i], mod.fieldNameLen[i]);
      buf.writeU32(mod.fieldTy[i]);
      buf.writeU32(mod.fieldOffset[i]);
      buf.writeU32(mod.fieldSize[i]);
    }
  }

  // Globals
  let gc = mod.globalCount;
  buf.writeU32(gc);
  for (let i: i32 = 0; i < gc; i += 1) {
    unsafe {
      qdWriteBytesBlob(buf, mod.globalNamePtr[i], mod.globalNameLen[i]);
      buf.writeU32(mod.globalTy[i]);
      buf.writeByte(mod.globalInitKind[i] as i32);
      qdWriteI64(buf, mod.globalInitBits[i]);
      buf.writeByte(mod.globalAddrSpace[i] as i32);
      buf.writeByte(mod.globalLinkage[i] as i32);
      buf.writeByte(mod.globalIsConst[i] as i32);
    }
  }

  // Strings
  buf.writeU32(mod.dataLen);
  let stc = mod.strCount;
  buf.writeU32(stc);
  for (let i: i32 = 0; i < stc; i += 1) {
    unsafe {
      buf.writeU32(mod.strOffset[i]);
      qdWriteBytesBlob(buf, mod.strPtr[i], mod.strLen[i]);
    }
  }

  // Certs
  let cc = mod.certCount;
  buf.writeU32(cc);
  if (cc > 0) {
    unsafe {
      buf.writeBytes(mod.certKind, cc as isize);
      buf.writeBytes(mod.certValid, cc as isize);
      buf.writeBytes(mod.certLocId as u8*, (cc as isize) * 4);
    }
  }

  // Locs
  let lc = mod.locCount;
  buf.writeU32(lc);
  if (lc > 0) {
    unsafe {
      buf.writeBytes(mod.locFileId as u8*, (lc as isize) * 4);
      buf.writeBytes(mod.locLine as u8*, (lc as isize) * 4);
      buf.writeBytes(mod.locCol as u8*, (lc as isize) * 4);
      buf.writeBytes(mod.locInlinedFrom as u8*, (lc as isize) * 4);
    }
  }
}

// Saves an MCV1+MIRB2 cache file using zero-copy reuse of raw MIFN chunks from `prevIdx`
// for all functions marked in `splicedMask`. Allocates the final serialization buffer in
// scratch memory at the exact byte size (zero ByteBuffer doubling, zero permanent arena growth).
// Produces output 100% bit-for-bit identical to `writeMirCacheFile(encodeMirModuleWithHashes(...))`.
@alloc(ManualScratch)
export function saveCachedMirIncremental(
  cacheDir: String,
  keyHex: String,
  mod: MirModule,
  fnBodyHashes: u64*,
  fnHashCount: i32,
  prevIdx: MirModuleIndex?,
  splicedMask: u8*,
  splicedCount: i32
): bool {
  if (!cacheDir.isValid() || cacheDir.len <= 0 || keyHex.len <= 0) return false;
  if (prevIdx == null) {
    return saveCachedMirWithHashes(cacheDir, keyHex, mod, fnBodyHashes, fnHashCount);
  }
  let pIdx = prevIdx;
  let mirDir = joinCachePath(cacheDir, "mir");
  if (!ensureDirRecursive(mirDir)) return false;

  let p1Mark = scratchMarkPool(1);
  let tblBuf = newQdScratchBufPool1(16384);
  encodeMirTablesToBuf(tblBuf, mod);
  let fnc = mod.fnCount;

  let freshBuf = newQdScratchBufPool1(8192);
  let hasMask = (splicedMask as usize) != 0 && splicedCount > 0;
  let hasHashes = (fnBodyHashes as usize) != 0 && fnHashCount > 0;
  let sumFnLens: i32 = 0;
  let overflow = false;

  unsafe {
    let srcPtrs = scratchAllocPool(1, ((fnc + 1) as usize) * sizeof(usize)) as usize*;
    let freshOffs = scratchAllocPool(1, ((fnc + 1) as usize) * 4) as i32*;
    let fnLens = scratchAllocPool(1, ((fnc + 1) as usize) * 4) as i32*;
    for (let fi: i32 = 0; fi < fnc; fi += 1) {
      let reused = false;
      if (hasMask && fi < splicedCount && splicedMask[fi] != 0u8 && fi < pIdx.fnCount) {
        let pOff = pIdx.fnOffsets[fi] as i32;
        let pLen = pIdx.fnLengths[fi] as i32;
        if (pOff >= 0 && pLen >= 8 && pOff <= pIdx.dataLen && pLen <= pIdx.dataLen - pOff) {
          let chunkPtr = pIdx.dataPtr + (pOff as usize);
          let fMagic = readLeU32(chunkPtr) as i32;
          let fBodyLen = readLeU32(chunkPtr + (4 as usize)) as i32;
          if (fMagic == MIRB_FN_MAGIC && fBodyLen == pLen - 8) {
            if (pLen > 0x7fffffff - sumFnLens) { overflow = true; break; }
            srcPtrs[fi] = chunkPtr;
            freshOffs[fi] = -1;
            fnLens[fi] = pLen;
            sumFnLens += pLen;
            reused = true;
          }
        }
      }
      if (!reused) {
        let fStart = freshBuf.len as i32;
        encodeMirFunc(freshBuf, mod, mod.getFunc(fi));
        let fLen = (freshBuf.len as i32) - fStart;
        if (fLen < 0 || fLen > 0x7fffffff - sumFnLens) { overflow = true; break; }
        srcPtrs[fi] = 0;
        freshOffs[fi] = fStart;
        fnLens[fi] = fLen;
        sumFnLens += fLen;
      }
    }

    let tblLen = tblBuf.len as i32;
    let fnIdxBytes = 4 + fnc * 16;
    if (overflow || tblLen < 0 || fnIdxBytes < 4 || tblLen > 0x7fffffff - fnIdxBytes || sumFnLens > 0x7fffffff - (tblLen + fnIdxBytes) - MIRB_HEADER_BYTES - MCV_HEADER_BYTES) {
      scratchResetPool(1, p1Mark);
      return saveCachedMirWithHashes(cacheDir, keyHex, mod, fnBodyHashes, fnHashCount);
    }

    let mirbPayloadLen = tblLen + fnIdxBytes + sumFnLens;
    let mirbTotalLen = MIRB_HEADER_BYTES + mirbPayloadLen;
    let fileTotalLen = MCV_HEADER_BYTES + mirbTotalLen;

    let scMark = scratchMark();
    let fileBuf = scratchAlloc(fileTotalLen as usize);

    // MCV1 header
    writeLeU32(fileBuf, MCV_MAGIC as u32);
    writeLeU32(fileBuf + (4 as usize), MCV_VERSION as u32);
    writeLeU64(fileBuf + (8 as usize), getCompilerCacheFingerprint());

    // MIRB2 header
    let mirbBase = fileBuf + (MCV_HEADER_BYTES as usize);
    writeLeU32(mirbBase, MIRB_MAGIC as u32);
    writeLeU32(mirbBase + (4 as usize), MIRB_VERSION as u32);
    writeLeU32(mirbBase + (8 as usize), MIRB_FLAG_HAS_FN_INDEX as u32);
    writeLeU32(mirbBase + (12 as usize), mirbPayloadLen as u32);
    writeLeU32(mirbBase + (16 as usize), 0 as u32);

    // Module tables
    let pos: i32 = MIRB_HEADER_BYTES;
    if (tblLen > 0) {
      copyBytes(mirbBase + (pos as usize), tblBuf.data as usize, tblLen as usize);
      pos += tblLen;
    }

    // Function index table (fnCount, hashes[], offsets[], lengths[])
    writeLeU32(mirbBase + (pos as usize), fnc as u32);
    pos += 4;
    for (let fi: i32 = 0; fi < fnc; fi += 1) {
      let hv: u64 = fnBodyHashes[fi] if (hasHashes && fi < fnHashCount) else (0 as u64);
      writeLeU64(mirbBase + (pos as usize), hv);
      pos += 8;
    }
    let offTblPos = pos;
    pos += fnc * 4;
    let lenTblPos = pos;
    pos += fnc * 4;

    // Function payloads
    let freshBase = freshBuf.data as usize;
    for (let fi: i32 = 0; fi < fnc; fi += 1) {
      let flen = fnLens[fi];
      writeLeU32(mirbBase + ((offTblPos + fi * 4) as usize), pos as u32);
      writeLeU32(mirbBase + ((lenTblPos + fi * 4) as usize), flen as u32);
      if (flen > 0) {
        let src = srcPtrs[fi] if srcPtrs[fi] != 0 else (freshBase + (freshOffs[fi] as usize));
        copyBytes(mirbBase + (pos as usize), src, flen as usize);
        pos += flen;
      }
    }

    // MIRB2 checksum over payload after 20-byte header
    let checksum = fnv1a32Bytes(mirbBase + (MIRB_HEADER_BYTES as usize), mirbPayloadLen);
    writeLeU32(mirbBase + (16 as usize), checksum);

    let nameBuf = newQdScratchBufPool1(keyHex.len + 8);
    nameBuf.writeView(keyHex);
    nameBuf.writeString(".mirb" as u8*);
    let mirPath = joinCachePath(mirDir, nameBuf.toView());
    let ok = writeFile(mirPath.data as usize, mirPath.len as usize, fileBuf, fileTotalLen as usize) == 0;

    scratchReset(scMark);
    scratchResetPool(1, p1Mark);
    return ok;
  }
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
  return writeMirCacheFile(mirPath, encoded);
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
  unsafe { let lenBox = alloc(4) as i32*;
  let ptr = readWholeFileBytes(depsPath, lenBox);
  if (ptr == 0 || lenBox[0] < 17) return empty;
  let data = ptr as u8*;
  let pos: i32 = 0;
  while (pos < lenBox[0] && (data[pos] as i32) != 10) pos += 1;
  if (pos != 16) return empty;
  return String.fromBytes(data, 16); }
}

// Controls whether `verifyDepsManifest` accepts normalized (comment/whitespace-insensitive)
// source hash matches when the 3-column `<rawHex> <normHex> <path>` manifest format is present.
// Defaults to `true` (call `setDepsUseNormalized(false)` when debug line info is emitted).
let gDepsUseNormalized: bool = true;

export function setDepsUseNormalized(enabled: bool): void {
  gDepsUseNormalized = enabled;
}

export function getDepsUseNormalized(): bool {
  return gDepsUseNormalized;
}

// Scalar 4-slot table mapping loaded `prevMod` pointers to their MIRB2 `fnBodyHashes`.
// Stored as scalar globals (zero arena allocation for the table itself) so it stays
// safe across `arenaInit()` boundaries in tests.
let gPmMod0: usize = 0;
let gPmHashes0: usize = 0;
let gPmCount0: i32 = 0;
let gPmMod1: usize = 0;
let gPmHashes1: usize = 0;
let gPmCount1: i32 = 0;
let gPmMod2: usize = 0;
let gPmHashes2: usize = 0;
let gPmCount2: i32 = 0;
let gPmMod3: usize = 0;
let gPmHashes3: usize = 0;
let gPmCount3: i32 = 0;
let gPmNextSlot: i32 = 0;

export function registerMirFnBodyHashes(mod: MirModule, fnBodyHashes: u64*, fnHashCount: i32): void {
  if ((mod as usize) == 0 || (fnBodyHashes as usize) == 0 || fnHashCount <= 0) return;
  let mp = mod as usize;
  let hp = fnBodyHashes as usize;
  if (gPmMod0 == mp) { gPmHashes0 = hp; gPmCount0 = fnHashCount; return; }
  if (gPmMod1 == mp) { gPmHashes1 = hp; gPmCount1 = fnHashCount; return; }
  if (gPmMod2 == mp) { gPmHashes2 = hp; gPmCount2 = fnHashCount; return; }
  if (gPmMod3 == mp) { gPmHashes3 = hp; gPmCount3 = fnHashCount; return; }
  let slot = gPmNextSlot & 3;
  gPmNextSlot = (slot + 1) & 3;
  if (slot == 0) { gPmMod0 = mp; gPmHashes0 = hp; gPmCount0 = fnHashCount; }
  else if (slot == 1) { gPmMod1 = mp; gPmHashes1 = hp; gPmCount1 = fnHashCount; }
  else if (slot == 2) { gPmMod2 = mp; gPmHashes2 = hp; gPmCount2 = fnHashCount; }
  else { gPmMod3 = mp; gPmHashes3 = hp; gPmCount3 = fnHashCount; }
}

export function clearMirFnBodyHashes(): void {
  gPmMod0 = 0; gPmHashes0 = 0; gPmCount0 = 0;
  gPmMod1 = 0; gPmHashes1 = 0; gPmCount1 = 0;
  gPmMod2 = 0; gPmHashes2 = 0; gPmCount2 = 0;
  gPmMod3 = 0; gPmHashes3 = 0; gPmCount3 = 0;
  gPmNextSlot = 0;
}

function lookupMirFnBodyHashes(mod: MirModule, outCount: i32*): u64* {
  let mp = mod as usize;
  unsafe { if (gPmMod0 == mp) { outCount[0] = gPmCount0; return gPmHashes0 as u64*; }
  if (gPmMod1 == mp) { outCount[0] = gPmCount1; return gPmHashes1 as u64*; }
  if (gPmMod2 == mp) { outCount[0] = gPmCount2; return gPmHashes2 as u64*; }
  if (gPmMod3 == mp) { outCount[0] = gPmCount3; return gPmHashes3 as u64*; }
  outCount[0] = 0;
  return 0 as u64*; }
}

function isLowerHex16(data: u8*, start: i32): bool {
  unsafe { for (let i: i32 = 0; i < 16; i += 1) {
    let c = data[start + i] as i32;
    let isDigit = c >= 48 && c <= 57;
    let isHex = c >= 97 && c <= 102;
    if (!isDigit && !isHex) return false;
  } }
  return true;
}

function mirModuleTablesCompatForSplice(newMod: MirModule, prevMod: MirModule): bool {
  if (prevMod.tyCount < newMod.tyCount || prevMod.tyExtraUsed < newMod.tyExtraUsed) return false;
  for (let i: i32 = 0; i < newMod.tyCount; i += 1) {
    unsafe { if (
      newMod.tyKind[i] != prevMod.tyKind[i] ||
      newMod.tyBits[i] != prevMod.tyBits[i] ||
      newMod.tyElem[i] != prevMod.tyElem[i] ||
      newMod.tyLenOrRank[i] != prevMod.tyLenOrRank[i] ||
      newMod.tyAddrSpace[i] != prevMod.tyAddrSpace[i] ||
      newMod.tyExtraStart[i] != prevMod.tyExtraStart[i] ||
      newMod.tyExtraCount[i] != prevMod.tyExtraCount[i]
    ) {
      return false;
    } }
  }
  for (let i: i32 = 0; i < newMod.tyExtraUsed; i += 1) {
    unsafe { if (newMod.tyExtra[i] != prevMod.tyExtra[i]) return false; }
  }
  if (newMod.structCount != prevMod.structCount || newMod.fieldCount != prevMod.fieldCount) {
    return false;
  }
  for (let i: i32 = 0; i < newMod.structCount; i += 1) {
    unsafe { if (
      newMod.structSize[i] != prevMod.structSize[i] ||
      newMod.structAlign[i] != prevMod.structAlign[i] ||
      newMod.structRepr[i] != prevMod.structRepr[i] ||
      newMod.structIsValue[i] != prevMod.structIsValue[i] ||
      newMod.structIsManaged[i] != prevMod.structIsManaged[i] ||
      newMod.structFieldStart[i] != prevMod.structFieldStart[i] ||
      newMod.structFieldCount[i] != prevMod.structFieldCount[i] ||
      newMod.structNameLen[i] != prevMod.structNameLen[i] ||
      (newMod.structNameLen[i] > 0 && !bytesSliceEqual(newMod.structNamePtr[i], newMod.structNameLen[i], prevMod.structNamePtr[i], prevMod.structNameLen[i]))
    ) {
      return false;
    } }
  }
  for (let i: i32 = 0; i < newMod.fieldCount; i += 1) {
    unsafe { if (
      newMod.fieldTy[i] != prevMod.fieldTy[i] ||
      newMod.fieldOffset[i] != prevMod.fieldOffset[i] ||
      newMod.fieldSize[i] != prevMod.fieldSize[i]
    ) {
      return false;
    } }
  }
  if (newMod.globalCount != prevMod.globalCount) return false;
  for (let i: i32 = 0; i < newMod.globalCount; i += 1) {
    unsafe { if (
      newMod.globalTy[i] != prevMod.globalTy[i] ||
      newMod.globalInitKind[i] != prevMod.globalInitKind[i] ||
      newMod.globalInitBits[i] != prevMod.globalInitBits[i] ||
      newMod.globalIsConst[i] != prevMod.globalIsConst[i] ||
      newMod.globalNameLen[i] != prevMod.globalNameLen[i] ||
      (newMod.globalNameLen[i] > 0 && !bytesSliceEqual(newMod.globalNamePtr[i], newMod.globalNameLen[i], prevMod.globalNamePtr[i], prevMod.globalNameLen[i]))
    ) {
      return false;
    } }
  }
  if (newMod.strCount != prevMod.strCount || newMod.dataLen != prevMod.dataLen) return false;
  for (let i: i32 = 0; i < newMod.strCount; i += 1) {
    unsafe { if (
      newMod.strOffset[i] != prevMod.strOffset[i] ||
      newMod.strLen[i] != prevMod.strLen[i] ||
      (newMod.strLen[i] > 0 && !bytesSliceEqual(newMod.strPtr[i], newMod.strLen[i], prevMod.strPtr[i], prevMod.strLen[i]))
    ) {
      return false;
    } }
  }
  return true;
}

function mirFuncSigMatchesForSplice(a: MirFunc, b: MirFunc): bool {
  if (
    a.sigTy != b.sigTy ||
    a.retTy != b.retTy ||
    a.linkage != b.linkage ||
    a.cc != b.cc ||
    a.paramCount != b.paramCount ||
    a.nameLen != b.nameLen
  ) {
    return false;
  }
  if (a.nameLen <= 0) return true;
  if (computeContentHash64(a.namePtr, a.nameLen) != computeContentHash64(b.namePtr, b.nameLen)) {
    return false;
  }
  return bytesSliceEqual(a.namePtr, a.nameLen, b.namePtr, b.nameLen);
}

function mirFuncCallsCompatForSplice(prevFn: MirFunc, prevMod: MirModule, newMod: MirModule): bool {
  for (let ii: i32 = 0; ii < prevFn.instCount; ii += 1) {
    unsafe { if ((prevFn.instOp[ii] as i32) == MIR_OP_CALL) {
      let calleeIdx = prevFn.instExtra[ii];
      if (calleeIdx < 0 || calleeIdx >= prevMod.fnCount || calleeIdx >= newMod.fnCount) {
        return false;
      }
      if (!mirFuncSigMatchesForSplice(prevMod.getFunc(calleeIdx), newMod.getFunc(calleeIdx))) {
        return false;
      }
    } }
  }
  return true;
}

// Loads the last cached `.mirb` referenced by `entryKeyHex.deps` without verifying
// source hashes, registering its MIRB2 per-function body hashes for `spliceUnchangedMirFuncs`.
export function tryLoadPreviousMirForSplice(cacheDir: String, entryKeyHex: String): MirModule? {
  let prevKey = readDepsManifestMirKey(cacheDir, entryKeyHex);
  if (prevKey.len != 16) return null;
  let idxOpt = tryLoadCachedMirIndex(cacheDir, prevKey);
  if (idxOpt == null) return null;
  let idx = idxOpt;
  let mod = idx.mod;
  let fnc = idx.fnCount;
  for (let fi: i32 = 0; fi < fnc; fi += 1) {
    let fnOpt = decodeMirFuncByIndex(idx, fi, null);
    if (fnOpt == null) return null;
    mod.addFunc(fnOpt);
  }
  registerMirFnBodyHashes(mod, idx.fnBodyHashes, fnc);
  return mod;
}

// Splices unchanged pre-optimized `MirFunc` bodies from `prevMod` into `newMod` when
// module layout tables, function nameHash/name, signature, bodyHash, loc bounds, and
// direct call targets all match safely. Writes `outSplicedMask[i] = 1` for reused
// functions and returns the total number of functions spliced.
export function spliceUnchangedMirFuncsWithPrevHashes(
  prevMod: MirModule,
  prevFnHashes: u64*,
  prevFnCount: i32,
  newMod: MirModule,
  newFnHashes: u64*,
  newFnCount: i32,
  outSplicedMask: u8*
): i32 {
  if ((newMod as usize) == 0) return 0;
  if ((outSplicedMask as usize) != 0) {
    for (let i: i32 = 0; i < newMod.fnCount; i += 1) {
      unsafe { outSplicedMask[i] = 0u8; }
    }
  }
  if ((prevMod as usize) == 0 || (prevFnHashes as usize) == 0 || (newFnHashes as usize) == 0) return 0;
  if (prevFnCount <= 0 || newFnCount <= 0 || prevMod.fnCount <= 0 || newMod.fnCount <= 0) return 0;
  if (!mirModuleTablesCompatForSplice(newMod, prevMod)) return 0;

  let spliced: i32 = 0;
  let limit = newMod.fnCount;
  if (prevMod.fnCount < limit) limit = prevMod.fnCount;
  if (prevFnCount < limit) limit = prevFnCount;
  if (newFnCount < limit) limit = newFnCount;

  for (let i: i32 = 0; i < limit; i += 1) {
    unsafe { let prevHash = prevFnHashes[i];
    let newHash = newFnHashes[i];
    if (prevHash == (0 as u64) || newHash == (0 as u64) || prevHash != newHash) continue; }
    let prevFn = prevMod.getFunc(i);
    let newFn = newMod.getFunc(i);
    if (prevFn.blkCount <= 0) continue;
    if (prevFn.hasInstLocs != 0 && prevMod.locCount > newMod.locCount) continue;
    if (!mirFuncSigMatchesForSplice(prevFn, newFn)) continue;
    if (!mirFuncCallsCompatForSplice(prevFn, prevMod, newMod)) continue;

    prevFn.id = i;
    unsafe { newMod.fnPtrs[i] = prevFn as usize;
    if ((outSplicedMask as usize) != 0) outSplicedMask[i] = 1u8; }
    spliced += 1;
  }

  if (spliced > 0 && prevMod.tyCount > newMod.tyCount) {
    newMod.tyKind = prevMod.tyKind;
    newMod.tyBits = prevMod.tyBits;
    newMod.tyElem = prevMod.tyElem;
    newMod.tyLenOrRank = prevMod.tyLenOrRank;
    newMod.tyAddrSpace = prevMod.tyAddrSpace;
    newMod.tyExtraStart = prevMod.tyExtraStart;
    newMod.tyExtraCount = prevMod.tyExtraCount;
    newMod.tyCount = prevMod.tyCount;
    newMod.tyCap = prevMod.tyCap;
    newMod.tyExtra = prevMod.tyExtra;
    newMod.tyExtraUsed = prevMod.tyExtraUsed;
    newMod.tyExtraCap = prevMod.tyExtraCap;
  }
  return spliced;
}

export function spliceUnchangedMirFuncs(
  prevMod: MirModule,
  newMod: MirModule,
  newFnHashes: u64*,
  newFnCount: i32,
  outSplicedMask: u8*
): i32 {
  if ((prevMod as usize) == 0 || (newMod as usize) == 0) {
    if ((newMod as usize) != 0 && (outSplicedMask as usize) != 0) {
      for (let i: i32 = 0; i < newMod.fnCount; i += 1) {
        unsafe { outSplicedMask[i] = 0u8; }
      }
    }
    return 0;
  }
  unsafe { let countBox = alloc(4) as i32*;
  let prevHashes = lookupMirFnBodyHashes(prevMod, countBox);
  return spliceUnchangedMirFuncsWithPrevHashes(
    prevMod,
    prevHashes,
    countBox[0],
    newMod,
    newFnHashes,
    newFnCount,
    outSplicedMask
  ); }
}

// Writes a dependency manifest for `entryKeyHex` with optional precomputed normalized
// source hashes (3-column `<rawHex> <normHex> <path>`). When `modNormHashes` is null,
// computes normalized hashes by reading readable regular files on disk and falls back
// to legacy 2-column `<rawHex> <path>` for unreadable paths.
export function saveDepsManifestWithNorm(
  cacheDir: String,
  entryKeyHex: String,
  mirKeyHex: String,
  sigHashHex: String,
  modCount: i32,
  modPathPtrs: usize*,
  modPathLens: i32*,
  modHashes: u64*,
  modNormHashes: u64*
): bool {
  if (!cacheDir.isValid() || cacheDir.len <= 0 || entryKeyHex.len <= 0) return false;
  let depsDir = joinCachePath(cacheDir, "deps");
  if (!ensureDirRecursive(depsDir)) return false;
  let out = new ByteBuffer(1024);
  out.writeView(mirKeyHex);
  out.writeByte(10);
  out.writeView(sigHashHex);
  out.writeByte(10);
  let hasNormArr = (modNormHashes as usize) != 0;
  unsafe { let fileLenBox = alloc(4) as i32*;
  for (let i: i32 = 0; i < modCount; i += 1) {
    let hHex = formatHash64Hex(modHashes[i]);
    out.writeView(hHex);
    out.writeByte(32);
    if (hasNormArr) {
      let nHex = formatHash64Hex(modNormHashes[i]);
      out.writeView(nHex);
      out.writeByte(32);
    } else {
      let modPath = String.new(modPathPtrs[i], modPathLens[i] as isize);
      let fPtr = readWholeFileBytes(modPath, fileLenBox);
      if (fPtr != 0 || (fileLenBox[0] == 0 && pathKind(modPath.data as usize, modPath.len as usize) == FileKind.Regular)) {
        let normHash = computeNormalizedContentHash64(fPtr, fileLenBox[0]);
        let nHex = formatHash64Hex(normHash);
        out.writeView(nHex);
        out.writeByte(32);
      }
    }
    out.writeBytes(modPathPtrs[i] as u8*, modPathLens[i] as isize);
    out.writeByte(10);
  } }
  let nameBuf = new ByteBuffer(entryKeyHex.len + 8);
  nameBuf.writeView(entryKeyHex);
  nameBuf.writeString(".deps" as u8*);
  let depsPath = joinCachePath(depsDir, nameBuf.toView());
  return writeFile(depsPath.data as usize, depsPath.len as usize, out.data as usize, out.len as usize) == 0;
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
  return saveDepsManifestWithNorm(
    cacheDir,
    entryKeyHex,
    mirKeyHex,
    sigHashHex,
    modCount,
    modPathPtrs,
    modPathLens,
    modHashes,
    0 as u64*
  );
}

// Checks whether the dependency manifest for `entryKeyHex` exists and every
// referenced source file still matches its recorded 64-bit raw hash — or, when
// `useNormalized` is true and the manifest entry includes a normalized hash column
// (`<rawHex> <normHex> <path>`), matches the comment/whitespace-normalized hash.
// Backward-compatible with legacy 2-column `<rawHex> <path>` manifests.
// Returns the matching `mirKeyHex` on hit, or empty `String` on miss.
export function verifyDepsManifestNormalized(
  cacheDir: String,
  entryKeyHex: String,
  useNormalized: bool
): String {
  let empty = String.new(0, 0);
  if (!cacheDir.isValid() || cacheDir.len <= 0 || entryKeyHex.len <= 0) return empty;
  let depsDir = joinCachePath(cacheDir, "deps");
  let nameBuf = new ByteBuffer(entryKeyHex.len + 8);
  nameBuf.writeView(entryKeyHex);
  nameBuf.writeString(".deps" as u8*);
  let depsPath = joinCachePath(depsDir, nameBuf.toView());
  unsafe { let lenBox = alloc(4) as i32*;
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
    // Expect: <16 hex> <path>  OR  <16 hex> <16 hex> <path>
    if (lineLen < 18 || (data[lineStart + 16] as i32) != 32) return empty;
    let expectedRawHex = String.fromBytes((ptr + (lineStart as usize)) as u8*, 16);
    let hasNorm = lineLen >= 35 && (data[lineStart + 33] as i32) == 32 && isLowerHex16(data, lineStart + 17);
    let expectedNormHex = empty;
    let pathRel: i32 = 17;
    if (hasNorm) {
      expectedNormHex = String.fromBytes((ptr + ((lineStart + 17) as usize)) as u8*, 16);
      pathRel = 34;
    }
    let pathLen = lineLen - pathRel;
    let pathBuf = alloc((pathLen + 1) as usize) as u8*;
    for (let k: i32 = 0; k < pathLen; k += 1) {
      pathBuf[k] = data[lineStart + pathRel + k];
    }
    pathBuf[pathLen] = 0 as u8;
    let modPath = String.fromBytes(pathBuf, pathLen as isize);
    let fPtr = readWholeFileBytes(modPath, fileLenBox);
    if (fPtr == 0 && fileLenBox[0] == 0) {
      if (pathKind(modPath.data as usize, modPath.len as usize) != FileKind.Regular) return empty;
    }
    let actualRawHash = computeContentHash64(fPtr, fileLenBox[0]);
    let actualRawHex = formatHash64Hex(actualRawHash);
    if (!actualRawHex.equals(expectedRawHex)) {
      if (!useNormalized || !hasNorm) return empty;
      let actualNormHash = computeNormalizedContentHash64(fPtr, fileLenBox[0]);
      let actualNormHex = formatHash64Hex(actualNormHash);
      if (!actualNormHex.equals(expectedNormHex)) return empty;
    }
    fileCount += 1;
  }
  if (fileCount <= 0) return empty;
  return mirKeyHex; }
}

// Checks whether the dependency manifest for `entryKeyHex` exists and matches
// (using normalized hash early cutoff when `gDepsUseNormalized` is enabled).
// Returns the matching `mirKeyHex` on hit, or empty `String` on miss.
export function verifyDepsManifest(cacheDir: String, entryKeyHex: String): String {
  return verifyDepsManifestNormalized(cacheDir, entryKeyHex, gDepsUseNormalized);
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
//   Header (48B):
//     0: magic u32 = 0x43545341 ("ASTC")
//     4: version u32 = 2
//     8: nodeCount u32
//    12: strBytesLen u32
//    16: srcHash u64
//    24: sigHash u64
//    32: srcLen u32
//    36: flags u32
//    40: compilerFp u64
//   Nodes (nodeCount * 84B)
//   Extra string table (strBytesLen B; only non-source-slice strings)
//   Trailer (4B): FNV-1a 32-bit checksum over Header + Nodes + Extra strings

export const ASTC_MAGIC: i32 = 0x43545341; // "ASTC" little-endian
export const ASTC_VERSION: i32 = 2;
export const ASTC_HEADER_BYTES: i32 = 48;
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
  unsafe { let cap = htCapBox[0];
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
  return count; }
}

function astLookupNodeId(ptr: usize, keys: usize*, vals: i32*, mask: i32): i32 {
  if (ptr == 0) return -1;
  let slot = astHashPtrSlot(ptr, mask);
  while (true) {
    unsafe { let kp = ((keys as usize) + (slot as usize) * (sizeof(usize) as usize)) as usize*;
    let kv = kp[0];
    if (kv == ptr) {
      let vp = ((vals as usize) + (slot as usize) * 4) as i32*;
      return vp[0];
    }
    if (kv == 0) return -1; }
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
    unsafe { outOff[0] = 0;
    outLen[0] = 0; }
    return;
  }
  let sLen = srcLen as usize;
  let nLen = len as usize;
  if (ptr >= srcPtr && ptr - srcPtr <= sLen && nLen <= sLen - (ptr - srcPtr)) {
    unsafe { outOff[0] = (ptr - srcPtr) as i32;
    outLen[0] = len; }
    return;
  }
  let extraOff = extraStrs.len as i32;
  unsafe { extraStrs.writeBytes(ptr as u8*, len as isize);
  outOff[0] = -(extraOff + 1);
  outLen[0] = len; }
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
    unsafe { outPtr[0] = 0;
    outLen[0] = 0; }
    return true;
  }
  if (off >= 0) {
    if (off > srcLen || len > srcLen - off) return false;
    unsafe { outPtr[0] = srcPtr + (off as usize);
    outLen[0] = len; }
    return true;
  }
  if (off == -2147483648) return false;
  let extraOff = -(off + 1);
  if (extraOff < 0 || extraOff > strBytesLen || len > strBytesLen - extraOff) return false;
  unsafe { outPtr[0] = strBase + (extraOff as usize);
  outLen[0] = len; }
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
  unsafe { outLen[0] = 0; }
  if ((prog as usize) == 0 || srcLen < 0) return 0;

  let savedSc = scratchMark();
  let initCap: i32 = 1024;
  unsafe { let htCapBox = alloc(4) as i32*;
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
  writeLeU64(out + (40 as usize), getCompilerCacheFingerprint());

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
  return out; }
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
  let hdrCompilerFp = readLeU64(inPtr + (40 as usize));
  if (hdrSrcHash != expectedSrcHash || hdrSrcLen != srcLen) return null;
  if (hdrCompilerFp != getCompilerCacheFingerprint()) return null;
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
  unsafe { let outPtrBox = scratchAlloc(sizeof(usize) as usize) as usize*;
  let outLenBox = scratchAlloc(4) as i32*;

  // Pass 1: allocate all AstNode objects directly in the active AST pool.
  for (let i: i32 = 0; i < nodeCount; i += 1) {
    let rec = nodesBase + ((i * ASTC_NODE_BYTES) as usize);
    let recU32 = rec as u32*;
    let kind = recU32[2] as i32;
    let line = recU32[3] as i32;
    let col = recU32[4] as i32;
    let node = newNode(kind, line, col);
    let slot = (ptrTable + (i as usize) * (sizeof(usize) as usize)) as usize*;
    slot[0] = node as usize;
  }

  // Pass 2: populate all scalar fields, zero-copy string slices, and child links.
  let ptrArr = ptrTable as usize*;
  for (let i: i32 = 0; i < nodeCount; i += 1) {
    let rec = nodesBase + ((i * ASTC_NODE_BYTES) as usize);
    let recU32 = rec as u32*;
    let n = ptrArr[i] as AstNode;

    let ivLo = recU32[0] as u64;
    let ivHi = recU32[1] as u64;
    n.intVal64 = (ivLo | (ivHi << (32 as u64))) as i64;
    n.op = recU32[5] as i32;
    n.intVal = recU32[6] as i32;
    n.resolvedType = recU32[7] as i32;
    n.resolvedIdx = recU32[8] as i32;
    n.endSpan = recU32[9] as i32;
    n.fileId = fid;

    let nameOff = recU32[10] as i32;
    let nameLen = recU32[11] as i32;
    if (!decodeAstStrSlice(nameOff, nameLen, srcPtr, srcLen, strBase, strBytesLen, outPtrBox, outLenBox)) {
      scratchReset(savedSc);
      return null;
    }
    n.namePtr = outPtrBox[0];
    n.nameLen = outLenBox[0];

    let extOff = recU32[12] as i32;
    let extLen = recU32[13] as i32;
    if (!decodeAstStrSlice(extOff, extLen, srcPtr, srcLen, strBase, strBytesLen, outPtrBox, outLenBox)) {
      scratchReset(savedSc);
      return null;
    }
    n.extPtr = outPtrBox[0];
    n.extLen = outLenBox[0];

    let tyIdx = recU32[14] as i32;
    let lIdx = recU32[15] as i32;
    let rIdx = recU32[16] as i32;
    let exIdx = recU32[17] as i32;
    let fcIdx = recU32[18] as i32;
    let nxIdx = recU32[19] as i32;
    let thIdx = recU32[20] as i32;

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

    if (tyIdx >= 0) n.typeNode = ptrArr[tyIdx] as AstNode;
    if (lIdx >= 0) n.left = ptrArr[lIdx] as AstNode;
    if (rIdx >= 0) n.right = ptrArr[rIdx] as AstNode;
    if (exIdx >= 0) n.extra = ptrArr[exIdx] as AstNode;
    if (fcIdx >= 0) n.firstChild = ptrArr[fcIdx] as AstNode;
    if (nxIdx >= 0) n.next = ptrArr[nxIdx] as AstNode;
    if (thIdx >= 0) n.throwsType = ptrArr[thIdx] as AstNode;
  }

  let rootSlot = ptrTable as usize*;
  let rootNode = rootSlot[0] as AstNode;
  scratchReset(savedSc);
  if ((outSigHash as usize) != 0) outSigHash[0] = hdrSigHash;
  return rootNode; }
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
  unsafe { let lenBox = alloc(4) as i32*;
  let ptr = readWholeFileBytes(astPath, lenBox);
  if (ptr == 0 || lenBox[0] < ASTC_HEADER_BYTES + 4) return null;
  return decodeAstModule(ptr, lenBox[0], srcHash, srcPtr, srcLen, fid, outSigHash); }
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
  unsafe { let lenBox = alloc(4) as i32*;
  let encoded = encodeAstModule(prog, srcHash, sigHash, srcPtr, srcLen, lenBox);
  if (encoded == 0 || lenBox[0] <= 0) return false;
  let nameBuf = new ByteBuffer(srcHashHex.len + 8);
  nameBuf.writeView(srcHashHex);
  nameBuf.writeString(".astc" as u8*);
  let astPath = joinCachePath(astDir, nameBuf.toView());
  return writeFile(astPath.data as usize, astPath.len as usize, encoded, lenBox[0] as usize) == 0; }
}

// Saves exported interprocedural escape summaries to `<cacheDir>/esc/<keyHex>.esc`.
// Returns exported entry count on success, or `-1` on invalid args or write failure.
export function saveCachedEscapeSummaries(cacheDir: String, keyHex: String): i32 {
  if (!cacheDir.isValid() || cacheDir.len <= 0 || keyHex.len <= 0) return -1;
  let escDir = joinCachePath(cacheDir, "esc");
  if (!ensureDirRecursive(escDir)) return -1;
  let buf = new ByteBuffer(256);
  let count = exportEscapeSummaries(buf);
  if (count < 0) return -1;
  let nameBuf = new ByteBuffer(keyHex.len + 8);
  nameBuf.writeView(keyHex);
  nameBuf.writeString(".esc" as u8*);
  let escPath = joinCachePath(escDir, nameBuf.toView());
  let ok = writeFile(escPath.data as usize, escPath.len as usize, buf.data as usize, buf.len as usize) == 0;
  return count if ok else -1;
}

// Loads cached interprocedural escape summaries from `<cacheDir>/esc/<keyHex>.esc`.
// Returns imported entry count on success, or `-1` on miss or invalid payload.
export function tryLoadCachedEscapeSummaries(cacheDir: String, keyHex: String): i32 {
  if (!cacheDir.isValid() || cacheDir.len <= 0 || keyHex.len <= 0) return -1;
  let escDir = joinCachePath(cacheDir, "esc");
  let nameBuf = new ByteBuffer(keyHex.len + 8);
  nameBuf.writeView(keyHex);
  nameBuf.writeString(".esc" as u8*);
  let escPath = joinCachePath(escDir, nameBuf.toView());
  unsafe { let lenBox = alloc(4) as i32*;
  let ptr = readWholeFileBytes(escPath, lenBox);
  if (ptr == 0 || lenBox[0] <= 0) return -1;
  return importEscapeSummaries(ptr, lenBox[0]); }
}

// ─── Incremental Entry-Module Delta Fast Path Helpers ────────────────────────

export const DEPS_DELTA_MISS: i32 = 0;
export const DEPS_DELTA_WARM_HIT: i32 = 1;
export const DEPS_DELTA_ENTRY_CHANGED: i32 = 2;

export class DepsManifestDelta {
  status: i32;
  mirKeyHex: String;
  sigHashHex: String;
  prevEntryRawHex: String;
  prevEntryRawHash: u64;
  entryIndex: i32;
  modCount: i32;
  modPathPtrs: usize*;
  modPathLens: i32*;
  modRawHashes: u64*;
  modNormHashes: u64*;

  constructor() {
    this.status = DEPS_DELTA_MISS;
    this.mirKeyHex = String.new(0, 0);
    this.sigHashHex = String.new(0, 0);
    this.prevEntryRawHex = String.new(0, 0);
    this.prevEntryRawHash = 0 as u64;
    this.entryIndex = -1;
    this.modCount = 0;
    this.modPathPtrs = 0 as usize*;
    this.modPathLens = 0 as i32*;
    this.modRawHashes = 0 as u64*;
    this.modNormHashes = 0 as u64*;
  }
}

function parseHex16U64(data: u8*, start: i32): u64 {
  let acc: u64 = 0 as u64;
  unsafe { for (let i: i32 = 0; i < 16; i += 1) {
    let c = data[start + i] as i32;
    let nib: u64 = ((c - 48) if (c >= 48 && c <= 57) else (c - 87)) as u64;
    acc = (acc << (4 as u64)) | nib;
  } }
  return acc;
}

// Verifies `<entryKeyHex>.deps` in a single pass over all dependencies.
// Returns:
// - `status == DEPS_DELTA_WARM_HIT` when every file (including `entryPath`) matched.
// - `status == DEPS_DELTA_ENTRY_CHANGED` when every non-entry file matched and only
//   `entryPath` changed (requires 3-column manifest format with normalized hashes).
// - `status == DEPS_DELTA_MISS` otherwise.
@alloc(ManualScratch)
export function verifyDepsForEntryDelta(
  cacheDir: String,
  entryKeyHex: String,
  entryPath: String,
  useNormalized: bool
): DepsManifestDelta {
  let res = new DepsManifestDelta();
  if (!cacheDir.isValid() || cacheDir.len <= 0 || entryKeyHex.len <= 0) return res;
  let depsDir = joinCachePath(cacheDir, "deps");
  let nameBuf = new ByteBuffer(entryKeyHex.len + 8);
  nameBuf.writeView(entryKeyHex);
  nameBuf.writeString(".deps" as u8*);
  let depsPath = joinCachePath(depsDir, nameBuf.toView());
  let scMark = scratchMark();
  unsafe { let lenBox = scratchAlloc(4) as i32*;
  let ptr = readWholeFileBytesOptScratch(depsPath, lenBox, true);
  if (ptr == 0 || lenBox[0] <= 0) {
    scratchReset(scMark);
    return res;
  }
  let data = ptr as u8*;
  let total = lenBox[0];
  let pos: i32 = 0;

  let l0Start = pos;
  while (pos < total && (data[pos] as i32) != 10) pos += 1;
  if (pos - l0Start != 16 || pos >= total) {
    scratchReset(scMark);
    return res;
  }
  let mirKeyBuf = alloc(17) as u8*;
  copyBytes(mirKeyBuf as usize, ptr + (l0Start as usize), 16);
  mirKeyBuf[16] = 0 as u8;
  res.mirKeyHex = String.fromBytes(mirKeyBuf, 16);
  pos += 1;

  let l1Start = pos;
  while (pos < total && (data[pos] as i32) != 10) pos += 1;
  if (pos - l1Start != 16 || pos >= total) {
    scratchReset(scMark);
    return res;
  }
  let sigKeyBuf = alloc(17) as u8*;
  copyBytes(sigKeyBuf as usize, ptr + (l1Start as usize), 16);
  sigKeyBuf[16] = 0 as u8;
  res.sigHashHex = String.fromBytes(sigKeyBuf, 16);
  pos += 1;

  // Count non-empty entries first so arrays are allocated once at exact size.
  let entryCount: i32 = 0;
  let scanPos: i32 = pos;
  while (scanPos < total) {
    let ls = scanPos;
    while (scanPos < total && (data[scanPos] as i32) != 10) scanPos += 1;
    if (scanPos > ls) entryCount += 1;
    scanPos += 1;
  }
  if (entryCount <= 0) {
    scratchReset(scMark);
    return res;
  }

  let pathPtrs = alloc((entryCount as usize) * sizeof(usize)) as usize*;
  let pathLens = alloc((entryCount as usize) * 4) as i32*;
  let rawHashes = alloc((entryCount as usize) * 8) as u64*;
  let normHashes = alloc((entryCount as usize) * 8) as u64*;

  let idx: i32 = 0;
  let entryChanged = false;
  let allHaveNorm = true;
  let fileLenBox = scratchAlloc(4) as i32*;
  let fScMark = scratchMark();
  while (pos < total) {
    let lineStart = pos;
    while (pos < total && (data[pos] as i32) != 10) pos += 1;
    let lineLen = pos - lineStart;
    pos += 1;
    if (lineLen <= 0) continue;
    if (lineLen < 18 || (data[lineStart + 16] as i32) != 32 || !isLowerHex16(data, lineStart)) {
      scratchReset(scMark);
      return res;
    }
    let expectedRawHash = parseHex16U64(data, lineStart);
    let hasNorm = lineLen >= 35 && (data[lineStart + 33] as i32) == 32 && isLowerHex16(data, lineStart + 17);
    if (!hasNorm) allHaveNorm = false;
    let expectedNormHash: u64 = 0 as u64;
    let pathRel: i32 = 17;
    if (hasNorm) {
      expectedNormHash = parseHex16U64(data, lineStart + 17);
      pathRel = 34;
    }
    let pathLen = lineLen - pathRel;
    let pBuf = alloc((pathLen + 1) as usize) as u8*;
    copyBytes(pBuf as usize, ptr + ((lineStart + pathRel) as usize), pathLen as usize);
    pBuf[pathLen] = 0 as u8;
    let modPath = String.fromBytes(pBuf, pathLen as isize);

    pathPtrs[idx] = pBuf as usize;
    pathLens[idx] = pathLen;
    rawHashes[idx] = expectedRawHash;
    normHashes[idx] = expectedNormHash;

    let isEntry = entryPath.len > 0 && pathLen == (entryPath.len as i32) &&
      bytesSliceEqual(pBuf as usize, pathLen as usize, entryPath.data as usize, entryPath.len as usize);
    if (isEntry) {
      if (res.entryIndex >= 0) {
        scratchReset(scMark);
        return res;
      }
      res.entryIndex = idx;
      let prevRawBuf = alloc(17) as u8*;
      copyBytes(prevRawBuf as usize, ptr + (lineStart as usize), 16);
      prevRawBuf[16] = 0 as u8;
      res.prevEntryRawHex = String.fromBytes(prevRawBuf, 16);
      res.prevEntryRawHash = expectedRawHash;
    }

    let fPtr = readWholeFileBytesOptScratch(modPath, fileLenBox, true);
    if (fPtr == 0 && fileLenBox[0] == 0) {
      if (pathKind(modPath.data as usize, modPath.len as usize) != FileKind.Regular) {
        scratchReset(scMark);
        return res;
      }
    }
    let actualRawHash = computeContentHash64(fPtr, fileLenBox[0]);
    let matched = actualRawHash == expectedRawHash;
    if (!matched && useNormalized && hasNorm) {
      let actualNormHash = computeNormalizedContentHash64(fPtr, fileLenBox[0]);
      matched = actualNormHash == expectedNormHash;
    }
    scratchReset(fScMark);
    if (!matched) {
      if (isEntry && allHaveNorm) {
        entryChanged = true;
      } else {
        scratchReset(scMark);
        return res;
      }
    }
    idx += 1;
  }

  scratchReset(scMark);
  res.modCount = idx;
  res.modPathPtrs = pathPtrs;
  res.modPathLens = pathLens;
  res.modRawHashes = rawHashes;
  res.modNormHashes = normHashes;
  if (!entryChanged) {
    res.status = DEPS_DELTA_WARM_HIT;
    return res;
  }
  if (allHaveNorm && res.entryIndex >= 0) {
    res.status = DEPS_DELTA_ENTRY_CHANGED;
  }
  return res; }
}

// Loads a cached `.astc` file for a previous version of an entry file when the new
// source buffer is a pure append (`curSrcLen >= prevSrcLen` and bytes `[0..prevSrcLen)`
// match `prevSrcHash`). Reads the `.astc` buffer into scratch memory.
@alloc(ManualScratch)
export function tryLoadCachedAstForAppend(
  cacheDir: String,
  prevSrcHashHex: String,
  prevSrcHash: u64,
  curSrcPtr: usize,
  curSrcLen: i32,
  outSigHash: u64*
): AstNode? {
  if (!cacheDir.isValid() || cacheDir.len <= 0 || prevSrcHashHex.len != 16 || curSrcPtr == 0 || curSrcLen < 0) {
    return null;
  }
  let astDir = joinCachePath(cacheDir, "ast");
  let nameBuf = new ByteBuffer(prevSrcHashHex.len + 8);
  nameBuf.writeView(prevSrcHashHex);
  nameBuf.writeString(".astc" as u8*);
  let astPath = joinCachePath(astDir, nameBuf.toView());
  unsafe { let lenBox = scratchAlloc(4) as i32*;
  let ptr = readWholeFileBytesOptScratch(astPath, lenBox, true);
  if (ptr == 0 || lenBox[0] < ASTC_HEADER_BYTES + 4) return null;
  let magic = readLeU32(ptr) as i32;
  let version = readLeU32(ptr + (4 as usize)) as i32;
  if (magic != ASTC_MAGIC || version != ASTC_VERSION) return null;
  let hdrSrcHash = readLeU64(ptr + (16 as usize));
  let hdrSrcLen = readLeU32(ptr + (32 as usize)) as i32;
  let hdrFp = readLeU64(ptr + (40 as usize));
  if (hdrSrcHash != prevSrcHash || hdrFp != getCompilerCacheFingerprint()) return null;
  if (hdrSrcLen < 0 || hdrSrcLen > curSrcLen) return null;
  if (computeContentHash64(curSrcPtr, hdrSrcLen) != prevSrcHash) return null;
  return decodeAstModule(ptr, lenBox[0], prevSrcHash, curSrcPtr, hdrSrcLen, 0, outSigHash); }
}

function astSubtreeStructEqual(a: AstNode?, b: AstNode?, includeSiblings: bool, depth: i32): bool {
  if (depth > 256) return false;
  let ca: AstNode? = a;
  let cb: AstNode? = b;
  while (ca != null && cb != null) {
    let na = ca;
    let nb = cb;
    if (
      na.kind != nb.kind ||
      na.op != nb.op ||
      na.intVal != nb.intVal ||
      na.intVal64 != nb.intVal64 ||
      na.nameLen != nb.nameLen ||
      na.extLen != nb.extLen
    ) {
      return false;
    }
    if (na.nameLen > 0 && !bytesSliceEqual(na.namePtr, na.nameLen as usize, nb.namePtr, nb.nameLen as usize)) {
      return false;
    }
    if (na.extLen > 0 && !bytesSliceEqual(na.extPtr, na.extLen as usize, nb.extPtr, nb.extLen as usize)) {
      return false;
    }
    if (!astSubtreeStructEqual(na.typeNode, nb.typeNode, true, depth + 1)) return false;
    if (!astSubtreeStructEqual(na.left, nb.left, true, depth + 1)) return false;
    if (!astSubtreeStructEqual(na.right, nb.right, true, depth + 1)) return false;
    if (!astSubtreeStructEqual(na.extra, nb.extra, true, depth + 1)) return false;
    if (!astSubtreeStructEqual(na.throwsType, nb.throwsType, true, depth + 1)) return false;
    if (!astSubtreeStructEqual(na.firstChild, nb.firstChild, true, depth + 1)) return false;
    if (!includeSiblings) return true;
    ca = na.next;
    cb = nb.next;
  }
  if (!includeSiblings) return (ca == null) == (cb == null);
  return ca == null && cb == null;
}

// Scalar primitive type IDs for strict delta type-checking.
const DELTA_TY_VOID: i32 = 0;
const DELTA_TY_BOOL: i32 = 1;
const DELTA_TY_I8: i32 = 2;
const DELTA_TY_U8: i32 = 3;
const DELTA_TY_I16: i32 = 4;
const DELTA_TY_U16: i32 = 5;
const DELTA_TY_I32: i32 = 6;
const DELTA_TY_U32: i32 = 7;
const DELTA_TY_I64: i32 = 8;
const DELTA_TY_U64: i32 = 9;
const DELTA_TY_ISIZE: i32 = 10;
const DELTA_TY_USIZE: i32 = 11;

function deltaPrimTypeId(tyNode: AstNode?): i32 {
  if (tyNode == null) return -1;
  if (tyNode.kind != NodeKind.TypeNamed || tyNode.firstChild != null || tyNode.extLen != 0 || tyNode.op != 0) {
    return -1;
  }
  let nm = tyNode.nameView();
  if (nm == "void") return DELTA_TY_VOID;
  if (nm == "bool") return DELTA_TY_BOOL;
  if (nm == "i8") return DELTA_TY_I8;
  if (nm == "u8") return DELTA_TY_U8;
  if (nm == "i16") return DELTA_TY_I16;
  if (nm == "u16") return DELTA_TY_U16;
  if (nm == "i32") return DELTA_TY_I32;
  if (nm == "u32") return DELTA_TY_U32;
  if (nm == "i64") return DELTA_TY_I64;
  if (nm == "u64") return DELTA_TY_U64;
  if (nm == "isize") return DELTA_TY_ISIZE;
  if (nm == "usize") return DELTA_TY_USIZE;
  return -1;
}

function deltaIsIntType(ty: i32): bool {
  return ty >= DELTA_TY_I8 && ty <= DELTA_TY_USIZE;
}

function deltaIsSignedIntType(ty: i32): bool {
  return ty == DELTA_TY_I8 || ty == DELTA_TY_I16 || ty == DELTA_TY_I32 || ty == DELTA_TY_I64 || ty == DELTA_TY_ISIZE;
}

function deltaIntFitsType(v: i64, ty: i32): bool {
  switch (ty) {
    case DELTA_TY_I8: return v >= (-128 as i64) && v <= (127 as i64);
    case DELTA_TY_U8: return v >= (0 as i64) && v <= (255 as i64);
    case DELTA_TY_I16: return v >= (-32768 as i64) && v <= (32767 as i64);
    case DELTA_TY_U16: return v >= (0 as i64) && v <= (65535 as i64);
    case DELTA_TY_I32: return v >= (-2147483648 as i64) && v <= (2147483647 as i64);
    case DELTA_TY_U32: return v >= (0 as i64) && v <= (4294967295 as i64);
    case DELTA_TY_I64: return true;
    case DELTA_TY_U64: return v >= (0 as i64);
    case DELTA_TY_ISIZE: return v >= (-2147483648 as i64) && v <= (2147483647 as i64);
    case DELTA_TY_USIZE: return v >= (0 as i64) && v <= (4294967295 as i64);
    default: return false;
  }
}

function deltaLookupVar(
  namePtr: usize,
  nameLen: i32,
  varPtrs: usize*,
  varLens: i32*,
  varTys: i32*,
  varCount: i32
): i32 {
  for (let i: i32 = 0; i < varCount; i += 1) {
    unsafe { if (varLens[i] == nameLen && bytesSliceEqual(varPtrs[i], nameLen as usize, namePtr, nameLen as usize)) {
      return varTys[i];
    } }
  }
  return -1;
}

function deltaCheckExpr(
  expr: AstNode?,
  expectedTy: i32,
  varPtrs: usize*,
  varLens: i32*,
  varTys: i32*,
  varCount: i32,
  depth: i32
): bool {
  if (expr == null || depth > 32) return false;
  let k = expr.kind;
  if (k == NodeKind.Int) {
    return deltaIsIntType(expectedTy) && deltaIntFitsType(expr.intVal64, expectedTy);
  }
  if (k == NodeKind.Bool) {
    return expectedTy == DELTA_TY_BOOL;
  }
  if (k == NodeKind.Ident) {
    if (expr.nameLen <= 0 || expr.extLen != 0) return false;
    let vty = deltaLookupVar(expr.namePtr, expr.nameLen, varPtrs, varLens, varTys, varCount);
    return vty == expectedTy;
  }
  if (k == NodeKind.Unary) {
    if (expr.op == TK_MINUS) {
      if (!deltaIsSignedIntType(expectedTy)) return false;
      return deltaCheckExpr(expr.left, expectedTy, varPtrs, varLens, varTys, varCount, depth + 1);
    }
    if (expr.op == TK_TILDE) {
      if (!deltaIsIntType(expectedTy)) return false;
      return deltaCheckExpr(expr.left, expectedTy, varPtrs, varLens, varTys, varCount, depth + 1);
    }
    if (expr.op == TK_BANG) {
      if (expectedTy != DELTA_TY_BOOL) return false;
      return deltaCheckExpr(expr.left, DELTA_TY_BOOL, varPtrs, varLens, varTys, varCount, depth + 1);
    }
    return false;
  }
  if (k == NodeKind.Binary) {
    let op = expr.op;
    if (op == TK_PLUS || op == TK_MINUS || op == TK_STAR || op == TK_AMP || op == TK_PIPE || op == TK_CARET) {
      if (!deltaIsIntType(expectedTy)) return false;
      return deltaCheckExpr(expr.left, expectedTy, varPtrs, varLens, varTys, varCount, depth + 1) &&
        deltaCheckExpr(expr.right, expectedTy, varPtrs, varLens, varTys, varCount, depth + 1);
    }
    if (op == TK_ANDAND || op == TK_OROR) {
      if (expectedTy != DELTA_TY_BOOL) return false;
      return deltaCheckExpr(expr.left, DELTA_TY_BOOL, varPtrs, varLens, varTys, varCount, depth + 1) &&
        deltaCheckExpr(expr.right, DELTA_TY_BOOL, varPtrs, varLens, varTys, varCount, depth + 1);
    }
    if (op == TK_EQEQ || op == TK_NEQ || op == TK_LT || op == TK_LTE || op == TK_GT || op == TK_GTE) {
      if (expectedTy != DELTA_TY_BOOL) return false;
      // Only allow same-type comparisons against i32/i64/bool for simplicity and exactness.
      if (deltaCheckExpr(expr.left, DELTA_TY_I32, varPtrs, varLens, varTys, varCount, depth + 1) &&
          deltaCheckExpr(expr.right, DELTA_TY_I32, varPtrs, varLens, varTys, varCount, depth + 1)) {
        return true;
      }
      if (deltaCheckExpr(expr.left, DELTA_TY_I64, varPtrs, varLens, varTys, varCount, depth + 1) &&
          deltaCheckExpr(expr.right, DELTA_TY_I64, varPtrs, varLens, varTys, varCount, depth + 1)) {
        return true;
      }
      if ((op == TK_EQEQ || op == TK_NEQ) &&
          deltaCheckExpr(expr.left, DELTA_TY_BOOL, varPtrs, varLens, varTys, varCount, depth + 1) &&
          deltaCheckExpr(expr.right, DELTA_TY_BOOL, varPtrs, varLens, varTys, varCount, depth + 1)) {
        return true;
      }
      return false;
    }
    return false;
  }
  return false;
}

@alloc(ManualScratch)
function deltaCheckBlock(
  blk: AstNode?,
  retTy: i32,
  varPtrs: usize*,
  varLens: i32*,
  varTys: i32*,
  varCount: i32,
  maxVars: i32,
  outReturned: bool*,
  depth: i32
): bool {
  if (blk == null || blk.kind != NodeKind.Block || depth > 16) return false;
  let vc = varCount;
  let returned = false;
  let stmt = blk.firstChild;
  while (stmt != null) {
    let sk = stmt.kind;
    if (sk == NodeKind.Return) {
      if (retTy == DELTA_TY_VOID) {
        if (stmt.left != null || stmt.right != null) return false;
      } else {
        if (stmt.left == null || stmt.right != null) return false;
        if (!deltaCheckExpr(stmt.left, retTy, varPtrs, varLens, varTys, vc, 0)) return false;
      }
      returned = true;
    } else if (sk == NodeKind.Let) {
      if (stmt.op != 0 || stmt.nameLen <= 0 || stmt.firstChild != null || stmt.extra != null || vc >= maxVars) return false;
      let lty = deltaPrimTypeId(stmt.typeNode);
      if (lty <= DELTA_TY_VOID || stmt.right == null) return false;
      if (deltaLookupVar(stmt.namePtr, stmt.nameLen, varPtrs, varLens, varTys, vc) >= 0) return false;
      if (!deltaCheckExpr(stmt.right, lty, varPtrs, varLens, varTys, vc, 0)) return false;
      unsafe { varPtrs[vc] = stmt.namePtr;
      varLens[vc] = stmt.nameLen;
      varTys[vc] = lty; }
      vc += 1;
    } else if (sk == NodeKind.If) {
      if (stmt.left == null || stmt.right == null) return false;
      if (!deltaCheckExpr(stmt.left, DELTA_TY_BOOL, varPtrs, varLens, varTys, vc, 0)) return false;
      unsafe { let thenRetBox = scratchAlloc(1) as bool*;
      let elseRetBox = scratchAlloc(1) as bool*;
      thenRetBox[0] = false;
      elseRetBox[0] = false;
      if (!deltaCheckBlock(stmt.right, retTy, varPtrs, varLens, varTys, vc, maxVars, thenRetBox, depth + 1)) {
        return false;
      }
      if (stmt.extra != null) {
        if (!deltaCheckBlock(stmt.extra, retTy, varPtrs, varLens, varTys, vc, maxVars, elseRetBox, depth + 1)) {
          return false;
        }
        if (thenRetBox[0] && elseRetBox[0]) returned = true;
      } }
    } else {
      return false;
    }
    stmt = stmt.next;
  }
  unsafe { outReturned[0] = returned; }
  return true;
}

@alloc(ManualScratch)
function isSafeAppendedPrivatePureFn(fn: AstNode, curProg: AstNode, prevCount: i32, myIdx: i32): bool {
  if (fn.kind != NodeKind.Fn || fn.op != 0) return false;
  if (fn.left != null || fn.throwsType != null || fn.typeNode != null) return false;
  if (fn.nameLen <= 0 || fn.extLen != 0) return false;
  let nm = fn.nameView();
  if (nm == "main" || nm == "__ms_sym_ptr" || nm == "__ms_sym_count") return false;
  // Reject if name duplicates any earlier top-level declaration in the entry module.
  let d = curProg.firstChild;
  let di: i32 = 0;
  while (d != null && di < myIdx) {
    if (d.nameLen == fn.nameLen && bytesSliceEqual(d.namePtr, d.nameLen as usize, fn.namePtr, fn.nameLen as usize)) {
      return false;
    }
    d = d.next;
    di += 1;
  }
  let _ = prevCount;
  let retTy = deltaPrimTypeId(fn.extra);
  if (retTy < 0) return false;
  let maxVars: i32 = 32;
  let scMark = scratchMark();
  unsafe { let varPtrs = scratchAlloc((maxVars as usize) * sizeof(usize)) as usize*;
  let varLens = scratchAlloc((maxVars as usize) * 4) as i32*;
  let varTys = scratchAlloc((maxVars as usize) * 4) as i32*;
  let vc: i32 = 0;
  let p = fn.firstChild;
  while (p != null) {
    if (p.kind != NodeKind.Param || p.op != 0 || p.right != null || p.nameLen <= 0 || vc >= maxVars) {
      scratchReset(scMark);
      return false;
    }
    let pty = deltaPrimTypeId(p.typeNode);
    if (pty <= DELTA_TY_VOID) {
      scratchReset(scMark);
      return false;
    }
    if (deltaLookupVar(p.namePtr, p.nameLen, varPtrs, varLens, varTys, vc) >= 0) {
      scratchReset(scMark);
      return false;
    }
    varPtrs[vc] = p.namePtr;
    varLens[vc] = p.nameLen;
    varTys[vc] = pty;
    vc += 1;
    p = p.next;
  }
  let retBox = scratchAlloc(1) as bool*;
  retBox[0] = false;
  let ok = deltaCheckBlock(fn.right, retTy, varPtrs, varLens, varTys, vc, maxVars, retBox, 0);
  let mustReturn = retTy != DELTA_TY_VOID;
  let valid = ok && (!mustReturn || retBox[0]);
  scratchReset(scMark);
  return valid; }
}

// Returns true iff `curProg` is structurally identical to `prevProg` for all `K`
// existing top-level declarations, followed solely by 1+ strictly validated, private,
// pure scalar functions that cannot affect any existing symbol, type, global, import,
// counter, diagnostic, or emitted WASM byte.
export function isAppendedPrivatePureFnDelta(prevProg: AstNode?, curProg: AstNode?): bool {
  if (prevProg == null || curProg == null) return false;
  let pd = prevProg.firstChild;
  let cd = curProg.firstChild;
  let k: i32 = 0;
  while (pd != null && cd != null) {
    if (!astSubtreeStructEqual(pd, cd, false, 0)) return false;
    pd = pd.next;
    cd = cd.next;
    k += 1;
  }
  if (pd != null || cd == null || k <= 0) return false;
  let appended: i32 = 0;
  let idx = k;
  while (cd != null) {
    if (!isSafeAppendedPrivatePureFn(cd, curProg, k, idx)) return false;
    cd = cd.next;
    idx += 1;
    appended += 1;
  }
  return appended > 0;
}
