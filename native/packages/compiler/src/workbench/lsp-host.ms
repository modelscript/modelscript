// SPDX-License-Identifier: AGPL-3.0-or-later
// Generic Grammar-Driven LSP Host composing hot-patchable TBLB v2 tables, GLR Parsing,
// 20 B relative-span CST Auto-Indexing, WorkspaceIndex, & Incremental LintRunner.
// Ready for `msc build-lang` and `msc lsp-lang` wiring at Gate 3.
import { alloc, scratchAlloc, scratchMark, scratchReset } from "@modelscript/std/mem/arena";
import { bytesSliceEqual, copyBytes } from "@modelscript/std/mem/bytes";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { CST_ERROR, CstArena, CstErrorMeta, CstNode, cstNodeKind } from "../parse/cst";
import { DslLexer, LEX_EOF, LEX_IDENT, Token } from "../parse/lexer";
import { glrParse, glrSetActiveCombTable, glrSetActiveFieldMap } from "../parse/glr";
import { glrSetActivePrecTable } from "../parse/disambig";
import { GlrTableView, recSetActiveCombTable, recSetActiveRecvTable } from "../parse/recovery";
import {
  GlrLsptCompKw,
  GlrLsptTable,
  GlrSemtEntry,
  GlrSymNameEntry,
  glrLoadTablesBlobLexer,
} from "../parse/table-codec";
import { QueryDb, queryDbStructureRevision, queryNew } from "@modelscript/query/query";
import {
  WorkspaceIndex,
  WsSymbol,
  wsBeginResourceUpdate,
  wsFinishResourceUpdate,
  wsLastChangedCount,
  wsLastStructuralChangedCount,
  wsLastUnchangedCount,
  wsNew,
  wsRegisterDocument,
  wsResolvePolyglotSymbol,
  wsSpecializeSymbol,
  wsSymbolAtIndex,
  wsSymbolCount,
} from "@modelscript/query/workspace-index";
import {
  LINT_STEP_DONE,
  LINT_STEP_TASK,
  LINT_STEP_YIELD,
  LintDiag,
  LintRunner,
  lintClearDiags,
  lintDiagCount,
  lintEmitDiag,
  lintNextPendingTask,
  lintRegisterRule,
  lintResetCursor,
  lintRunnerNew,
  lintSetResourceFilter,
  lintStoreSymbolCache,
} from "@modelscript/query/lint-runner";
import {
  WbRuntimeTables,
  wbNewRuntimeTables,
  wbPatchTblbIntoRuntime,
} from "./table-patcher";
import {
  WbCstIndexSchema,
  wbCstCollectOutline,
  wbCstIndexRootIntoWorkspace,
  wbCstSchemaFromLspt,
  wbCstSchemaNew,
} from "./cst-indexer";

const WB_LSP_MAX_FILES: i32 = 64;

// Document request opcodes for `wbLspHostHandleDocument`
export const WB_LSP_REQ_DID_OPEN: i32 = 1;
export const WB_LSP_REQ_DID_CHANGE: i32 = 2;
export const WB_LSP_REQ_DIAGNOSTICS: i32 = 3;
export const WB_LSP_REQ_OUTLINE: i32 = 4;
export const WB_LSP_REQ_HOVER: i32 = 5;
export const WB_LSP_REQ_SEMANTIC_TOKENS: i32 = 6;
export const WB_LSP_REQ_COMPLETIONS: i32 = 7;
export const WB_LSP_REQ_DID_CLOSE: i32 = 8;

export class WbLspFileSlot {
  fileId: i32;
  active: i32;
  version: i32;
  srcPtr: usize;
  srcLen: i32;
  arenaPtr: usize;
  rootId: i32;
  errCount: i32;
}

export class WbLspLangHost {
  rt: WbRuntimeTables;
  schema: WbCstIndexSchema;
  domainId: i32;
  identCstKind: i32;
  qdb: QueryDb;
  ws: WorkspaceIndex;
  lint: LintRunner;
  filesPtr: usize;
  fileCap: i32;

