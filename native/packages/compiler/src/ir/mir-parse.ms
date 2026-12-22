// SPDX-License-Identifier: AGPL-3.0-or-later
// Table-driven GLR `ir(mir)` parser and structural equality checker.
// Parses textual MIR using the generated `language mir` TBLB v2 tables
// (`gen/mir-tblb.ms` + `gen/mir-cst-kinds.ms`) and lowers the CST via field IDs
// (`MIR_CST_F_*`) directly into `MirModule`.
// Zero generics; preserves every ID, float bit pattern, byte string, ValMeta,
// VerifyMeta, UncertMeta, LocEntry, Cert, and canonical SHA-256 identically.
import { alloc, scratchAlloc, scratchMark, scratchReset } from "@modelscript/std/mem/arena";
import { bytesSliceEqual } from "@modelscript/std/mem/bytes";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { CstArena, CstNode, CST_ERROR } from "../parse/cst";
import { glrActivePrecTable, glrSetActivePrecTable } from "../parse/disambig";
import {
  glrActiveCombTable,
  glrActiveFieldMap,
  glrActiveFieldMapCount,
  glrParse,
  glrSetActiveCombTable,
  glrSetActiveFieldMap,
  GlrTable,
} from "../parse/glr";
import { DslLexer } from "../parse/lexer";
import {
  glrExpandCombToDenseTable,
  glrLoadTablesBlob,
  glrLoadTablesBlobComb,
  glrLoadTablesBlobFieldMap,
  glrLoadTablesBlobLexer,
  glrLoadTablesBlobPrec,
  TBLB_MAGIC,
  TBLB_VERSION_V2,
} from "../parse/table-codec";
import { loadEmbeddedMirTblb } from "../../gen/mir-tblb";
import {
  MIR_CST_F_ADDR_SPACE,
  MIR_CST_F_ALIAS_REGION,
  MIR_CST_F_ALIGN,
  MIR_CST_F_ANNS,
  MIR_CST_F_ARGS,
  MIR_CST_F_BITS,
  MIR_CST_F_BLOCKS,
  MIR_CST_F_CC,
  MIR_CST_F_COL,
  MIR_CST_F_COND,
  MIR_CST_F_DEFAULT_BLK,
  MIR_CST_F_DIALECT,
  MIR_CST_F_DIST_KIND,
  MIR_CST_F_DST,
  MIR_CST_F_EFF,
  MIR_CST_F_ELEM,
  MIR_CST_F_ELSE_ARGS,
  MIR_CST_F_ELSE_BLK,
  MIR_CST_F_EXTRA,
  MIR_CST_F_EXTRAS,
  MIR_CST_F_EXTRA_START,
  MIR_CST_F_FIELDS,
  MIR_CST_F_FILE,
  MIR_CST_F_FLAGS,
  MIR_CST_F_HEADER,
  MIR_CST_F_HI,
  MIR_CST_F_ID,
  MIR_CST_F_IMM,
  MIR_CST_F_IMP,
  MIR_CST_F_IMPMOD,
  MIR_CST_F_IMPSYM,
  MIR_CST_F_INIT,
  MIR_CST_F_INLINED,
  MIR_CST_F_IS_CONST,
  MIR_CST_F_ITEMS,
  MIR_CST_F_KIND,
  MIR_CST_F_LAYOUT_ATTRS,
  MIR_CST_F_LEN,
  MIR_CST_F_LINE,
  MIR_CST_F_LINK,
  MIR_CST_F_LO,
  MIR_CST_F_LOC,
  MIR_CST_F_LOR,
  MIR_CST_F_MANAGED,
  MIR_CST_F_META,
  MIR_CST_F_NAME,
  MIR_CST_F_OFF,
  MIR_CST_F_OP,
  MIR_CST_F_PARAMS,
  MIR_CST_F_PARENT,
  MIR_CST_F_PSTART,
  MIR_CST_F_REGION,
  MIR_CST_F_REGIONS,
  MIR_CST_F_REPR,
  MIR_CST_F_RET,
  MIR_CST_F_ROOT,
  MIR_CST_F_SEC_LABEL,
  MIR_CST_F_SHA256,
  MIR_CST_F_SIG,
  MIR_CST_F_SIG_ATTRS,
  MIR_CST_F_SIZE,
  MIR_CST_F_SPACE,
  MIR_CST_F_TARGET,
  MIR_CST_F_THEN_ARGS,
  MIR_CST_F_THEN_BLK,
  MIR_CST_F_TY,
  MIR_CST_F_U0,
  MIR_CST_F_U1,
  MIR_CST_F_U2,
  MIR_CST_F_U3,
  MIR_CST_F_U4,
  MIR_CST_F_U5,
  MIR_CST_F_UNIF,
  MIR_CST_F_UNIFORMITY,
  MIR_CST_F_VAL,
  MIR_CST_F_VALID,
  MIR_CST_F_VALUE,
  MIR_CST_F_WG,
  MIR_CST_F_X,
  MIR_CST_F_Y,
  MIR_CST_F_Z,
  MIR_CST_R_BB_DECL,
  MIR_CST_R_BB_ITEM,
  MIR_CST_R_BR_STMT,
  MIR_CST_R_CERT_DECL,
  MIR_CST_R_DATA_DECL,
  MIR_CST_R_FN_DECL,
  MIR_CST_R_GLOBAL_DECL,
  MIR_CST_R_INST_ANN,
  MIR_CST_R_INST_STMT,
  MIR_CST_R_JMP_STMT,
  MIR_CST_R_LOC_DECL,
  MIR_CST_R_MIR_MODULE,
  MIR_CST_R_MOD_ITEM,
  MIR_CST_R_NONE_STMT,
  MIR_CST_R_PMETA_STMT,
  MIR_CST_R_REGION_DECL,
  MIR_CST_R_RET_STMT,
  MIR_CST_R_STR_DECL,
  MIR_CST_R_STRUCT_DECL,
  MIR_CST_R_STRUCT_FIELD_DECL,
  MIR_CST_R_SWITCH_STMT,
  MIR_CST_R_TYPE_DECL,
  MIR_CST_R_TYPE_REF,
  MIR_CST_R_UNCERT_META_ANN,
  MIR_CST_R_UNREACHABLE_STMT,
  MIR_CST_R_VAL_META_ANN,
  MIR_CST_R_VAL_REF,
  MIR_CST_R_VERIFY_META_ANN,
  MIR_CST_R_YIELD_STMT,
} from "../../gen/mir-cst-kinds";
import { MirFunc, MirModule } from "./mir";
import { MirBuilder } from "./mir-builder";
import {
  MIR_OP_DIALECT_OP,
  MIR_OP_NOP,
  mirOpName,
  TERM_NONE,
} from "./mir-types";

// ============================================================================
// Cached `language mir` GLR parser state (loaded once per process)
// ============================================================================

class MirChunkList {
  starts: i32*;
  ends: i32*;
  count: i32;
  cap: i32;

  constructor(initCap: i32) {
    let c = initCap if initCap > 8 else 8;
    unsafe { this.starts = alloc((c as usize) * 4) as i32*;
    this.ends = alloc((c as usize) * 4) as i32*; }
    this.count = 0;
    this.cap = c;
  }

  push(s: i32, e: i32): void {
    if (e <= s) return;
    if (this.count >= this.cap) {
      let nc = this.cap * 2;
      unsafe { let ns = alloc((nc as usize) * 4) as i32*;
      let ne = alloc((nc as usize) * 4) as i32*;
      for (let i = 0; i < this.count; i += 1) {
        ns[i] = this.starts[i];
        ne[i] = this.ends[i];
      }
      this.starts = ns;
      this.ends = ne; }
      this.cap = nc;
    }
    unsafe { this.starts[this.count] = s;
    this.ends[this.count] = e; }
    this.count += 1;
  }
}

class MirParserDriver {
  combTblPtr: usize;
  tblPtr: usize;
  termMapPtr: usize;
  precTblPtr: usize;
  fieldMapPtr: usize;
  fieldMapCount: i32;
  lexer: DslLexer?;
  arena: CstArena?;
  chunkBuf: ByteBuffer?;
  chunks: MirChunkList?;
  tmpStart: i32*;
  opNamePtrs: usize*;
  opNameLens: i32*;
  opHashSlots: i32*;
  opHashHashes: i32*;
  opHashMask: i32;
  opCount: i32;

