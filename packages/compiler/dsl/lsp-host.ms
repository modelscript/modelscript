// SPDX-License-Identifier: AGPL-3.0-or-later
// Generic Language-Agnostic WASM LSP Host composing GLR Parsing, CST Auto-Indexing,
// WorkspaceIndex, Incremental LintRunner, and Unparser Formatting.
import { alloc } from "../stage0/arena";
import {
  dslAddKeyword,
  dslAddLineComment,
  dslAddOp,
  dslEnableIndentScanner,
  dslNewLexer,
  dslSetCaseInsensitive,
  dslSetDefaultComments,
  dslTokenize,
} from "./automata";
import { cstIndexRootIntoWorkspace } from "./cst-indexer";
import { glrParse } from "./glr-runtime";
import { CST_ERROR, CstArena, CstNode, cstNewArena, cstNodePtr } from "./linear-cst";
import { unparseCst } from "./unparser";
import { queryDbStructureRevision, queryNew } from "../std/incremental/query";
import {
  wsBeginResourceUpdate,
  wsFinishResourceUpdate,
  wsLastChangedCount,
  wsLastStructuralChangedCount,
  wsLastUnchangedCount,
  wsNew,
  wsRegisterDocument,
  wsResolvePolyglotSymbol,
  wsSpecializeSymbol,
  wsSymbolCount,
} from "../std/incremental/workspace-index";
import {
  LINT_STEP_DONE,
  LINT_STEP_TASK,
  LINT_STEP_YIELD,
  lintClearDiags,
  lintDiagCount,
  lintEmitDiag,
  lintEvictSymbolDiags,
  lintNextPendingTask,
  lintRegisterRule,
  lintResetCursor,
  lintRunnerNew,
  lintSetResourceFilter,
  lintStoreSymbolCache,
} from "../std/incremental/lint-runner";

const LSP_HOST_MAX_FILES: i32 = 64;

struct LspStrRule {
  ptr: usize;
  len: i32;
  arg: i32;
  next: usize;
}

export struct LspFileSlot {
  fileId: i32;
  active: i32;
  srcPtr: usize;
  srcLen: i32;
  arenaPtr: usize;
  rootId: i32;
  errCount: i32;
}

export struct LspLangHost {
  tblPtr: usize;
  termMapPtr: usize;
  termMapCount: i32;
  schemaPtr: usize;
  domainId: i32;
  qdbPtr: usize;
  wsPtr: usize;
  lintPtr: usize;
  kwHead: usize;
  opHead: usize;
  commentHead: usize;
  caseInsensitive: i32;
  defaultComments: i32;
  indentEnabled: i32;
  filesPtr: usize;
}

function internHostBytes(srcPtr: usize, len: i32): usize {
  let dst: usize = alloc(len + 1);
  for (let i: i32 = 0; i < len; i++) {
    store<u8>(dst + (i as usize), load<u8>(srcPtr + (i as usize)));
  }
  store<u8>(dst + (len as usize), 0);
  return dst;
}

function lspSlotPtr(h: LspLangHost, idx: i32): usize {
  return h.filesPtr + ((idx * sizeof(LspFileSlot)) as usize);
}

function lspFindOrAllocSlot(h: LspLangHost, fileId: i32, create: bool): usize {
  let freeIdx: i32 = -1;
  for (let i: i32 = 0; i < LSP_HOST_MAX_FILES; i++) {
    let sp: usize = lspSlotPtr(h, i);
    let slot: LspFileSlot = changetype<LspFileSlot>(sp);
    if (slot.active != 0 && slot.fileId == fileId) return sp;
    if (slot.active == 0 && freeIdx < 0) freeIdx = i;
  }
  if (!create || freeIdx < 0) return 0;
  let spNew: usize = lspSlotPtr(h, freeIdx);
  let slotNew: LspFileSlot = changetype<LspFileSlot>(spNew);
  slotNew.fileId = fileId;
  slotNew.active = 1;
  return spNew;
}