  constructor(rt: WbRuntimeTables, schema: WbCstIndexSchema, domainId: i32, identCstKind: i32) {
    this.rt = rt;
    this.schema = schema;
    this.domainId = domainId;
    this.identCstKind = identCstKind if identCstKind > 0 else LEX_IDENT;
    this.qdb = queryNew(131072);
    this.ws = wsNew(this.qdb as usize, 16384);
    this.lint = lintRunnerNew(this.ws, this.qdb as usize);
    this.fileCap = WB_LSP_MAX_FILES;
    this.filesPtr = alloc((this.fileCap as usize) * (sizeof(WbLspFileSlot) as usize));
    for (let i = 0; i < this.fileCap; i += 1) {
      unsafe {
        let s = (this.filesPtr + (i as usize) * (sizeof(WbLspFileSlot) as usize)) as WbLspFileSlot;
        s.active = 0;
        s.fileId = -1;
        s.version = 0;
        s.srcPtr = 0;
        s.srcLen = 0;
        s.arenaPtr = 0;
        s.rootId = -1;
        s.errCount = 0;
      }
    }
  }
}

function wbInternSrcBytes(srcPtr: usize, len: i32): usize {
  let dst = alloc((len + 1) as usize);
  if (len > 0 && srcPtr != 0) {
    copyBytes(dst, srcPtr, len as usize);
  }
  unsafe { (dst as u8*)[len] = 0u8; }
  return dst;
}

function wbSlotAt(host: WbLspLangHost, idx: i32): WbLspFileSlot {
  unsafe {
    return (host.filesPtr + (idx as usize) * (sizeof(WbLspFileSlot) as usize)) as WbLspFileSlot;
  }
}

function wbFindOrAllocSlot(host: WbLspLangHost, fileId: i32, create: bool): usize {
  let freeIdx = -1;
  for (let i = 0; i < host.fileCap; i += 1) {
    let slot = wbSlotAt(host, i);
    if (slot.active != 0 && slot.fileId == fileId) return slot as usize;
    if (slot.active == 0 && freeIdx < 0) freeIdx = i;
  }
  if (!create || freeIdx < 0) return 0;
  let slotNew = wbSlotAt(host, freeIdx);
  slotNew.fileId = fileId;
  slotNew.active = 1;
  slotNew.version = 0;
  return slotNew as usize;
}

function wbWriteJsonStr(out: ByteBuffer, ptr: usize, len: i32): void {
  out.writeByte(34);
  unsafe {
    let b = ptr as u8*;
    for (let i = 0; i < len; i += 1) {
      let ch = b[i] as i32;
      if (ch == 34 || ch == 92) {
        out.writeByte(92);
        out.writeByte(ch);
      } else if (ch == 10) {
        out.writeByte(92);
        out.writeByte(110);
      } else if (ch == 13) {
        out.writeByte(92);
        out.writeByte(114);
      } else if (ch == 9) {
        out.writeByte(92);
        out.writeByte(116);
      } else if (ch >= 32) {
        out.writeByte(ch);
      }
    }
  }
  out.writeByte(34);
}

function wbByteToLineCol0(srcPtr: usize, srcLen: i32, targetByte: i32, outLine: i32*, outCol: i32*): void {
  let clamped = targetByte;
  if (clamped < 0) clamped = 0;
  if (clamped > srcLen) clamped = srcLen;
  let line = 0;
  let col = 0;
  unsafe {
    let b = srcPtr as u8*;
    for (let i = 0; i < clamped; i += 1) {
      if ((b[i] as i32) == 10) {
        line += 1;
        col = 0;
      } else {
        col += 1;
      }
    }
    outLine[0] = line;
    outCol[0] = col;
  }
}

function wbIsIdentChar(ch: i32): bool {
  return (ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122) || (ch >= 48 && ch <= 57) || ch == 95;
}

function wbLookupSemtKind(rt: WbRuntimeTables, tokId: i32): i32 {
  if (rt.semtPtr == 0 || rt.semtCount <= 0) return -1;
  let sz = sizeof(GlrSemtEntry) as usize;
  for (let i = 0; i < rt.semtCount; i += 1) {
    unsafe {
      let e = (rt.semtPtr + (i as usize) * sz) as GlrSemtEntry;
      if (e.tokId == tokId) return e.semKind;
    }
  }
  return -1;
}

function wbLookupSymNameForTok(rt: WbRuntimeTables, tokId: i32): String {
  if (tokId == LEX_EOF) return "end of input";
  if (rt.symNamesPtr == 0 || rt.symNameCount <= 0) return "";
  let sz = sizeof(GlrSymNameEntry) as usize;
  for (let i = 0; i < rt.symNameCount; i += 1) {
    unsafe {
      let e = (rt.symNamesPtr + (i as usize) * sz) as GlrSymNameEntry;
      if (e.category != 0 && e.tokId == tokId && e.len > 0) {
        return String.new(e.ptr, e.len as isize);
      }
    }
  }
  return "";
}