  constructor() {
    this.combTblPtr = 0;
    this.tblPtr = 0;
    this.termMapPtr = 0;
    this.precTblPtr = 0;
    this.fieldMapPtr = 0;
    this.fieldMapCount = 0;
    this.lexer = null;
    this.arena = null;
    this.chunkBuf = null;
    this.chunks = null;
    unsafe { this.tmpStart = alloc(4) as i32*; }
    this.opCount = MIR_OP_DIALECT_OP + 1;
    unsafe { let ptrs = alloc((this.opCount as usize) * (sizeof(usize) as usize)) as usize*;
    let lens = alloc((this.opCount as usize) * 4) as i32*;
    let tblCap = 128;
    while (tblCap < this.opCount * 2) tblCap = tblCap * 2;
    let mask = tblCap - 1;
    let slots = alloc((tblCap as usize) * 4) as i32*;
    let hashes = alloc((tblCap as usize) * 4) as i32*;
    for (let si = 0; si < tblCap; si += 1) {
      slots[si] = 0;
      hashes[si] = 0;
    }
    for (let op = 0; op < this.opCount; op += 1) {
      let nm = mirOpName(op);
      let nl = cstrLen(nm);
      ptrs[op] = nm as usize;
      lens[op] = nl;
      if (op != MIR_OP_NOP && nl == 3 && bytesSliceEqual(nm as usize, 3, "nop" as usize, 3)) {
        continue;
      }
      let h = mirOpHash(nm as usize, nl);
      let slot = h & mask;
      let probes = 0;
      while (probes <= mask) {
        let entry = slots[slot];
        if (entry == 0) {
          slots[slot] = op + 1;
          hashes[slot] = h;
          break;
        }
        let exOp = entry - 1;
        if (hashes[slot] == h && lens[exOp] == nl && bytesSliceEqual(ptrs[exOp], nl, nm as usize, nl)) {
          break;
        }
        slot = (slot + 1) & mask;
        probes += 1;
      }
    }
    this.opNamePtrs = ptrs;
    this.opNameLens = lens;
    this.opHashSlots = slots;
    this.opHashHashes = hashes;
    this.opHashMask = mask; }
  }

  @alloc(ManualScratch)
  ensureLoaded(): bool {
    if (this.tblPtr != 0) return true;
    let scMk = scratchMark();
    unsafe { let embLenOut = scratchAlloc(4) as i32*;
    embLenOut[0] = 0;
    let blobBuf = loadEmbeddedMirTblb(embLenOut);
    let n = embLenOut[0];
    if (blobBuf == 0 || n <= 0) {
      scratchReset(scMk);
      return false;
    }

    let tmOut = scratchAlloc(8) as usize*;
    tmOut[0] = 0;
    let blob = String.new(blobBuf, n as isize);
    let combTblPtr: usize = 0;
    let tblPtr: usize = 0;
    if (n >= 12 && readLeU32Safe(blobBuf, 0) == TBLB_MAGIC && readLeU32Safe(blobBuf, 4) == TBLB_VERSION_V2) {
      combTblPtr = glrLoadTablesBlobComb(blob, tmOut);
      if (combTblPtr != 0) {
        tblPtr = glrExpandCombToDenseTable(combTblPtr);
      }
    } else {
      tblPtr = glrLoadTablesBlob(blob, tmOut);
    }
    let fmCntOut = scratchAlloc(4) as i32*;
    fmCntOut[0] = 0;
    let fmPtr = glrLoadTablesBlobFieldMap(blob, fmCntOut);
    let fmCount = fmCntOut[0];
    let termMapPtr = tmOut[0];
    scratchReset(scMk);

    if (tblPtr == 0) return false;
    let lex = new DslLexer(0, 0);
    glrLoadTablesBlobLexer(blob, lex);

    this.combTblPtr = combTblPtr;
    this.tblPtr = tblPtr;
    this.termMapPtr = termMapPtr;
    this.precTblPtr = glrLoadTablesBlobPrec(blob);
    this.fieldMapPtr = fmPtr;
    this.fieldMapCount = fmCount;
    this.lexer = lex; }
    return true;
  }

  acquireArena(srcPtr: usize, srcLen: i32): CstArena {
    let existing = this.arena;
    if (existing != null) {
      existing.reset(srcPtr, srcLen);
      return existing;
    }
    let initCap = srcLen / 4;
    if (initCap < 512) initCap = 512;
    if (initCap > 65536) initCap = 65536;
    let created = new CstArena(srcPtr, srcLen, initCap);
    this.arena = created;
    return created;
  }

  acquireChunkBuf(needCap: i32): ByteBuffer {
    let existing = this.chunkBuf;
    if (existing != null) {
      existing.clear();
      existing.ensure(needCap as isize);
      return existing;
    }
    let initCap = needCap if needCap > 16384 else 16384;
    let created = new ByteBuffer(initCap as isize);
    this.chunkBuf = created;
    return created;
  }

  acquireChunks(): MirChunkList {
    let existing = this.chunks;
    if (existing != null) {
      existing.count = 0;
      return existing;
    }
    let created = new MirChunkList(64);
    this.chunks = created;
    return created;
  }

  opFromSpan(ptr: usize, len: i32): i32 {
    if (len <= 0) return -1;
    let h = mirOpHash(ptr, len);
    let mask = this.opHashMask;
    let slot = h & mask;
    let slots = this.opHashSlots;
    let hashes = this.opHashHashes;
    let lens = this.opNameLens;
    let ptrs = this.opNamePtrs;
    let probes = 0;
    while (probes <= mask) {
      unsafe { let entry = slots[slot];
      if (entry == 0) return -1;
      let op = entry - 1;
      if (hashes[slot] == h && lens[op] == len && bytesSliceEqual(ptr, len, ptrs[op], len)) {
        return op;
      } }
      slot = (slot + 1) & mask;
      probes += 1;
    }
    return -1;
  }
}

function mirOpHash(ptr: usize, len: i32): i32 {
  unsafe { let b = ptr as u8*;
  let h: i32 = 2166136261 as i32;
  for (let i = 0; i < len; i += 1) {
    h = (h ^ (b[i] as i32)) * (16777619 as i32);
  }
  return h; }
}

let gMirDriver: MirParserDriver? = null;

function getMirDriver(): MirParserDriver {
  let d = gMirDriver;
  if (d != null) return d;
  let created = new MirParserDriver();
  gMirDriver = created;
  return created;
}

// ============================================================================
// Low-level span decoding helpers
// ============================================================================

function readLeU32Safe(ptr: usize, off: i32): i32 {
  unsafe { let b = ptr as u8*;
  return (b[off] as i32) |
    ((b[off + 1] as i32) << 8) |
    ((b[off + 2] as i32) << 16) |
    ((b[off + 3] as i32) << 24); }
}

function cstrLen(p: u8*): i32 {
  let n = 0;
  unsafe { while (p[n] != 0u8) n += 1; }
  return n;
}

function hexNibVal(c: i32): i32 {
  if (c >= 48 && c <= 57) return c - 48;
  if (c >= 97 && c <= 102) return 10 + (c - 97);
  if (c >= 65 && c <= 70) return 10 + (c - 65);
  return -1;
}

function isMirWs(c: i32): bool {
  return c == 32 || c == 9 || c == 10 || c == 13;
}

function skipWsInSpan(data: u8*, pos: i32, end: i32): i32 {
  let i = pos;
  while (i < end) {
    unsafe { let c = data[i] as i32;
    if (isMirWs(c)) {
      i += 1;
    } else if (c == 47 && i + 1 < end && (data[i + 1] as i32) == 47) {
      i += 2;
      while (i < end && (data[i] as i32) != 10) i += 1;
    } else {
      break;
    } }
  }
  return i;
}

function parseI32Span(data: u8*, start: i32, end: i32): i32 {
  let i = skipWsInSpan(data, start, end);
  let neg = false;
  unsafe { if (i < end && (data[i] as i32) == 45) {
    neg = true;
    i = skipWsInSpan(data, i + 1, end);
  }
  if (i + 1 < end && (data[i] as i32) == 48 && ((data[i + 1] as i32) == 120 || (data[i + 1] as i32) == 88)) {
    i += 2;
    let v: u32 = 0 as u32;
    while (i < end) {
      let c = data[i] as i32;
      if (c == 95) { i += 1; continue; }
      let d = hexNibVal(c);
      if (d < 0) break;
      v = (v << (4 as u32)) | (d as u32);
      i += 1;
    }
    return (v as i32) if !neg else -(v as i32);
  } }
  let val = 0;
  while (i < end) {
    unsafe { let c = data[i] as i32;
    if (c < 48 || c > 57) break;
    val = val * 10 + (c - 48); }
    i += 1;
  }
  return -val if neg else val;
}

function parseI64Span(data: u8*, start: i32, end: i32): i64 {
  let i = skipWsInSpan(data, start, end);
  let neg = false;
  unsafe { if (i < end && (data[i] as i32) == 45) {
    neg = true;
    i = skipWsInSpan(data, i + 1, end);
  }
  if (i + 1 < end && (data[i] as i32) == 48 && ((data[i + 1] as i32) == 120 || (data[i + 1] as i32) == 88)) {
    i += 2;
    let v: u64 = 0 as u64;
    while (i < end) {
      let c = data[i] as i32;
      if (c == 95) { i += 1; continue; }
      let d = hexNibVal(c);
      if (d < 0) break;
      v = (v << (4 as u64)) | (d as u64);
      i += 1;
    }
    let iv = v as i64;
    return -iv if neg else iv;
  } }
  let val: i64 = 0 as i64;
  while (i < end) {
    unsafe { let c = data[i] as i32;
    if (c < 48 || c > 57) break;
    val = val * (10 as i64) + ((c - 48) as i64); }
    i += 1;
  }
  return -val if neg else val;
}

function parseEscapedStringSpan(data: u8*, start: i32, end: i32): String {
  let i = skipWsInSpan(data, start, end);
  unsafe { if (i >= end || (data[i] as i32) != 34) return ""; }
  i += 1;
  let b = new ByteBuffer(64);
  while (i < end) {
    unsafe { let c = data[i] as i32;
    i += 1;
    if (c == 34) break;
    if (c == 92 && i < end) {
      let e = data[i] as i32;
      i += 1;
      if (e == 110) b.writeByte(10);
      else if (e == 114) b.writeByte(13);
      else if (e == 116) b.writeByte(9);
      else if (e == 120 && i + 1 < end) {
        let h0 = hexNibVal(data[i] as i32);
        let h1 = hexNibVal(data[i + 1] as i32);
        i += 2;
        b.writeByte(((h0 << 4) | h1) & 0xff);
      } else {
        b.writeByte(e);
      }
    } else {
      b.writeByte(c);
    } }
  }
  return b.toView();
}