export function lspHostNew(
  tblPtr: usize,
  termMapPtr: usize,
  termMapCount: i32,
  schemaPtr: usize,
  domainId: i32
): usize {
  let hp: usize = alloc(sizeof(LspLangHost));
  let h: LspLangHost = changetype<LspLangHost>(hp);
  h.tblPtr = tblPtr;
  h.termMapPtr = termMapPtr;
  h.termMapCount = termMapCount;
  h.schemaPtr = schemaPtr;
  h.domainId = domainId;
  h.qdbPtr = queryNew(131072);
  h.wsPtr = wsNew(h.qdbPtr, 16384);
  h.lintPtr = lintRunnerNew(h.wsPtr, h.qdbPtr);
  h.kwHead = 0;
  h.opHead = 0;
  h.commentHead = 0;
  h.caseInsensitive = 0;
  h.defaultComments = 1;
  h.indentEnabled = 0;
  h.filesPtr = alloc(LSP_HOST_MAX_FILES * sizeof(LspFileSlot));
  for (let i: i32 = 0; i < LSP_HOST_MAX_FILES; i++) {
    changetype<LspFileSlot>(lspSlotPtr(h, i)).active = 0;
  }
  return hp;
}

export function lspHostAddKeyword(hostPtr: usize, kwPtr: usize, kwLen: i32, kind: i32): void {
  if (hostPtr == 0 || kwPtr == 0 || kwLen <= 0) return;
  let h: LspLangHost = changetype<LspLangHost>(hostPtr);
  let rPtr: usize = alloc(sizeof(LspStrRule));
  let r: LspStrRule = changetype<LspStrRule>(rPtr);
  r.ptr = internHostBytes(kwPtr, kwLen);
  r.len = kwLen;
  r.arg = kind;
  r.next = h.kwHead;
  h.kwHead = rPtr;
}

export function lspHostAddOp(hostPtr: usize, opPtr: usize, opLen: i32, kind: i32): void {
  if (hostPtr == 0 || opPtr == 0 || opLen <= 0) return;
  let h: LspLangHost = changetype<LspLangHost>(hostPtr);
  let rPtr: usize = alloc(sizeof(LspStrRule));
  let r: LspStrRule = changetype<LspStrRule>(rPtr);
  r.ptr = internHostBytes(opPtr, opLen);
  r.len = opLen;
  r.arg = kind;
  r.next = h.opHead;
  h.opHead = rPtr;
}

export function lspHostSetLexerOpts(
  hostPtr: usize,
  caseInsensitive: i32,
  defaultComments: i32,
  indentEnabled: i32
): void {
  if (hostPtr == 0) return;
  let h: LspLangHost = changetype<LspLangHost>(hostPtr);
  h.caseInsensitive = caseInsensitive != 0 ? 1 : 0;
  h.defaultComments = defaultComments != 0 ? 1 : 0;
  h.indentEnabled = indentEnabled != 0 ? 1 : 0;
}

export function lspHostAddLineComment(hostPtr: usize, ptr: usize, len: i32, col0Only: i32): void {
  if (hostPtr == 0 || ptr == 0 || len <= 0) return;
  let h: LspLangHost = changetype<LspLangHost>(hostPtr);
  let rPtr: usize = alloc(sizeof(LspStrRule));
  let r: LspStrRule = changetype<LspStrRule>(rPtr);
  r.ptr = internHostBytes(ptr, len);
  r.len = len;
  r.arg = col0Only != 0 ? 1 : 0;
  r.next = h.commentHead;
  h.commentHead = rPtr;
}