// ============================================================================
// Host Lifecycle & Hot-Swapping
// ============================================================================

export function wbLspHostNew(
  rt: WbRuntimeTables,
  schema: WbCstIndexSchema,
  domainId: i32
): WbLspLangHost {
  let identKind = schema.identCstKind if (schema as usize) != 0 else LEX_IDENT;
  return new WbLspLangHost(rt, schema, domainId, identKind);
}

// Construct a generic LSP host directly from a raw TBLB v2 binary blob.
// Returns null-cast host (`0 as WbLspLangHost`) if validation or loading fails.
export function wbLspHostNewFromTblb(
  blobPtr: usize,
  blobLen: i32,
  domainId: i32,
  identCstKind: i32
): WbLspLangHost {
  let rt = wbNewRuntimeTables();
  let gen = wbPatchTblbIntoRuntime(rt, blobPtr, blobLen);
  if (gen <= 0) {
    unsafe { return 0 as WbLspLangHost; }
  }
  let effIdent = identCstKind if identCstKind > 0 else LEX_IDENT;
  let schema = wbCstSchemaFromLspt(rt.lsptTblPtr, effIdent);
  return new WbLspLangHost(rt, schema, domainId, effIdent);
}

// Hot-swap a new TBLB v2 grammar blob into a running LSP host without recompilation.
// Returns new table generation (> 0) or negative `WB_TBLB_ERR_*` code.
export function wbLspHostHotSwapTblb(host: WbLspLangHost, blobPtr: usize, blobLen: i32): i32 {
  if ((host as usize) == 0) return -1;
  let gen = wbPatchTblbIntoRuntime(host.rt, blobPtr, blobLen);
  if (gen <= 0) return gen;
  host.schema = wbCstSchemaFromLspt(host.rt.lsptTblPtr, host.identCstKind);
  return gen;
}

// Open or update a document: lex -> GLR parse -> emit diagnostics -> auto-index into WorkspaceIndex.
// Returns number of indexed symbols (or -1 on failure).
@alloc(ManualScratch)
export function wbLspHostOpenOrUpdateFile(
  host: WbLspLangHost,
  fileId: i32,
  src: String
): i32 {
  if ((host as usize) == 0 || (host.rt as usize) == 0 || host.rt.tblPtr == 0) return -1;
  let sp = wbFindOrAllocSlot(host, fileId, true);
  if (sp == 0) return -1;
  let slot: WbLspFileSlot;
  unsafe { slot = sp as WbLspFileSlot; }

  let srcLen = src.len as i32;
  let copySrc = wbInternSrcBytes(src.data as usize, srcLen);
  let lex = host.rt.lexer;
  if (lex == null) return -1;

  lex.resetForSource(copySrc, srcLen);
  lex.setRecordModeSnapshots(true);
  lex.tokenize();

  let initCap = srcLen / 4;
  if (initCap < 256) initCap = 256;
  let arena = new CstArena(copySrc, srcLen, initCap);

  let numTerms = 0;
  unsafe { numTerms = (host.rt.tblPtr as GlrTableView).numTerms; }

  glrSetActivePrecTable(host.rt.precTblPtr);
  glrSetActiveCombTable(host.rt.combTblPtr);
  glrSetActiveFieldMap(host.rt.fieldMapPtr, host.rt.fieldMapCount);
  recSetActiveCombTable(host.rt.combTblPtr);
  recSetActiveRecvTable(host.rt.recvTblPtr);

  let rootId = glrParse(host.rt.tblPtr, lex, arena, host.rt.termMapPtr, numTerms);

  // Collect CST syntax error diagnostics using exact absolute spans (`fillAbsStarts`)
  lintClearDiags(host.lint);
  let errCount = 0;
  let cnt = arena.nodeCount;
  if (cnt > 0 && rootId >= 0) {
    let scMk = scratchMark();
    let absStarts: i32*;
    unsafe { absStarts = scratchAlloc((cnt as usize) * 4) as i32*; }
    arena.fillAbsStarts(rootId, absStarts);
    for (let i = 0; i < cnt; i += 1) {
      let n: CstNode;
      let nStart = -1;
      unsafe {
        n = arena.nodePtr(i) as CstNode;
        nStart = absStarts[i];
      }
      if (cstNodeKind(n) == CST_ERROR) {
        errCount += 1;
        let st = nStart if nStart >= 0 else 0;
        let en = (st + n.byteLen) if n.byteLen >= 0 else st;
        let msg = "Syntax error";
        let metaPtr = arena.findErrorMeta(i);
        if (metaPtr == 0) metaPtr = arena.findErrorMetaBySpan(st, en);
        if (metaPtr != 0) {
          let foundTok = 0;
          unsafe { foundTok = (metaPtr as CstErrorMeta).foundTokId; }
          let nm = wbLookupSymNameForTok(host.rt, foundTok);
          if (nm.len > 0) {
            let mb = new ByteBuffer(64);
            mb.writeString("Unexpected '" as u8*);
            mb.writeView(nm);
            mb.writeByte(39);
            msg = mb.toView();
          }
        }
        lintEmitDiag(
          host.lint,
          -1,
          1001,
          1,
          st,
          en,
          -1,
          -1,
          -1,
          1001,
          msg.data as usize,
          msg.len as i32
        );
      }
    }
    scratchReset(scMk);
  }

  slot.fileId = fileId;
  slot.active = 1;
  slot.version += 1;
  slot.srcPtr = copySrc;
  slot.srcLen = srcLen;
  slot.arenaPtr = arena as usize;
  slot.rootId = rootId;
  slot.errCount = errCount;

  wsRegisterDocument(host.ws, fileId, copySrc, srcLen, arena as usize, rootId);
  if ((host.schema as usize) != 0 && rootId >= 0) {
    return wbCstIndexRootIntoWorkspace(arena, rootId, host.schema, host.ws, fileId, host.domainId);
  }
  return 0;
}