function parseTypeRefSpan(data: u8*, start: i32, end: i32): i32 {
  let i = skipWsInSpan(data, start, end);
  unsafe { if (i < end && (data[i] as i32) == 37) i = skipWsInSpan(data, i + 1, end); // '%'
  if (i < end && (data[i] as i32) == 116) i = skipWsInSpan(data, i + 1, end); } // 't'
  return parseI32Span(data, i, end);
}

function parseValRefSpan(data: u8*, start: i32, end: i32): i32 {
  let i = skipWsInSpan(data, start, end);
  unsafe { if (i < end && (data[i] as i32) == 37) i = skipWsInSpan(data, i + 1, end); // '%'
  if (i < end && (data[i] as i32) == 118) i = skipWsInSpan(data, i + 1, end); } // 'v'
  return parseI32Span(data, i, end);
}

function parseBlockRefSpan(data: u8*, start: i32, end: i32): i32 {
  let i = skipWsInSpan(data, start, end);
  unsafe { if (i + 1 < end && (data[i] as i32) == 98 && (data[i + 1] as i32) == 98) {
    i = skipWsInSpan(data, i + 2, end); // "bb"
  } }
  return parseI32Span(data, i, end);
}

// ============================================================================
// Field-driven CST lowering helpers
// ============================================================================

function childByField(a: CstArena, parentId: i32, fid: i32): i32 {
  if (parentId < 0) return -1;
  unsafe { let cur = (a.nodePtr(parentId) as CstNode).firstChild;
  while (cur >= 0) {
    if (a.fieldOf(cur) == fid) return cur;
    cur = (a.nodePtr(cur) as CstNode).nextSibling;
  } }
  return -1;
}

let gMirAbsStartsPtr: usize = 0;
let gMirAbsStartsCount: i32 = 0;

@inline
function mirNodeStart(a: CstArena, id: i32): i32 {
  if (id < 0 || id >= a.nodeCount) return -1;
  if (gMirAbsStartsPtr != 0 && id < gMirAbsStartsCount) {
    unsafe {
      return (gMirAbsStartsPtr as i32*)[id];
    }
  }
  unsafe { let n = a.nodePtr(id) as CstNode;
  return n.padLen if n.byteLen >= 0 else -1; }
}

@inline
function mirNodeEnd(a: CstArena, id: i32): i32 {
  if (id < 0 || id >= a.nodeCount) return -1;
  unsafe { let n = a.nodePtr(id) as CstNode;
  if (n.byteLen < 0) return -1;
  let s = mirNodeStart(a, id);
  return (s + n.byteLen) if s >= 0 else -1; }
}

function mirFindFirstErrorPos(a: CstArena, nodeId: i32, prevEnd: i32, depth: i32): i32 {
  if (nodeId < 0 || nodeId >= a.nodeCount || depth > 512) return -1;
  unsafe { let n = a.nodePtr(nodeId) as CstNode;
  let ns = (prevEnd + n.padLen) if n.byteLen >= 0 else -1;
  if (n.kind == CST_ERROR) {
    return ns if ns >= 0 else 0;
  }
  let ch = n.firstChild;
  let cur = ns if ns >= 0 else 0;
  while (ch >= 0 && ch < a.nodeCount) {
    let cn = a.nodePtr(ch) as CstNode;
    let found = mirFindFirstErrorPos(a, ch, cur, depth + 1);
    if (found >= 0) return found;
    if (cn.byteLen >= 0) cur = cur + cn.padLen + cn.byteLen;
    ch = cn.nextSibling;
  } }
  return -1;
}

function nodeI32(a: CstArena, data: u8*, id: i32): i32 {
  if (id < 0) return 0;
  return parseI32Span(data, mirNodeStart(a, id), mirNodeEnd(a, id));
}

function nodeI64(a: CstArena, data: u8*, id: i32): i64 {
  if (id < 0) return 0 as i64;
  return parseI64Span(data, mirNodeStart(a, id), mirNodeEnd(a, id));
}

function nodeStr(a: CstArena, data: u8*, id: i32): String {
  if (id < 0) return "";
  return parseEscapedStringSpan(data, mirNodeStart(a, id), mirNodeEnd(a, id));
}

function nodeTypeRef(a: CstArena, data: u8*, id: i32): i32 {
  if (id < 0) return 0;
  return parseTypeRefSpan(data, mirNodeStart(a, id), mirNodeEnd(a, id));
}

function nodeValRef(a: CstArena, data: u8*, id: i32): i32 {
  if (id < 0) return -1;
  return parseValRefSpan(data, mirNodeStart(a, id), mirNodeEnd(a, id));
}

function nodeBlockRef(a: CstArena, data: u8*, id: i32): i32 {
  if (id < 0) return -1;
  return parseBlockRefSpan(data, mirNodeStart(a, id), mirNodeEnd(a, id));
}

function unwrapKind(a: CstArena, id: i32, wrapKind: i32): i32 {
  if (id < 0) return -1;
  unsafe { let n = a.nodePtr(id) as CstNode;
  if (n.kind == wrapKind && n.firstChild >= 0) return n.firstChild; }
  return id;
}

class MirLowerCtx {
  arena: CstArena;
  data: u8*;
  drv: MirParserDriver;
  errOut: ByteBuffer?;
  errCount: i32;
  posOffset: i32;
  tmpStart: i32*;

  constructor(arena: CstArena, data: u8*, drv: MirParserDriver, errOut: ByteBuffer?) {
    this.arena = arena;
    this.data = data;
    this.drv = drv;
    this.errOut = errOut;
    this.errCount = 0;
    this.posOffset = 0;
    this.tmpStart = drv.tmpStart;
  }

  resetForBuffer(arena: CstArena, data: u8*, posOffset: i32): void {
    this.arena = arena;
    this.data = data;
    this.posOffset = posOffset;
  }

  fail(pos: i32, msg: u8*): void {
    this.errCount += 1;
    let adjPos = pos + this.posOffset;
    if (adjPos < 0) adjPos = 0;
    let b = new ByteBuffer(128);
    b.writeString("mir-parse @" as u8*);
    b.writeDecimalI32(adjPos);
    b.writeString(": " as u8*);
    b.writeString(msg);
    let eo = this.errOut;
    if (eo != null) {
      eo.writeBytes(b.data, b.len);
      eo.writeByte(10);
    }
  }

  lowerArgList(fn: MirFunc, argListId: i32, outStart: i32*): i32 {
    let start = fn.argCount;
    let count = 0;
    if (argListId >= 0) {
      let a = this.arena;
      let vlist = childByField(a, argListId, MIR_CST_F_ARGS);
      if (vlist >= 0) {
        unsafe { let cur = (a.nodePtr(vlist) as CstNode).firstChild;
        while (cur >= 0) {
          let cn = a.nodePtr(cur) as CstNode;
          if (cn.kind == MIR_CST_R_VAL_REF) {
            fn.pushArg(parseValRefSpan(this.data, mirNodeStart(a, cur), mirNodeEnd(a, cur)));
            count += 1;
          }
          cur = cn.nextSibling;
        } }
      }
    }
    unsafe { outStart[0] = start; }
    return count;
  }

  lowerTypeDecl(mod: MirModule, id: i32): void {
    let a = this.arena;
    let d = this.data;
    let tid = nodeTypeRef(a, d, childByField(a, id, MIR_CST_F_ID));
    let kind = nodeI32(a, d, childByField(a, id, MIR_CST_F_KIND));
    let bits = nodeI32(a, d, childByField(a, id, MIR_CST_F_BITS));
    let elem = nodeI32(a, d, childByField(a, id, MIR_CST_F_ELEM));
    let lor = nodeI32(a, d, childByField(a, id, MIR_CST_F_LOR));
    let asp = nodeI32(a, d, childByField(a, id, MIR_CST_F_SPACE));
    let es = nodeI32(a, d, childByField(a, id, MIR_CST_F_EXTRA_START));
    let ec = 0;
    let firstEs = mod.tyExtraUsed;
    let extrasNode = childByField(a, id, MIR_CST_F_EXTRAS);
    if (extrasNode >= 0) {
      unsafe { let cur = (a.nodePtr(extrasNode) as CstNode).firstChild;
      while (cur >= 0) {
        let cn = a.nodePtr(cur) as CstNode;
        let cs = mirNodeStart(a, cur);
        let ce = mirNodeEnd(a, cur);
        if (cs < ce && (d[cs] as i32) != 44) {
          mod.pushTypeExtra(parseI32Span(d, cs, ce));
          ec += 1;
        }
        cur = cn.nextSibling;
      } }
    }
    let useEs = firstEs if ec > 0 else es;
    let actualTid = mod.addRawTypeExact(kind, bits, elem, lor, asp, useEs, ec);
    if (actualTid != tid) {
      this.fail(mirNodeStart(a, id), "type ID mismatch" as u8*);
    }
  }