export function lspHostOpenOrUpdateFile(hostPtr: usize, fileId: i32, srcPtr: usize, srcLen: i32): i32 {
  if (hostPtr == 0 || srcPtr == 0 || srcLen < 0) return -1;
  let h: LspLangHost = changetype<LspLangHost>(hostPtr);
  let sp: usize = lspFindOrAllocSlot(h, fileId, true);
  if (sp == 0) return -1;
  let slot: LspFileSlot = changetype<LspFileSlot>(sp);

  let copySrc: usize = internHostBytes(srcPtr, srcLen);
  let lexPtr: usize = dslNewLexer(copySrc, srcLen);
  dslSetCaseInsensitive(lexPtr, h.caseInsensitive);
  dslSetDefaultComments(lexPtr, h.defaultComments);
  dslEnableIndentScanner(lexPtr, h.indentEnabled);

  let kw: usize = h.kwHead;
  while (kw != 0) {
    let kr: LspStrRule = changetype<LspStrRule>(kw);
    dslAddKeyword(lexPtr, kr.ptr, kr.len, kr.arg);
    kw = kr.next;
  }
  let op: usize = h.opHead;
  while (op != 0) {
    let orr: LspStrRule = changetype<LspStrRule>(op);
    dslAddOp(lexPtr, orr.ptr, orr.len, orr.arg);
    op = orr.next;
  }
  let lc: usize = h.commentHead;
  while (lc != 0) {
    let lcr: LspStrRule = changetype<LspStrRule>(lc);
    dslAddLineComment(lexPtr, lcr.ptr, lcr.len, lcr.arg);
    lc = lcr.next;
  }

  dslTokenize(lexPtr);
  let arenaPtr: usize = cstNewArena(copySrc, srcLen, 1024);
  let rootId: i32 = glrParse(h.tblPtr, lexPtr, arenaPtr, h.termMapPtr, h.termMapCount);

  lintClearDiags(h.lintPtr);
  let errCount: i32 = 0;
  let arena: CstArena = changetype<CstArena>(arenaPtr);
  for (let i: i32 = 0; i < arena.nodeCount; i++) {
    let n: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, i));
    if (n.kind == CST_ERROR) {
      errCount += 1;
      lintEmitDiag(
        h.lintPtr,
        -1,
        1001,
        1,
        n.start,
        n.end,
        -1,
        -1,
        -1,
        1001,
        "Syntax error" as usize,
        12
      );
    }
  }

  slot.fileId = fileId;
  slot.active = 1;
  slot.srcPtr = copySrc;
  slot.srcLen = srcLen;
  slot.arenaPtr = arenaPtr;
  slot.rootId = rootId;
  slot.errCount = errCount;
  wsRegisterDocument(h.wsPtr, fileId, copySrc, srcLen, arenaPtr, rootId);

  if (h.schemaPtr != 0 && rootId >= 0) {
    return cstIndexRootIntoWorkspace(arenaPtr, rootId, h.schemaPtr, h.wsPtr, fileId, h.domainId);
  }
  return 0;
}

export function lspHostCloseFile(hostPtr: usize, fileId: i32): i32 {
  if (hostPtr == 0) return 0;
  let h: LspLangHost = changetype<LspLangHost>(hostPtr);
  wsBeginResourceUpdate(h.wsPtr, fileId);
  let removed: i32 = wsFinishResourceUpdate(h.wsPtr, fileId);
  let sp: usize = lspFindOrAllocSlot(h, fileId, false);
  if (sp != 0) {
    let slot: LspFileSlot = changetype<LspFileSlot>(sp);
    slot.active = 0;
    slot.arenaPtr = 0;
    slot.rootId = -1;
    slot.errCount = 0;
  }
  return removed;
}

export function lspHostSyntaxErrorCount(hostPtr: usize, fileId: i32): i32 {
  if (hostPtr == 0) return 0;
  let h: LspLangHost = changetype<LspLangHost>(hostPtr);
  let sp: usize = lspFindOrAllocSlot(h, fileId, false);
  if (sp == 0) return 0;
  return changetype<LspFileSlot>(sp).errCount;
}

export function lspHostDiagCount(hostPtr: usize): i32 {
  if (hostPtr == 0) return 0;
  return lintDiagCount(changetype<LspLangHost>(hostPtr).lintPtr);
}