export function wbLspHostCloseFile(host: WbLspLangHost, fileId: i32): i32 {
  if ((host as usize) == 0) return 0;
  wsBeginResourceUpdate(host.ws, fileId);
  let removed = wsFinishResourceUpdate(host.ws, fileId);
  let sp = wbFindOrAllocSlot(host, fileId, false);
  if (sp != 0) {
    unsafe {
      let slot = sp as WbLspFileSlot;
      slot.active = 0;
      slot.arenaPtr = 0;
      slot.rootId = -1;
      slot.errCount = 0;
    }
  }
  return removed;
}

// ============================================================================
// Grammar-Driven LSP Feature Providers (JSON Output)
// ============================================================================

@alloc(ManualScratch)
export function wbLspHostDiagnosticsJson(host: WbLspLangHost, fileId: i32, out: ByteBuffer): i32 {
  out.writeByte(91); // '['
  if ((host as usize) == 0) {
    out.writeByte(93);
    return 0;
  }
  let sp = wbFindOrAllocSlot(host, fileId, false);
  let srcPtr: usize = 0;
  let srcLen = 0;
  if (sp != 0) {
    unsafe {
      let slot = sp as WbLspFileSlot;
      srcPtr = slot.srcPtr;
      srcLen = slot.srcLen;
    }
  }
  let diagCnt = lintDiagCount(host.lint);
  let scMk = scratchMark();
  let l0: i32*;
  let c0: i32*;
  let l1: i32*;
  let c1: i32*;
  unsafe {
    l0 = scratchAlloc(4) as i32*;
    c0 = scratchAlloc(4) as i32*;
    l1 = scratchAlloc(4) as i32*;
    c1 = scratchAlloc(4) as i32*;
  }

  for (let i = 0; i < diagCnt; i += 1) {
    let d: LintDiag;
    unsafe {
      d = (host.lint.diagsPtr + (i as usize) * (sizeof(LintDiag) as usize)) as LintDiag;
    }
    if (srcPtr != 0) {
      wbByteToLineCol0(srcPtr, srcLen, d.startOffset, l0, c0);
      wbByteToLineCol0(srcPtr, srcLen, d.endOffset, l1, c1);
    } else {
      unsafe { l0[0] = 0; c0[0] = 0; l1[0] = 0; c1[0] = 0; }
    }
    let dl0 = 0;
    let dc0 = 0;
    let dl1 = 0;
    let dc1 = 0;
    unsafe { dl0 = l0[0]; dc0 = c0[0]; dl1 = l1[0]; dc1 = c1[0]; }
    if (i > 0) out.writeByte(44);
    out.writeString("{\"range\":{\"start\":{\"line\":" as u8*);
    out.writeDecimalI32(dl0);
    out.writeString(",\"character\":" as u8*);
    out.writeDecimalI32(dc0);
    out.writeString("},\"end\":{\"line\":" as u8*);
    out.writeDecimalI32(dl1);
    out.writeString(",\"character\":" as u8*);
    out.writeDecimalI32(dc1);
    out.writeString("}},\"severity\":" as u8*);
    out.writeDecimalI32(d.severity);
    out.writeString(",\"code\":" as u8*);
    out.writeDecimalI32(d.code);
    out.writeString(",\"message\":" as u8*);
    if (d.msgOff >= 0 && d.msgLen > 0) {
      unsafe { wbWriteJsonStr(out, (host.lint.strSlabPtr as usize) + (d.msgOff as usize), d.msgLen); }
    } else {
      out.writeString("\"Diagnostic\"" as u8*);
    }
    out.writeByte(125);
  }
  scratchReset(scMk);
  out.writeByte(93);
  return diagCnt;
}