  lowerStructDecl(mod: MirModule, id: i32): void {
    let a = this.arena;
    let d = this.data;
    let hdr = childByField(a, id, MIR_CST_F_HEADER);
    if (hdr < 0) return;
    let nm = nodeStr(a, d, childByField(a, hdr, MIR_CST_F_NAME));
    let sz = nodeI32(a, d, childByField(a, hdr, MIR_CST_F_SIZE));
    let al = nodeI32(a, d, childByField(a, hdr, MIR_CST_F_ALIGN));
    let rp = nodeI32(a, d, childByField(a, hdr, MIR_CST_F_REPR));
    let isv = nodeI32(a, d, childByField(a, hdr, MIR_CST_F_VALUE));
    let mNode = childByField(a, hdr, MIR_CST_F_MANAGED);
    let ism = nodeI32(a, d, mNode) if mNode >= 0 else 0;
    let sid = mod.addStruct(nm.data as usize, nm.len as i32, sz, al, rp, isv);
    unsafe { mod.structIsManaged[sid] = (1 if ism != 0 else 0) as u8;

    let cur = (a.nodePtr(id) as CstNode).firstChild;
    while (cur >= 0) {
      let cn = a.nodePtr(cur) as CstNode;
      if (a.fieldOf(cur) == MIR_CST_F_FIELDS || cn.kind == MIR_CST_R_STRUCT_FIELD_DECL) {
        let fnm = nodeStr(a, d, childByField(a, cur, MIR_CST_F_NAME));
        let fty = nodeTypeRef(a, d, childByField(a, cur, MIR_CST_F_TY));
        let foff = nodeI32(a, d, childByField(a, cur, MIR_CST_F_OFF));
        let fsz = nodeI32(a, d, childByField(a, cur, MIR_CST_F_SIZE));
        mod.addStructField(sid, fnm.data as usize, fnm.len as i32, fty, foff, fsz);
      }
      cur = cn.nextSibling;
    } }
  }

  lowerFuncDecl(mod: MirModule, id: i32): void {
    let a = this.arena;
    let d = this.data;
    let nameSv = nodeStr(a, d, childByField(a, id, MIR_CST_F_NAME));
    let sigAttrs = childByField(a, id, MIR_CST_F_SIG_ATTRS);
    let layoutAttrs = childByField(a, id, MIR_CST_F_LAYOUT_ATTRS);
    let sigTy = nodeTypeRef(a, d, childByField(a, sigAttrs, MIR_CST_F_SIG));
    let retTy = nodeTypeRef(a, d, childByField(a, sigAttrs, MIR_CST_F_RET));
    let link = nodeI32(a, d, childByField(a, sigAttrs, MIR_CST_F_LINK));
    let cc = nodeI32(a, d, childByField(a, sigAttrs, MIR_CST_F_CC));
    let eff = nodeI32(a, d, childByField(a, sigAttrs, MIR_CST_F_EFF));
    let rootReg = nodeI32(a, d, childByField(a, layoutAttrs, MIR_CST_F_ROOT));
    let pstart = nodeI32(a, d, childByField(a, layoutAttrs, MIR_CST_F_PSTART));
    let sha = nodeStr(a, d, childByField(a, layoutAttrs, MIR_CST_F_SHA256));

    let wgX = 0;
    let wgY = 0;
    let wgZ = 0;
    let wgNode = childByField(a, id, MIR_CST_F_WG);
    if (wgNode >= 0) {
      wgX = nodeI32(a, d, childByField(a, wgNode, MIR_CST_F_X));
      wgY = nodeI32(a, d, childByField(a, wgNode, MIR_CST_F_Y));
      wgZ = nodeI32(a, d, childByField(a, wgNode, MIR_CST_F_Z));
    }
    let impModSv: String = "";
    let impSymSv: String = "";
    let impNode = childByField(a, id, MIR_CST_F_IMP);
    if (impNode >= 0) {
      impModSv = nodeStr(a, d, childByField(a, impNode, MIR_CST_F_IMPMOD));
      impSymSv = nodeStr(a, d, childByField(a, impNode, MIR_CST_F_IMPSYM));
    }

    let fn = new MirFunc(0, nameSv.data as usize, nameSv.len as i32, sigTy, retTy, link, cc, eff);
    fn.rootRegion = rootReg;
    fn.paramValStart = pstart;
    fn.canonicalSha256 = sha;
    fn.wgSizeX = wgX;
    fn.wgSizeY = wgY;
    fn.wgSizeZ = wgZ;
    if (impModSv.len > 0) {
      fn.impModPtr = impModSv.data as usize;
      fn.impModLen = impModSv.len as i32;
    }
    if (impSymSv.len > 0) {
      fn.impSymPtr = impSymSv.data as usize;
      fn.impSymLen = impSymSv.len as i32;
    }
    mod.addFunc(fn);

    let bld = new MirBuilder(mod, fn);
    let paramsNode = childByField(a, layoutAttrs, MIR_CST_F_PARAMS);
    if (paramsNode >= 0) {
      unsafe { let pcur = (a.nodePtr(paramsNode) as CstNode).firstChild;
      while (pcur >= 0) {
        let pcn = a.nodePtr(pcur) as CstNode;
        if (pcn.kind == MIR_CST_R_TYPE_REF) {
          bld.addFuncParam(parseTypeRefSpan(d, mirNodeStart(a, pcur), mirNodeEnd(a, pcur)));
        }
        pcur = pcn.nextSibling;
      } }
    }

    let tmpStart = this.tmpStart;
    unsafe { let cur = (a.nodePtr(id) as CstNode).firstChild;
    while (cur >= 0) {
      let cn = a.nodePtr(cur) as CstNode;
      let fid = a.fieldOf(cur);
      if (fid == MIR_CST_F_REGIONS || cn.kind == MIR_CST_R_REGION_DECL) {
        let rkind = nodeI32(a, d, childByField(a, cur, MIR_CST_F_KIND));
        let rpar = nodeI32(a, d, childByField(a, cur, MIR_CST_F_PARENT));
        let reff = nodeI32(a, d, childByField(a, cur, MIR_CST_F_EFF));
        let run = nodeI32(a, d, childByField(a, cur, MIR_CST_F_UNIF));
        let rmeta = nodeI32(a, d, childByField(a, cur, MIR_CST_F_META));
        let rdial = nodeI32(a, d, childByField(a, cur, MIR_CST_F_DIALECT));
        let nid = bld.addRegion(rkind, rpar, reff, run, rdial);
        fn.regMetaIdx[nid] = rmeta;
        if (rootReg >= 0 && nid == rootReg) fn.rootRegion = rootReg;
      } else if (fid == MIR_CST_F_BLOCKS || cn.kind == MIR_CST_R_BB_DECL) {
        this.lowerBlockDecl(fn, bld, cur, tmpStart);
      }
      cur = cn.nextSibling;
    } }
  }

  lowerBlockDecl(fn: MirFunc, bld: MirBuilder, id: i32, tmpStart: i32*): void {
    let a = this.arena;
    let d = this.data;
    let bid = nodeBlockRef(a, d, childByField(a, id, MIR_CST_F_ID));
    let regId = nodeI32(a, d, childByField(a, id, MIR_CST_F_REGION));
    let newBid = bld.addBlock(regId);
    if (newBid != bid) {
      this.fail(mirNodeStart(a, id), "block ID sequence mismatch" as u8*);
    }
    let paramsNode = childByField(a, id, MIR_CST_F_PARAMS);
    if (paramsNode >= 0) {
      unsafe { let pcur = (a.nodePtr(paramsNode) as CstNode).firstChild;
      while (pcur >= 0) {
        let pcn = a.nodePtr(pcur) as CstNode;
        if (pcn.firstChild >= 0) {
          let valNode = childByField(a, pcur, MIR_CST_F_VAL);
          let tyNode = childByField(a, pcur, MIR_CST_F_TY);
          if (valNode >= 0 && tyNode >= 0) {
            bld.addBlockParamAt(newBid, nodeValRef(a, d, valNode), nodeTypeRef(a, d, tyNode));
          }
        }
        pcur = pcn.nextSibling;
      } }
    }

    unsafe { let cur = (a.nodePtr(id) as CstNode).firstChild;
    while (cur >= 0) {
      let cn = a.nodePtr(cur) as CstNode;
      if (a.fieldOf(cur) == MIR_CST_F_ITEMS || cn.kind == MIR_CST_R_BB_ITEM) {
        let stmtId = unwrapKind(a, cur, MIR_CST_R_BB_ITEM);
        if (stmtId >= 0) {
          this.lowerBlockItem(fn, bld, newBid, stmtId, tmpStart);
        }
      }
      cur = cn.nextSibling;
    } }
  }