export function lspHostFindSymbol(hostPtr: usize, fqnPtr: usize, fqnLen: i32): i32 {
  if (hostPtr == 0 || fqnPtr == 0 || fqnLen <= 0) return -1;
  let h: LspLangHost = changetype<LspLangHost>(hostPtr);
  return wsResolvePolyglotSymbol(h.wsPtr, fqnPtr, fqnLen, h.domainId);
}

export function lspHostFormatFile(hostPtr: usize, fileId: i32, outBufPtr: usize): i32 {
  if (hostPtr == 0 || outBufPtr == 0) return -1;
  let h: LspLangHost = changetype<LspLangHost>(hostPtr);
  let sp: usize = lspFindOrAllocSlot(h, fileId, false);
  if (sp == 0) return -1;
  let slot: LspFileSlot = changetype<LspFileSlot>(sp);
  if (slot.arenaPtr == 0 || slot.rootId < 0) return -1;
  return unparseCst(slot.arenaPtr, slot.rootId, outBufPtr);
}

export function lspHostRegisterLintRule(hostPtr: usize, ruleId: i32): i32 {
  if (hostPtr == 0) return -1;
  let h: LspLangHost = changetype<LspLangHost>(hostPtr);
  return lintRegisterRule(h.lintPtr, -1, ruleId, 1, 1, "rule" as usize, 4);
}

export function lspHostStepLints(hostPtr: usize, budget: i32): i32 {
  if (hostPtr == 0) return 0;
  let h: LspLangHost = changetype<LspLangHost>(hostPtr);
  let outSym: ptr<i32> = alloc(4) as ptr<i32>;
  let outLint: ptr<i32> = alloc(4) as ptr<i32>;
  lintResetCursor(h.lintPtr);
  let processed: i32 = 0;
  let maxSteps: i32 = budget > 0 ? budget : 16;
  for (let i: i32 = 0; i < maxSteps; i++) {
    let st: i32 = lintNextPendingTask(h.lintPtr, 1, maxSteps, outSym, outLint);
    if (st == LINT_STEP_DONE || st == LINT_STEP_YIELD) break;
    if (st == LINT_STEP_TASK) {
      lintStoreSymbolCache(h.lintPtr, outSym[0], outLint[0], 1, 0, 0);
      processed += 1;
    }
  }
  return processed;
}

export function lspHostSymbolCount(hostPtr: usize): i32 {
  if (hostPtr == 0) return 0;
  return wsSymbolCount(changetype<LspLangHost>(hostPtr).wsPtr);
}

export function lspHostLastChangedCount(hostPtr: usize): i32 {
  if (hostPtr == 0) return 0;
  return wsLastChangedCount(changetype<LspLangHost>(hostPtr).wsPtr);
}

export function lspHostLastUnchangedCount(hostPtr: usize): i32 {
  if (hostPtr == 0) return 0;
  return wsLastUnchangedCount(changetype<LspLangHost>(hostPtr).wsPtr);
}

export function lspHostLastStructuralChanged(hostPtr: usize): i32 {
  if (hostPtr == 0) return 0;
  return wsLastStructuralChangedCount(changetype<LspLangHost>(hostPtr).wsPtr);
}

export function lspHostStructureRevision(hostPtr: usize): i32 {
  if (hostPtr == 0) return 0;
  return queryDbStructureRevision(changetype<LspLangHost>(hostPtr).qdbPtr);
}

export function lspHostSpecializeSymbol(hostPtr: usize, baseSymId: i32, argsHash: i32): i32 {
  if (hostPtr == 0) return 0;
  return wsSpecializeSymbol(changetype<LspLangHost>(hostPtr).wsPtr, baseSymId, argsHash);
}

export function lspHostStepFileLints(hostPtr: usize, fileId: i32, budget: i32): i32 {
  if (hostPtr == 0) return 0;
  let h: LspLangHost = changetype<LspLangHost>(hostPtr);
  lintSetResourceFilter(h.lintPtr, fileId);
  let n: i32 = lspHostStepLints(hostPtr, budget);
  lintSetResourceFilter(h.lintPtr, -1);
  return n;
}