export function wbLspHostOutlineJson(host: WbLspLangHost, fileId: i32, out: ByteBuffer): i32 {
  if ((host as usize) == 0) {
    out.writeString("[]" as u8*);
    return 0;
  }
  let sp = wbFindOrAllocSlot(host, fileId, false);
  if (sp == 0) {
    out.writeString("[]" as u8*);
    return 0;
  }
  let slot: WbLspFileSlot;
  unsafe { slot = sp as WbLspFileSlot; }
  if (slot.arenaPtr == 0 || slot.rootId < 0) {
    out.writeString("[]" as u8*);
    return 0;
  }
  let arena: CstArena;
  unsafe { arena = slot.arenaPtr as CstArena; }
  return wbCstCollectOutline(arena, slot.rootId, host.schema, out);
}

export function wbLspHostHoverJson(
  host: WbLspLangHost,
  fileId: i32,
  cursorByte: i32,
  out: ByteBuffer
): i32 {
  if ((host as usize) == 0) {
    out.writeString("null" as u8*);
    return 0;
  }
  let sp = wbFindOrAllocSlot(host, fileId, false);
  if (sp == 0) {
    out.writeString("null" as u8*);
    return 0;
  }
  let slot: WbLspFileSlot;
  unsafe { slot = sp as WbLspFileSlot; }
  if (slot.srcPtr == 0 || slot.srcLen <= 0) {
    out.writeString("null" as u8*);
    return 0;
  }
  let pos = cursorByte;
  if (pos < 0) pos = 0;
  if (pos >= slot.srcLen) pos = slot.srcLen - 1;

  // Expand identifier under cursor
  let wsStart = pos;
  let wsEnd = pos;
  unsafe {
    let b = slot.srcPtr as u8*;
    while (wsStart > 0 && wbIsIdentChar(b[wsStart - 1] as i32)) wsStart -= 1;
    while (wsEnd < slot.srcLen && wbIsIdentChar(b[wsEnd] as i32)) wsEnd += 1;
  }
  let wordLen = wsEnd - wsStart;
  if (wordLen <= 0) {
    out.writeString("null" as u8*);
    return 0;
  }
  let wordPtr = slot.srcPtr + (wsStart as usize);

  // Match against indexed workspace symbols first
  for (let i = 0; i < host.ws.symbolCount; i += 1) {
    let sym = wsSymbolAtIndex(host.ws, i);
    if ((sym as usize) == 0 || sym.resourceId != fileId) continue;
    if (sym.nameLen == wordLen && sym.nameOff >= 0) {
      if (bytesSliceEqual(host.ws.strSlabPtr + (sym.nameOff as usize), sym.nameLen as usize, wordPtr, wordLen as usize)) {
        out.writeString("{\"contents\":{\"kind\":\"markdown\",\"value\":" as u8*);
        let mb = new ByteBuffer(128);
        mb.writeString("symbol " as u8*);
        if (sym.fqnOff >= 0 && sym.fqnLen > 0) {
          unsafe { mb.writeBytes((host.ws.strSlabPtr + (sym.fqnOff as usize)) as u8*, sym.fqnLen as isize); }
        } else {
          unsafe { mb.writeBytes(wordPtr as u8*, wordLen as isize); }
        }
        mb.writeString(" (kind " as u8*);
        mb.writeDecimalI32(sym.ruleKind);
        mb.writeByte(41);
        wbWriteJsonStr(out, mb.data as usize, mb.len as i32);
        out.writeString("},\"symbolId\":" as u8*);
        out.writeDecimalI32(sym.id);
        out.writeByte(125);
        return 1;
      }
    }
  }

  // Fallback: check LSPT keyword metadata
  if (host.rt.lsptTblPtr != 0) {
    let ltPtr = host.rt.lsptTblPtr;
    let kwCount = 0;
    let kwsPtr: usize = 0;
    unsafe {
      let lt = ltPtr as GlrLsptTable;
      kwCount = lt.compKwCount;
      kwsPtr = lt.compKwsPtr;
    }
    if (kwsPtr != 0 && kwCount > 0) {
      let kSz = sizeof(GlrLsptCompKw) as usize;
      for (let i = 0; i < kwCount; i += 1) {
        let kp: usize = 0;
        let kl = 0;
        let kk = 0;
        unsafe {
          let ke = (kwsPtr + (i as usize) * kSz) as GlrLsptCompKw;
          kp = ke.ptr;
          kl = ke.len;
          kk = ke.compKind;
        }
        if (kl == wordLen && bytesSliceEqual(kp, kl as usize, wordPtr, wordLen as usize)) {
          out.writeString("{\"contents\":{\"kind\":\"markdown\",\"value\":" as u8*);
          let mb = new ByteBuffer(64);
          mb.writeString(("type " as u8*) if kk == 25 else ("keyword " as u8*));
          unsafe { mb.writeBytes(wordPtr as u8*, wordLen as isize); }
          wbWriteJsonStr(out, mb.data as usize, mb.len as i32);
          out.writeString("}}" as u8*);
          return 1;
        }
      }
    }
  }

  out.writeString("null" as u8*);
  return 0;
}