  lowerBlockItem(fn: MirFunc, bld: MirBuilder, bid: i32, stmtId: i32, tmpStart: i32*): void {
    let a = this.arena;
    let d = this.data;
    unsafe { let kind = (a.nodePtr(stmtId) as CstNode).kind;

    if (kind == MIR_CST_R_INST_STMT) {
      let dstNode = childByField(a, stmtId, MIR_CST_F_DST);
      let expectedDst = -1;
      if (dstNode >= 0) {
        let dChild = (a.nodePtr(dstNode) as CstNode).firstChild;
        if (dChild >= 0 && (a.nodePtr(dChild) as CstNode).kind == MIR_CST_R_VAL_REF) {
          expectedDst = nodeValRef(a, d, dChild);
        }
      }
      let ty = nodeTypeRef(a, d, childByField(a, stmtId, MIR_CST_F_TY));
      let opNode = childByField(a, stmtId, MIR_CST_F_OP);
      let opStart = 0;
      let opLen = 0;
      if (opNode >= 0) {
        let on = a.nodePtr(opNode) as CstNode;
        opStart = mirNodeStart(a, opNode);
        opLen = on.byteLen if on.byteLen >= 0 else 0;
      }
      let op = this.drv.opFromSpan((d as usize) + (opStart as usize), opLen);
      if (op < 0) {
        this.fail(opStart, "unknown MIR opcode" as u8*);
        return;
      }
      let flags = nodeI32(a, d, childByField(a, stmtId, MIR_CST_F_FLAGS));
      let extra = nodeI32(a, d, childByField(a, stmtId, MIR_CST_F_EXTRA));
      let imm = nodeI64(a, d, childByField(a, stmtId, MIR_CST_F_IMM));
      let locId = nodeI32(a, d, childByField(a, stmtId, MIR_CST_F_LOC));
      let ac = this.lowerArgList(fn, childByField(a, stmtId, MIR_CST_F_ARGS), tmpStart);
      let dst = bld.emitInstRawAt(expectedDst, op, ty, flags, extra, imm, locId, tmpStart[0], ac);

      if (dst >= 0) {
        let acur = (a.nodePtr(stmtId) as CstNode).firstChild;
        while (acur >= 0) {
          let acn = a.nodePtr(acur) as CstNode;
          if (a.fieldOf(acur) == MIR_CST_F_ANNS || acn.kind == MIR_CST_R_INST_ANN) {
            let annId = unwrapKind(a, acur, MIR_CST_R_INST_ANN);
            if (annId >= 0) {
              let ak = (a.nodePtr(annId) as CstNode).kind;
              if (ak == MIR_CST_R_VAL_META_ANN) {
                let tagId = (a.nodePtr(annId) as CstNode).firstChild;
                if (tagId < 0) { this.fail(mirNodeStart(a, annId), "expected m(...) annotation" as u8*); return; }
                let tn = a.nodePtr(tagId) as CstNode;
                let tStart = mirNodeStart(a, tagId);
                if (tn.byteLen != 1 || (d[tStart] as i32) != 109) {
                  this.fail(tStart, "expected m(...) annotation" as u8*);
                  return;
                }
                let ar = nodeI32(a, d, childByField(a, annId, MIR_CST_F_ALIAS_REGION));
                let asp = nodeI32(a, d, childByField(a, annId, MIR_CST_F_ADDR_SPACE));
                let un = nodeI32(a, d, childByField(a, annId, MIR_CST_F_UNIFORMITY));
                let sl = nodeI32(a, d, childByField(a, annId, MIR_CST_F_SEC_LABEL));
                let vf = nodeI32(a, d, childByField(a, annId, MIR_CST_F_FLAGS));
                bld.setValMeta(dst, ar, asp, un, sl, vf);
              } else if (ak == MIR_CST_R_VERIFY_META_ANN) {
                fn.ensureVerifyMeta();
                fn.vmUnitDimId[dst] = nodeI32(a, d, childByField(a, annId, MIR_CST_F_U0));
                fn.vmIntervalId[dst] = nodeI32(a, d, childByField(a, annId, MIR_CST_F_U1));
                fn.vmZonoId[dst] = nodeI32(a, d, childByField(a, annId, MIR_CST_F_U2));
                fn.vmDistId[dst] = nodeI32(a, d, childByField(a, annId, MIR_CST_F_U3));
                fn.vmCertId[dst] = nodeI32(a, d, childByField(a, annId, MIR_CST_F_U4));
                fn.vmGhostPredId[dst] = nodeI32(a, d, childByField(a, annId, MIR_CST_F_U5));
              } else if (ak == MIR_CST_R_UNCERT_META_ANN) {
                fn.ensureUncertMeta();
                fn.umDistKind[dst] = nodeI32(a, d, childByField(a, annId, MIR_CST_F_DIST_KIND)) as u8;
                fn.umLoBits[dst] = nodeI64(a, d, childByField(a, annId, MIR_CST_F_LO));
                fn.umHiBits[dst] = nodeI64(a, d, childByField(a, annId, MIR_CST_F_HI));
              }
            }
          }
          acur = acn.nextSibling;
        }
      }
      return;
    }

    if (kind == MIR_CST_R_JMP_STMT) {
      let tgt = nodeBlockRef(a, d, childByField(a, stmtId, MIR_CST_F_TARGET));
      let ac = this.lowerArgList(fn, childByField(a, stmtId, MIR_CST_F_ARGS), tmpStart);
      bld.setTermJmp(bid, tgt, tmpStart[0], ac);
      return;
    }
    if (kind == MIR_CST_R_BR_STMT) {
      let cv = nodeValRef(a, d, childByField(a, stmtId, MIR_CST_F_COND));
      let tBlk = nodeBlockRef(a, d, childByField(a, stmtId, MIR_CST_F_THEN_BLK));
      let tCnt = this.lowerArgList(fn, childByField(a, stmtId, MIR_CST_F_THEN_ARGS), tmpStart);
      let tStart = tmpStart[0];
      let eBlk = nodeBlockRef(a, d, childByField(a, stmtId, MIR_CST_F_ELSE_BLK));
      let eCnt = this.lowerArgList(fn, childByField(a, stmtId, MIR_CST_F_ELSE_ARGS), tmpStart);
      let eStart = tmpStart[0];
      bld.setTermBr(bid, cv, tBlk, tStart, tCnt, eBlk, eStart, eCnt);
      return;
    }
    if (kind == MIR_CST_R_SWITCH_STMT) {
      let cv = nodeValRef(a, d, childByField(a, stmtId, MIR_CST_F_COND));
      let defBlk = nodeBlockRef(a, d, childByField(a, stmtId, MIR_CST_F_DEFAULT_BLK));
      let swStart = fn.switchCount;
      let swCnt = 0;
      let casesNode = childByField(a, stmtId, MIR_CST_F_CASES);
      if (casesNode >= 0) {
        let ccur = (a.nodePtr(casesNode) as CstNode).firstChild;
        while (ccur >= 0) {
          let ccn = a.nodePtr(ccur) as CstNode;
          if (ccn.firstChild >= 0) {
            let vNode = childByField(a, ccur, MIR_CST_F_VAL);
            let tNode = childByField(a, ccur, MIR_CST_F_TARGET);
            if (vNode >= 0 && tNode >= 0) {
              fn.pushSwitchCase(nodeI64(a, d, vNode), nodeBlockRef(a, d, tNode));
              swCnt += 1;
            }
          }
          ccur = ccn.nextSibling;
        }
      }
      bld.setTermSwitch(bid, cv, defBlk, swStart, swCnt);
      return;
    }
    if (kind == MIR_CST_R_RET_STMT) {
      let vNode = childByField(a, stmtId, MIR_CST_F_VAL);
      let rv = nodeValRef(a, d, vNode) if vNode >= 0 else -1;
      bld.setTermRet(bid, rv);
      return;
    }
    if (kind == MIR_CST_R_YIELD_STMT) {
      let vNode = childByField(a, stmtId, MIR_CST_F_VAL);
      let yv = nodeValRef(a, d, vNode) if vNode >= 0 else -1;
      bld.setTermYield(bid, yv);
      return;
    }
    if (kind == MIR_CST_R_UNREACHABLE_STMT) {
      bld.setTermUnreachable(bid);
      return;
    }
    if (kind == MIR_CST_R_NONE_STMT) {
      fn.blkTermOp[bid] = TERM_NONE;
      return;
    }
    if (kind == MIR_CST_R_PMETA_STMT) {
      let pv = nodeValRef(a, d, childByField(a, stmtId, MIR_CST_F_VAL));
      let ar = nodeI32(a, d, childByField(a, stmtId, MIR_CST_F_ALIAS_REGION));
      let asp = nodeI32(a, d, childByField(a, stmtId, MIR_CST_F_ADDR_SPACE));
      let un = nodeI32(a, d, childByField(a, stmtId, MIR_CST_F_UNIFORMITY));
      let sl = nodeI32(a, d, childByField(a, stmtId, MIR_CST_F_SEC_LABEL));
      let vf = nodeI32(a, d, childByField(a, stmtId, MIR_CST_F_FLAGS));
      bld.setValMeta(pv, ar, asp, un, sl, vf);
      return;
    } }
  }