// Emit delta-encoded LSP semantic tokens (`{"data":[dl,ds,len,type,mods,...]}`) from TBLB `SEMT` metadata.
@alloc(ManualScratch)
export function wbLspHostSemanticTokensJson(host: WbLspLangHost, fileId: i32, out: ByteBuffer): i32 {
  out.writeString("{\"data\":[" as u8*);
  if ((host as usize) == 0 || host.rt.blobPtr == 0 || host.rt.blobLen <= 0) {
    out.writeString("]}" as u8*);
    return 0;
  }
  let sp = wbFindOrAllocSlot(host, fileId, false);
  if (sp == 0) {
    out.writeString("]}" as u8*);
    return 0;
  }
  let slot: WbLspFileSlot;
  unsafe { slot = sp as WbLspFileSlot; }
  if (slot.srcPtr == 0 || slot.srcLen <= 0) {
    out.writeString("]}" as u8*);
    return 0;
  }

  // Fresh auxiliary lexer so incremental parser snapshots are never disturbed
  let lex = new DslLexer(0, 0);
  glrLoadTablesBlobLexer(String.new(host.rt.blobPtr, host.rt.blobLen as isize), lex);
  lex.resetForSource(slot.srcPtr, slot.srcLen);
  lex.setRecordTrivia(false);
  lex.setRecordModeSnapshots(false);
  lex.tokenize();

  let scMk = scratchMark();
  let lOut: i32*;
  let cOut: i32*;
  unsafe {
    lOut = scratchAlloc(4) as i32*;
    cOut = scratchAlloc(4) as i32*;
  }

  let prevLine = 0;
  let prevCol = 0;
  let emitted = 0;
  for (let i = 0; i < lex.tokCount; i += 1) {
    let tok: Token;
    unsafe { tok = lex.tokenAt(i) as Token; }
    if (tok.kind == LEX_EOF) break;
    let tokLen = tok.end - tok.start;
    if (tokLen <= 0) continue;
    let semKind = wbLookupSemtKind(host.rt, tok.kind);
    if (semKind < 0) continue;

    wbByteToLineCol0(slot.srcPtr, slot.srcLen, tok.start, lOut, cOut);
    let ln = 0;
    let cl = 0;
    unsafe { ln = lOut[0]; cl = cOut[0]; }
    let dLine = ln - prevLine;
    let dCol = (cl - prevCol) if dLine == 0 else cl;
    if (emitted > 0) out.writeByte(44);
    out.writeDecimalI32(dLine);
    out.writeByte(44);
    out.writeDecimalI32(dCol);
    out.writeByte(44);
    out.writeDecimalI32(tokLen);
    out.writeByte(44);
    out.writeDecimalI32(semKind);
    out.writeString(",0" as u8*);
    prevLine = ln;
    prevCol = cl;
    emitted += 1;
  }
  scratchReset(scMk);
  out.writeString("]}" as u8*);
  return emitted;
}

// Emit completion items JSON combining TBLB `LSPT` keywords and indexed workspace symbols matching prefix.
export function wbLspHostCompletionsJson(
  host: WbLspLangHost,
  fileId: i32,
  cursorByte: i32,
  out: ByteBuffer
): i32 {
  out.writeByte(91); // '['
  if ((host as usize) == 0) {
    out.writeByte(93);
    return 0;
  }
  let sp = wbFindOrAllocSlot(host, fileId, false);
  let prefPtr: usize = 0;
  let prefLen = 0;
  if (sp != 0) {
    let slot: WbLspFileSlot;
    unsafe { slot = sp as WbLspFileSlot; }
    if (slot.srcPtr != 0 && slot.srcLen > 0) {
      let pos = cursorByte;
      if (pos < 0) pos = 0;
      if (pos > slot.srcLen) pos = slot.srcLen;
      let start = pos;
      unsafe {
        let b = slot.srcPtr as u8*;
        while (start > 0 && wbIsIdentChar(b[start - 1] as i32)) start -= 1;
      }
      prefPtr = slot.srcPtr + (start as usize);
      prefLen = pos - start;
    }
  }

  let emitted = 0;
  // 1. Keywords from TBLB LSPT section
  if (host.rt.lsptTblPtr != 0) {
    let kwCount = 0;
    let kwsPtr: usize = 0;
    unsafe {
      let lt = host.rt.lsptTblPtr as GlrLsptTable;
      kwCount = lt.compKwCount;
      kwsPtr = lt.compKwsPtr;
    }
    if (kwsPtr != 0 && kwCount > 0) {
      let kSz = sizeof(GlrLsptCompKw) as usize;
      for (let i = 0; i < kwCount; i += 1) {
        let kp: usize = 0;
        let kl = 0;
        let kk = 14;
        unsafe {
          let ke = (kwsPtr + (i as usize) * kSz) as GlrLsptCompKw;
          kp = ke.ptr;
          kl = ke.len;
          kk = ke.compKind;
        }
        if (kl <= 0) continue;
        if (prefLen > 0 && (kl < prefLen || !bytesSliceEqual(kp, prefLen as usize, prefPtr, prefLen as usize))) {
          continue;
        }
        if (emitted > 0) out.writeByte(44);
        out.writeString("{\"label\":" as u8*);
        wbWriteJsonStr(out, kp, kl);
        out.writeString(",\"kind\":" as u8*);
        out.writeDecimalI32(kk);
        out.writeByte(125);
        emitted += 1;
      }
    }
  }

  // 2. Workspace symbols
  for (let i = 0; i < host.ws.symbolCount; i += 1) {
    let sym = wsSymbolAtIndex(host.ws, i);
    if ((sym as usize) == 0 || sym.nameOff < 0 || sym.nameLen <= 0) continue;
    let np = host.ws.strSlabPtr + (sym.nameOff as usize);
    let nl = sym.nameLen;
    if (prefLen > 0 && (nl < prefLen || !bytesSliceEqual(np, prefLen as usize, prefPtr, prefLen as usize))) {
      continue;
    }
    if (emitted > 0) out.writeByte(44);
    out.writeString("{\"label\":" as u8*);
    wbWriteJsonStr(out, np, nl);
    out.writeString(",\"kind\":6}" as u8*);
    emitted += 1;
  }

  out.writeByte(93);
  return emitted;
}

// Unified entrypoint for `msc lsp-lang`: dispatches lifecycle and feature requests.
export function wbLspHostHandleDocument(
  host: WbLspLangHost,
  reqKind: i32,
  fileId: i32,
  src: String,
  cursorByte: i32,
  out: ByteBuffer
): i32 {
  if ((host as usize) == 0) return -1;
  if (reqKind == WB_LSP_REQ_DID_OPEN || reqKind == WB_LSP_REQ_DID_CHANGE) {
    let indexed = wbLspHostOpenOrUpdateFile(host, fileId, src);
    if ((out as usize) != 0) {
      return wbLspHostDiagnosticsJson(host, fileId, out);
    }
    return indexed;
  }
  if (reqKind == WB_LSP_REQ_DID_CLOSE) {
    return wbLspHostCloseFile(host, fileId);
  }
  if (reqKind == WB_LSP_REQ_DIAGNOSTICS) {
    return wbLspHostDiagnosticsJson(host, fileId, out);
  }
  if (reqKind == WB_LSP_REQ_OUTLINE) {
    return wbLspHostOutlineJson(host, fileId, out);
  }
  if (reqKind == WB_LSP_REQ_HOVER) {
    return wbLspHostHoverJson(host, fileId, cursorByte, out);
  }
  if (reqKind == WB_LSP_REQ_SEMANTIC_TOKENS) {
    return wbLspHostSemanticTokensJson(host, fileId, out);
  }
  if (reqKind == WB_LSP_REQ_COMPLETIONS) {
    return wbLspHostCompletionsJson(host, fileId, cursorByte, out);
  }
  return -1;
}