  lowerModuleItems(mod: MirModule, rootId: i32): void {
    let a = this.arena;
    let d = this.data;
    unsafe { let cur = (a.nodePtr(rootId) as CstNode).firstChild;
    while (cur >= 0 && this.errCount == 0) {
      let cn = a.nodePtr(cur) as CstNode;
      let itemId = unwrapKind(a, cur, MIR_CST_R_MOD_ITEM);
      if (itemId >= 0) {
        let ik = (a.nodePtr(itemId) as CstNode).kind;
        if (ik == MIR_CST_R_TYPE_DECL) {
          this.lowerTypeDecl(mod, itemId);
        } else if (ik == MIR_CST_R_STRUCT_DECL) {
          this.lowerStructDecl(mod, itemId);
        } else if (ik == MIR_CST_R_GLOBAL_DECL) {
          let gnm = nodeStr(a, d, childByField(a, itemId, MIR_CST_F_NAME));
          let gty = nodeTypeRef(a, d, childByField(a, itemId, MIR_CST_F_TY));
          let ginit = nodeI32(a, d, childByField(a, itemId, MIR_CST_F_INIT));
          let gbits = nodeI64(a, d, childByField(a, itemId, MIR_CST_F_BITS));
          let gsp = nodeI32(a, d, childByField(a, itemId, MIR_CST_F_SPACE));
          let glink = nodeI32(a, d, childByField(a, itemId, MIR_CST_F_LINK));
          let gconst = nodeI32(a, d, childByField(a, itemId, MIR_CST_F_IS_CONST));
          mod.addGlobal(gnm.data as usize, gnm.len as i32, gty, ginit, gbits, gsp, glink, gconst);
        } else if (ik == MIR_CST_R_DATA_DECL) {
          mod.dataLen = nodeI32(a, d, childByField(a, itemId, MIR_CST_F_LEN));
        } else if (ik == MIR_CST_R_STR_DECL) {
          let sid = nodeI32(a, d, childByField(a, itemId, MIR_CST_F_ID));
          let offNode = childByField(a, itemId, MIR_CST_F_OFF);
          let soff = nodeI32(a, d, offNode) if offNode >= 0 else 0;
          let sv = nodeStr(a, d, childByField(a, itemId, MIR_CST_F_VALUE));
          let actual = mod.addStringWithOffset(sv.data as usize, sv.len as i32, soff);
          if (actual != sid) this.fail(mirNodeStart(a, itemId), "string ID mismatch" as u8*);
        } else if (ik == MIR_CST_R_CERT_DECL) {
          let cid = nodeI32(a, d, childByField(a, itemId, MIR_CST_F_ID));
          let ck = nodeI32(a, d, childByField(a, itemId, MIR_CST_F_KIND));
          let cv = nodeI32(a, d, childByField(a, itemId, MIR_CST_F_VALID));
          let cloc = nodeI32(a, d, childByField(a, itemId, MIR_CST_F_LOC));
          let actual = mod.addCert(ck, cv, cloc);
          if (actual != cid) this.fail(mirNodeStart(a, itemId), "cert ID mismatch" as u8*);
        } else if (ik == MIR_CST_R_LOC_DECL) {
          let lid = nodeI32(a, d, childByField(a, itemId, MIR_CST_F_ID));
          let lf = nodeI32(a, d, childByField(a, itemId, MIR_CST_F_FILE));
          let ll = nodeI32(a, d, childByField(a, itemId, MIR_CST_F_LINE));
          let lc = nodeI32(a, d, childByField(a, itemId, MIR_CST_F_COL));
          let li = nodeI32(a, d, childByField(a, itemId, MIR_CST_F_INLINED));
          let actual = mod.addLoc(lf, ll, lc, li);
          if (actual != lid) this.fail(mirNodeStart(a, itemId), "loc ID mismatch" as u8*);
        } else if (ik == MIR_CST_R_FN_DECL) {
          this.lowerFuncDecl(mod, itemId);
        }
      }
      cur = cn.nextSibling;
    } }
  }

  lowerModule(rootId: i32): MirModule? {
    let mod = new MirModule();
    this.lowerModuleItems(mod, rootId);
    if (this.errCount > 0) return null;
    return mod;
  }
}

// ============================================================================
// String/comment-aware MIR top-level chunk framing
// ============================================================================

const MIR_CHUNK_HDR_LEN: i32 = 17; // "ir(mir) module {\n"
const MIR_DECL_CHUNK_TARGET: i32 = 16384;

function isMirIdentStart(c: i32): bool {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c == 95;
}

function isMirIdentCont(c: i32): bool {
  return isMirIdentStart(c) || (c >= 48 && c <= 57);
}

// Skips ASCII whitespace, `// ...` line comments, and `/* ... */` block comments.
// Returns `-1` on an unterminated block comment.
function skipMirWsComments(data: u8*, pos: i32, end: i32): i32 {
  let i = pos;
  while (i < end) {
    unsafe { let c = data[i] as i32;
    if (isMirWs(c)) {
      i += 1;
    } else if (c == 47 && i + 1 < end) {
      let n = data[i + 1] as i32;
      if (n == 47) {
        i += 2;
        while (i < end && (data[i] as i32) != 10) i += 1;
      } else if (n == 42) {
        i += 2;
        let closed = false;
        while (i + 1 < end) {
          if ((data[i] as i32) == 42 && (data[i + 1] as i32) == 47) {
            i += 2;
            closed = true;
            break;
          }
          i += 1;
        }
        if (!closed) return -1;
      } else {
        break;
      }
    } else {
      break;
    } }
  }
  return i;
}

// Skips a double-quoted string literal starting at `data[pos] == '"'`.
// Returns offset immediately after closing quote, or `-1` if unterminated.
function skipMirQuotedString(data: u8*, pos: i32, end: i32): i32 {
  let i = pos + 1;
  while (i < end) {
    unsafe { let c = data[i] as i32;
    if (c == 92) {
      i += 2;
      continue;
    }
    if (c == 34) return i + 1; }
    i += 1;
  }
  return -1;
}

function matchMirKw(data: u8*, pos: i32, end: i32, kw: u8*, kwLen: i32): i32 {
  let i = skipMirWsComments(data, pos, end);
  if (i < 0 || i + kwLen > end) return -1;
  for (let k = 0; k < kwLen; k += 1) {
    unsafe { if (data[i + k] != kw[k]) return -1; }
  }
  let after = i + kwLen;
  unsafe { if (after < end && isMirIdentCont(data[after] as i32)) return -1; }
  return after;
}

function matchMirChar(data: u8*, pos: i32, end: i32, ch: i32): i32 {
  let i = skipMirWsComments(data, pos, end);
  unsafe { if (i < 0 || i >= end || (data[i] as i32) != ch) return -1; }
  return i + 1;
}

// Matches `ir ( mir ) module {` and returns the offset immediately after `{`.
function matchMirModuleHeader(data: u8*, srcLen: i32): i32 {
  let p = matchMirKw(data, 0, srcLen, "ir" as u8*, 2);
  if (p < 0) return -1;
  p = matchMirChar(data, p, srcLen, 40); // '('
  if (p < 0) return -1;
  p = matchMirKw(data, p, srcLen, "mir" as u8*, 3);
  if (p < 0) return -1;
  p = matchMirChar(data, p, srcLen, 41); // ')'
  if (p < 0) return -1;
  p = matchMirKw(data, p, srcLen, "module" as u8*, 6);
  if (p < 0) return -1;
  return matchMirChar(data, p, srcLen, 123); // '{'
}

// Scans a single top-level `mod_item` starting at non-ws offset `start`.
// Stops at matching depth-0 `}` (for `fn`/`struct`) or depth-0 `;` (for single-line decls).
// Returns end offset (exclusive), or `-1` on malformed framing.
function scanMirTopItemEnd(data: u8*, start: i32, end: i32): i32 {
  let i = start;
  let depth = 0;
  let sawBrace = false;
  while (i < end) {
    unsafe { let c = data[i] as i32;
    if (c == 34) {
      i = skipMirQuotedString(data, i, end);
      if (i < 0) return -1;
      continue;
    }
    if (c == 47 && i + 1 < end) {
      let n = data[i + 1] as i32;
      if (n == 47 || n == 42) {
        i = skipMirWsComments(data, i, end);
        if (i < 0) return -1;
        continue;
      }
    }
    if (c == 123) {
      depth += 1;
      sawBrace = true;
    } else if (c == 125) {
      if (depth == 0) return -1;
      depth -= 1;
      if (depth == 0 && sawBrace) return i + 1;
    } else if (c == 59 && depth == 0 && !sawBrace) {
      return i + 1;
    } }
    i += 1;
  }
  return -1;
}

function scanMirModuleChunks(data: u8*, bodyStart: i32, srcLen: i32, out: MirChunkList): bool {
  let pos = bodyStart;
  let pendStart = -1;
  let pendEnd = -1;
  while (true) {
    let itemStart = skipMirWsComments(data, pos, srcLen);
    if (itemStart < 0 || itemStart >= srcLen) return false;
    unsafe { if ((data[itemStart] as i32) == 125) {
      // Closing module '}' — ensure only ws/comments remain until EOF.
      let tail = skipMirWsComments(data, itemStart + 1, srcLen);
      if (tail != srcLen) return false;
      if (pendStart >= 0) out.push(pendStart, pendEnd);
      return true;
    } }
    let itemEnd = scanMirTopItemEnd(data, itemStart, srcLen);
    if (itemEnd < 0) return false;
    let isFn = matchMirKw(data, itemStart, itemEnd, "fn" as u8*, 2) >= 0;
    if (isFn) {
      if (pendStart >= 0) {
        out.push(pendStart, pendEnd);
        pendStart = -1;
        pendEnd = -1;
      }
      out.push(itemStart, itemEnd);
    } else {
      if (pendStart < 0) {
        pendStart = itemStart;
        pendEnd = itemEnd;
      } else {
        pendEnd = itemEnd;
      }
      if (pendEnd - pendStart >= MIR_DECL_CHUNK_TARGET) {
        out.push(pendStart, pendEnd);
        pendStart = -1;
        pendEnd = -1;
      }
    }
    pos = itemEnd;
  }
}