// ============================================================================
// Incremental Query & Lint Introspection Helpers
// ============================================================================

export function wbLspHostSyntaxErrorCount(host: WbLspLangHost, fileId: i32): i32 {
  if ((host as usize) == 0) return 0;
  let sp = wbFindOrAllocSlot(host, fileId, false);
  if (sp == 0) return 0;
  unsafe { return (sp as WbLspFileSlot).errCount; }
}

export function wbLspHostDiagCount(host: WbLspLangHost): i32 {
  if ((host as usize) == 0) return 0;
  return lintDiagCount(host.lint);
}

export function wbLspHostFindSymbol(host: WbLspLangHost, fqn: String): i32 {
  if ((host as usize) == 0 || fqn.len <= 0) return -1;
  return wsResolvePolyglotSymbol(host.ws, fqn.data as usize, fqn.len as i32, host.domainId);
}

export function wbLspHostRegisterLintRule(host: WbLspLangHost, ruleId: i32): i32 {
  if ((host as usize) == 0) return -1;
  return lintRegisterRule(host.lint, -1, ruleId, 1, 1, "rule" as usize, 4);
}

@alloc(ManualScratch)
export function wbLspHostStepLints(host: WbLspLangHost, budget: i32): i32 {
  if ((host as usize) == 0) return 0;
  let scMk = scratchMark();
  let outSym: i32*;
  let outLint: i32*;
  unsafe {
    outSym = scratchAlloc(4) as i32*;
    outLint = scratchAlloc(4) as i32*;
  }
  lintResetCursor(host.lint);
  let processed = 0;
  let maxSteps = budget if budget > 0 else 16;
  for (let i = 0; i < maxSteps; i += 1) {
    let st = lintNextPendingTask(host.lint, 1, maxSteps, outSym, outLint);
    if (st == LINT_STEP_DONE || st == LINT_STEP_YIELD) break;
    if (st == LINT_STEP_TASK) {
      let sid = 0;
      let lid = 0;
      unsafe { sid = outSym[0]; lid = outLint[0]; }
      lintStoreSymbolCache(host.lint, sid, lid, 1, 0, 0);
      processed += 1;
    }
  }
  scratchReset(scMk);
  return processed;
}

export function wbLspHostStepFileLints(host: WbLspLangHost, fileId: i32, budget: i32): i32 {
  if ((host as usize) == 0) return 0;
  lintSetResourceFilter(host.lint, fileId);
  let n = wbLspHostStepLints(host, budget);
  lintSetResourceFilter(host.lint, -1);
  return n;
}

export function wbLspHostSymbolCount(host: WbLspLangHost): i32 {
  if ((host as usize) == 0) return 0;
  return wsSymbolCount(host.ws);
}

export function wbLspHostLastChangedCount(host: WbLspLangHost): i32 {
  if ((host as usize) == 0) return 0;
  return wsLastChangedCount(host.ws);
}

export function wbLspHostLastUnchangedCount(host: WbLspLangHost): i32 {
  if ((host as usize) == 0) return 0;
  return wsLastUnchangedCount(host.ws);
}

export function wbLspHostLastStructuralChanged(host: WbLspLangHost): i32 {
  if ((host as usize) == 0) return 0;
  return wsLastStructuralChangedCount(host.ws);
}

export function wbLspHostStructureRevision(host: WbLspLangHost): i32 {
  if ((host as usize) == 0) return 0;
  return queryDbStructureRevision(host.qdb);
}

export function wbLspHostSpecializeSymbol(host: WbLspLangHost, baseSymId: i32, argsHash: i32): i32 {
  if ((host as usize) == 0) return 0;
  return wsSpecializeSymbol(host.ws, baseSymId, argsHash);
}