function parseMirBufferInto(
  drv: MirParserDriver,
  ctx: MirLowerCtx,
  mod: MirModule,
  bufPtr: usize,
  bufLen: i32,
  posOffset: i32,
  errOut: ByteBuffer?
): bool {
  let lex = drv.lexer;
  if (lex == null) return false;
  unsafe { let tbl = drv.tblPtr as GlrTable;

  lex.resetForSource(bufPtr, bufLen);
  lex.setRecordModeSnapshots(false);
  lex.tokenize();

  let arena = drv.acquireArena(bufPtr, bufLen);
  let prevPrec = glrActivePrecTable();
  let prevComb = glrActiveCombTable();
  let prevFm = glrActiveFieldMap();
  let prevFmCnt = glrActiveFieldMapCount();
  glrSetActivePrecTable(drv.precTblPtr);
  glrSetActiveCombTable(drv.combTblPtr);
  glrSetActiveFieldMap(drv.fieldMapPtr, drv.fieldMapCount);
  let rootId = glrParse(drv.tblPtr, lex, arena, drv.termMapPtr, tbl.numTerms);
  glrSetActivePrecTable(prevPrec);
  glrSetActiveCombTable(prevComb);
  glrSetActiveFieldMap(prevFm, prevFmCnt);

  if (rootId < 0 || (arena.nodePtr(rootId) as CstNode).kind != MIR_CST_R_MIR_MODULE) {
    if (errOut != null) {
      let eo = errOut;
      eo.writeString("mir-parse @0: GLR parse failed\n" as u8*);
    }
    return false;
  }
  if (arena.hasError(rootId)) {
    let errStart = mirFindFirstErrorPos(arena, rootId, 0, 0);
    let errPos = (errStart if errStart >= 0 else 0) + posOffset;
    if (errPos < 0) errPos = 0;
    let b = new ByteBuffer(128);
    b.writeString("mir-parse @" as u8*);
    b.writeDecimalI32(errPos);
    b.writeString(": syntax error\n" as u8*);
    if (errOut != null) {
      let eo = errOut;
      eo.writeBytes(b.data, b.len);
    }
    return false;
  }

  let absCap = arena.nodeCount if arena.nodeCount > 1 else 1;
  let absBuf = alloc((absCap as usize) * 4usize);
  arena.fillAbsStarts(rootId, absBuf as i32*);
  let prevAbsPtr = gMirAbsStartsPtr;
  let prevAbsCnt = gMirAbsStartsCount;
  gMirAbsStartsPtr = absBuf;
  gMirAbsStartsCount = arena.nodeCount;
  ctx.resetForBuffer(arena, bufPtr as u8*, posOffset);
  ctx.lowerModuleItems(mod, rootId);
  gMirAbsStartsPtr = prevAbsPtr;
  gMirAbsStartsCount = prevAbsCnt; }
  return ctx.errCount == 0;
}

function parseMirWhole(drv: MirParserDriver, srcPtr: usize, srcLen: i32, errOut: ByteBuffer?): MirModule? {
  let mod = new MirModule();
  let dummyArena = drv.acquireArena(srcPtr, srcLen);
  unsafe { let ctx = new MirLowerCtx(dummyArena, srcPtr as u8*, drv, errOut);
  if (!parseMirBufferInto(drv, ctx, mod, srcPtr, srcLen, 0, errOut)) return null; }
  return mod;
}

export function parseMir(srcPtr: usize, srcLen: i32, errOut: ByteBuffer?): MirModule? {
  if (srcPtr == 0 || srcLen <= 0) {
    if (errOut != null) {
      let eo = errOut;
      eo.writeString("mir-parse @0: empty MIR input\n" as u8*);
    }
    return null;
  }
  let drv = getMirDriver();
  if (!drv.ensureLoaded()) {
    if (errOut != null) {
      let eo = errOut;
      eo.writeString("mir-parse @0: failed to load embedded mir.tblb\n" as u8*);
    }
    return null;
  }
  let lex = drv.lexer;
  if (lex == null) return null;

  unsafe { let data = srcPtr as u8*;
  let bodyStart = matchMirModuleHeader(data, srcLen);
  if (bodyStart < 0) {
    return parseMirWhole(drv, srcPtr, srcLen, errOut);
  }

  let chunks = drv.acquireChunks();
  let framed = scanMirModuleChunks(data, bodyStart, srcLen, chunks);
  if (!framed) {
    return parseMirWhole(drv, srcPtr, srcLen, errOut);
  }

  let mod = new MirModule();
  if (chunks.count == 0) {
    return mod;
  }
  let firstLen = (chunks.ends[0] - chunks.starts[0]) + MIR_CHUNK_HDR_LEN + 3;
  let dummyArena = drv.acquireArena(srcPtr, firstLen);
  let ctx = new MirLowerCtx(dummyArena, data, drv, errOut);
  for (let ci = 0; ci < chunks.count; ci += 1) {
    let cs = chunks.starts[ci];
    let ce = chunks.ends[ci];
    let clen = ce - cs;
    let cb = drv.acquireChunkBuf(MIR_CHUNK_HDR_LEN + clen + 3);
    cb.writeBytes("ir(mir) module {\n" as u8*, MIR_CHUNK_HDR_LEN as isize);
    cb.writeBytes((srcPtr + (cs as usize)) as u8*, clen as isize);
    cb.writeBytes("\n}\n" as u8*, 3 as isize);
    let ok = parseMirBufferInto(
      drv,
      ctx,
      mod,
      cb.data as usize,
      cb.len as i32,
      cs - MIR_CHUNK_HDR_LEN,
      errOut
    );
    if (!ok) {
      return null;
    }
  }
  return mod; }
}

// ============================================================================
// Structural equality checker (unchanged contract)
// ============================================================================

function eqErr(errOut: ByteBuffer?, msg: u8*): bool {
  if (errOut != null) {
    let eo = errOut;
    eo.writeString("mir-eq mismatch: " as u8*);
    eo.writeString(msg);
    eo.writeByte(10);
  }
  return false;
}

export function mirStructuralEqual(a: MirModule, b: MirModule, errOut: ByteBuffer?): bool {
  if (a.tyCount != b.tyCount) return eqErr(errOut, "tyCount" as u8*);
  for (let i = 0; i < a.tyCount; i += 1) {
    unsafe { if (!a.typeEquals(i, i) || a.tyKind[i] != b.tyKind[i] || a.tyBits[i] != b.tyBits[i] || a.tyElem[i] != b.tyElem[i] || a.tyLenOrRank[i] != b.tyLenOrRank[i] || a.tyAddrSpace[i] != b.tyAddrSpace[i] || a.tyExtraCount[i] != b.tyExtraCount[i]) {
      return eqErr(errOut, "type entry" as u8*);
    }
    let ec = a.tyExtraCount[i];
    if (ec == 0) {
      if (a.tyExtraStart[i] != b.tyExtraStart[i]) return eqErr(errOut, "type extraStart" as u8*);
    } else {
      for (let j = 0; j < ec; j += 1) {
        if (a.tyExtra[a.tyExtraStart[i] + j] != b.tyExtra[b.tyExtraStart[i] + j]) return eqErr(errOut, "type extra" as u8*);
      }
    } }
  }
  if (a.structCount != b.structCount) return eqErr(errOut, "structCount" as u8*);
  for (let i = 0; i < a.structCount; i += 1) {
    unsafe { if (a.structNameLen[i] != b.structNameLen[i] || !bytesSliceEqual(a.structNamePtr[i], a.structNameLen[i], b.structNamePtr[i], b.structNameLen[i])) {
      return eqErr(errOut, "struct name" as u8*);
    }
    if (a.structSize[i] != b.structSize[i] || a.structAlign[i] != b.structAlign[i] || a.structRepr[i] != b.structRepr[i] || a.structIsValue[i] != b.structIsValue[i] || a.structIsManaged[i] != b.structIsManaged[i] || a.structFieldCount[i] != b.structFieldCount[i]) {
      return eqErr(errOut, "struct metadata" as u8*);
    }
    for (let j = 0; j < a.structFieldCount[i]; j += 1) {
      let fa = a.structFieldStart[i] + j;
      let fb = b.structFieldStart[i] + j;
      if (a.fieldNameLen[fa] != b.fieldNameLen[fb] || !bytesSliceEqual(a.fieldNamePtr[fa], a.fieldNameLen[fa], b.fieldNamePtr[fb], b.fieldNameLen[fb])) {
        return eqErr(errOut, "field name" as u8*);
      }
      if (a.fieldTy[fa] != b.fieldTy[fb] || a.fieldOffset[fa] != b.fieldOffset[fb] || a.fieldSize[fa] != b.fieldSize[fb]) {
        return eqErr(errOut, "field metadata" as u8*);
      }
    } }
  }
  if (a.globalCount != b.globalCount) return eqErr(errOut, "globalCount" as u8*);
  for (let i = 0; i < a.globalCount; i += 1) {
    unsafe { if (a.globalNameLen[i] != b.globalNameLen[i] || !bytesSliceEqual(a.globalNamePtr[i], a.globalNameLen[i], b.globalNamePtr[i], b.globalNameLen[i])) {
      return eqErr(errOut, "global name" as u8*);
    }
    if (a.globalTy[i] != b.globalTy[i] || a.globalInitKind[i] != b.globalInitKind[i] || a.globalInitBits[i] != b.globalInitBits[i] || a.globalAddrSpace[i] != b.globalAddrSpace[i] || a.globalLinkage[i] != b.globalLinkage[i] || a.globalIsConst[i] != b.globalIsConst[i]) {
      return eqErr(errOut, "global metadata" as u8*);
    } }
  }
  if (a.dataLen != b.dataLen) return eqErr(errOut, "dataLen" as u8*);
  if (a.strCount != b.strCount) return eqErr(errOut, "strCount" as u8*);
  for (let i = 0; i < a.strCount; i += 1) {
    unsafe { if (a.strOffset[i] != b.strOffset[i] || a.strLen[i] != b.strLen[i] || !bytesSliceEqual(a.strPtr[i], a.strLen[i], b.strPtr[i], b.strLen[i])) {
      return eqErr(errOut, "string bytes" as u8*);
    } }
  }
  if (a.certCount != b.certCount) return eqErr(errOut, "certCount" as u8*);
  for (let i = 0; i < a.certCount; i += 1) {
    unsafe { if (a.certKind[i] != b.certKind[i] || a.certValid[i] != b.certValid[i] || a.certLocId[i] != b.certLocId[i]) {
      return eqErr(errOut, "cert entry" as u8*);
    } }
  }
  if (a.locCount != b.locCount) return eqErr(errOut, "locCount" as u8*);
  for (let i = 0; i < a.locCount; i += 1) {
    unsafe { if (a.locFileId[i] != b.locFileId[i] || a.locLine[i] != b.locLine[i] || a.locCol[i] != b.locCol[i] || a.locInlinedFrom[i] != b.locInlinedFrom[i]) {
      return eqErr(errOut, "loc entry" as u8*);
    } }
  }
  if (a.fnCount != b.fnCount) return eqErr(errOut, "fnCount" as u8*);
  for (let fi = 0; fi < a.fnCount; fi += 1) {
    let fa = a.getFunc(fi);
    let fb = b.getFunc(fi);
    if (fa.nameLen != fb.nameLen || !bytesSliceEqual(fa.namePtr, fa.nameLen, fb.namePtr, fb.nameLen)) return eqErr(errOut, "fn name" as u8*);
    if (fa.sigTy != fb.sigTy || fa.retTy != fb.retTy || fa.linkage != fb.linkage || fa.cc != fb.cc || fa.effectMask != fb.effectMask || fa.rootRegion != fb.rootRegion || fa.paramCount != fb.paramCount) {
      return eqErr(errOut, "fn header" as u8*);
    }
    if (fa.canonicalSha256 != fb.canonicalSha256) return eqErr(errOut, "fn sha256" as u8*);
    if (fa.wgSizeX != fb.wgSizeX || fa.wgSizeY != fb.wgSizeY || fa.wgSizeZ != fb.wgSizeZ) return eqErr(errOut, "fn wgSize" as u8*);
    if (fa.impModLen != fb.impModLen || (fa.impModLen > 0 && !bytesSliceEqual(fa.impModPtr, fa.impModLen, fb.impModPtr, fb.impModLen))) return eqErr(errOut, "fn impMod" as u8*);
    if (fa.impSymLen != fb.impSymLen || (fa.impSymLen > 0 && !bytesSliceEqual(fa.impSymPtr, fa.impSymLen, fb.impSymPtr, fb.impSymLen))) return eqErr(errOut, "fn impSym" as u8*);
    if (fa.regCount != fb.regCount) return eqErr(errOut, "regCount" as u8*);
    for (let r = 0; r < fa.regCount; r += 1) {
      unsafe { if (fa.regKind[r] != fb.regKind[r] || fa.regParent[r] != fb.regParent[r] || fa.regEffectMask[r] != fb.regEffectMask[r] || fa.regUniformity[r] != fb.regUniformity[r] || fa.regMetaIdx[r] != fb.regMetaIdx[r] || fa.regDialectId[r] != fb.regDialectId[r]) {
        return eqErr(errOut, "region entry" as u8*);
      } }
    }
    if (fa.blkCount != fb.blkCount) return eqErr(errOut, "blkCount" as u8*);
    for (let bi = 0; bi < fa.blkCount; bi += 1) {
      unsafe { if (fa.blkRegionId[bi] != fb.blkRegionId[bi] || fa.blkParamCount[bi] != fb.blkParamCount[bi] || fa.blkInstCount[bi] != fb.blkInstCount[bi]) {
        return eqErr(errOut, "block header" as u8*);
      }
      for (let pi = 0; pi < fa.blkParamCount[bi]; pi += 1) {
        let pva = fa.argPool[fa.blkParamStart[bi] + pi];
        let pvb = fb.argPool[fb.blkParamStart[bi] + pi];
        if (pva != pvb || fa.valTy[pva] != fb.valTy[pvb]) return eqErr(errOut, "block param" as u8*);
      }
      let ia = fa.blkFirstInst[bi];
      let ib = fb.blkFirstInst[bi];
      while (ia >= 0 && ib >= 0) {
        if (fa.instOp[ia] != fb.instOp[ib] || fa.instFlags[ia] != fb.instFlags[ib] || fa.instTy[ia] != fb.instTy[ib] || fa.instDstVal[ia] != fb.instDstVal[ib] || fa.instExtra[ia] != fb.instExtra[ib] || fa.getInstLocId(ia) != fb.getInstLocId(ib) || fa.instImm64[ia] != fb.instImm64[ib] || fa.instArgCount[ia] != fb.instArgCount[ib]) {
          return eqErr(errOut, "inst entry" as u8*);
        }
        let ac = fa.instArgCount[ia] as i32;
        for (let ai = 0; ai < ac; ai += 1) {
          if (fa.argPool[fa.instArgStart[ia] + ai] != fb.argPool[fb.instArgStart[ib] + ai]) return eqErr(errOut, "inst arg" as u8*);
        }
        ia = fa.instNext[ia];
        ib = fb.instNext[ib];
      }
      if (ia >= 0 || ib >= 0) return eqErr(errOut, "inst list length" as u8*);
      if (fa.blkTermOp[bi] != fb.blkTermOp[bi] || fa.blkCondVal[bi] != fb.blkCondVal[bi] || fa.blkRetVal[bi] != fb.blkRetVal[bi] || fa.blkSucc0[bi] != fb.blkSucc0[bi] || fa.blkSucc1[bi] != fb.blkSucc1[bi] || fa.blkArg0Count[bi] != fb.blkArg0Count[bi] || fa.blkArg1Count[bi] != fb.blkArg1Count[bi] || fa.blkSwitchCount[bi] != fb.blkSwitchCount[bi]) {
        return eqErr(errOut, "block terminator" as u8*);
      }
      for (let i = 0; i < fa.blkArg0Count[bi]; i += 1) {
        if (fa.argPool[fa.blkArg0Start[bi] + i] != fb.argPool[fb.blkArg0Start[bi] + i]) return eqErr(errOut, "term arg0" as u8*);
      }
      for (let i = 0; i < fa.blkArg1Count[bi]; i += 1) {
        if (fa.argPool[fa.blkArg1Start[bi] + i] != fb.argPool[fb.blkArg1Start[bi] + i]) return eqErr(errOut, "term arg1" as u8*);
      }
      for (let i = 0; i < fa.blkSwitchCount[bi]; i += 1) {
        if (fa.switchVals[fa.blkSwitchStart[bi] + i] != fb.switchVals[fb.blkSwitchStart[bi] + i] || fa.switchTargets[fa.blkSwitchStart[bi] + i] != fb.switchTargets[fb.blkSwitchStart[bi] + i]) {
          return eqErr(errOut, "switch case" as u8*);
        }
      } }
    }
    // Compare ValMeta only for live values (params + block params + dsts of linked instructions)
    // so unlinked dead gap ValIds left by DCE/SCCP/GVN don't cause false mismatches.
    for (let p = 0; p < fa.paramCount; p += 1) {
      let v = fa.paramValStart + p;
      unsafe { if (fa.valTy[v] != fb.valTy[v] || fa.getValAliasRegion(v) != fb.getValAliasRegion(v) || fa.getValAddrSpace(v) != fb.getValAddrSpace(v) || fa.getValUniformity(v) != fb.getValUniformity(v) || fa.getValSecLabel(v) != fb.getValSecLabel(v) || fa.getValFlags(v) != fb.getValFlags(v)) {
        return eqErr(errOut, "param val meta" as u8*);
      } }
    }
    for (let bi = 0; bi < fa.blkCount; bi += 1) {
      unsafe { for (let pi = 0; pi < fa.blkParamCount[bi]; pi += 1) {
        let v = fa.argPool[fa.blkParamStart[bi] + pi];
        if (fa.valTy[v] != fb.valTy[v] || fa.getValAliasRegion(v) != fb.getValAliasRegion(v) || fa.getValAddrSpace(v) != fb.getValAddrSpace(v) || fa.getValUniformity(v) != fb.getValUniformity(v) || fa.getValSecLabel(v) != fb.getValSecLabel(v) || fa.getValFlags(v) != fb.getValFlags(v)) {
          return eqErr(errOut, "block param val meta" as u8*);
        }
      }
      let ii = fa.blkFirstInst[bi];
      while (ii >= 0) {
        let v = fa.instDstVal[ii];
        if (v >= 0) {
          if (fa.valTy[v] != fb.valTy[v] || fa.getValAliasRegion(v) != fb.getValAliasRegion(v) || fa.getValAddrSpace(v) != fb.getValAddrSpace(v) || fa.getValUniformity(v) != fb.getValUniformity(v) || fa.getValSecLabel(v) != fb.getValSecLabel(v) || fa.getValFlags(v) != fb.getValFlags(v)) {
            return eqErr(errOut, "inst val meta" as u8*);
          }
        }
        ii = fa.instNext[ii];
      } }
    }
  }
  return true;
}
