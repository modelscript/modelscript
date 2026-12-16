// SPDX-License-Identifier: AGPL-3.0-or-later
// Shared Language Server (LSP) AST/CST analysis & JSON serializer for AOT and TBLB WASM LSPs.
import {
  alloc,
  host_eprint,
  host_print,
  sliceEq,
} from "../stage0/arena";
import {
  QUERY_CANCELLED,
  queryAccumulate,
  queryBeginCompute,
  queryCancel,
  queryCheckMemo,
  queryCollectAccumulated,
  queryCompact,
  queryDbRevision,
  queryDbSlabUsed,
  queryEndCompute,
  queryGetDomainRevision,
  queryGetInputPtr,
  queryHashLo,
  queryInvalidateDomain,
  queryIsCancelled,
  queryLoadSnapshot,
  queryMemoBackdates,
  queryMemoChangedAt,
  queryMemoRecomputes,
  queryMemoValLen,
  queryMemoValPtr,
  queryMergeSnapshot,
  queryNew,
  queryRemoveInput,
  queryResetCancel,
  querySaveSnapshot,
  querySetInput,
} from "../std/incremental/query";
import {
  WS_DOMAIN_MS,
  wsBeginResourceUpdate,
  wsDisposeResource,
  wsFinishResourceUpdate,
  wsLastStructuralChangedCount,
  wsNew,
  wsRegisterDocument,
  wsUpsertSymbol,
} from "../std/incremental/workspace-index";
import {
  LINT_STEP_DONE,
  LINT_STEP_TASK,
  lintEvictSymbolDiags,
  lintNextPendingTask,
  lintRegisterRule,
  lintResetCursor,
  lintRunnerNew,
  lintSetResourceFilter,
  lintStoreSymbolCache,
} from "../std/incremental/lint-runner";
import {
  AstNode,
  newNode,
  NK_ANNOTATION,
  NK_BLOCK,
  NK_BOOL,
  NK_CALL,
  NK_CAST,
  NK_CLASS,
  NK_ENTITY,
  NK_FIELD,
  NK_FLOAT,
  NK_FN,
  NK_FOR,
  NK_GLOBAL_LET,
  NK_IDENT,
  NK_IF,
  NK_IMPORT,
  NK_INT,
  NK_LET,
  NK_METACLASS,
  NK_NEWTYPE,
  NK_PARAM,
  NK_PROP,
  NK_RECORD_LIT,
  NK_STR,
  NK_STRUCT,
  NK_TYPE_NAMED,
  NK_WHILE,
} from "../stage0/ast";
import {
  checkErrorCount,
  checkProgramWithSkip,
  isPtrType,
  ptrElemType,
  setCheckDiagLocale,
  setCheckerExitOnError,
  TY_BOOL,
  TY_F32,
  TY_F64,
  TY_I32,
  TY_I64,
  TY_PTR_TAG,
  TY_STR,
  TY_STRUCT_BASE,
  TY_U32,
  TY_U8,
  TY_USIZE,
  TY_VOID,
} from "../stage0/checker";
import { elaborateProgram } from "../stage0/elaborate";
import { dslDetectSourceLangMask, LANG_AR, LEX_FLOAT, LEX_IDENT, LEX_INT, LEX_KW_BASE, LEX_OP_BASE, LEX_STR } from "../dsl/automata";
import { CST_ERROR, CstNode, cstNodePtr } from "../dsl/linear-cst";
import { cgCollectFoldingRanges, cgFindIdentRefs, cgNew } from "../dsl/codegraph";
import { Buf, bufByte, bufBytes, bufI32, bufLen, bufNew, bufStr } from "./buf";
import { glrLowerErrorCount, lowerGlrCstToAst, synthesizeMainFromTopStmts } from "./cst-to-ast";
import {
  ownershipDiagCode,
  ownershipDiagCount,
  ownershipDiagKillLine,
  ownershipDiagLine,
  ownershipDiagProv,
  ownershipFnSummary,
  verifyOwnershipProgramMode,
} from "./passes/ownership";
import { verifyDiProgram } from "./passes/verify-di";
import { verifyOntologyProgram } from "./passes/verify-ontology";
import { verifyRequiresProgram } from "./passes/verify-requires";
import { verifyUnitsProgram } from "./passes/verify-units";
import { LANG_UNKNOWN, langDetectExt, langStemName } from "../std/interop/polyglot-types";
import {
  MEM_ERR_CONSERVATIVE_TOP,
  MEM_ERR_DANGLING_ESCAPE,
  MEM_ERR_DATA_RACE,
  MEM_ERR_DOUBLE_FREE,
  MEM_ERR_MUT_ALIAS,
  MEM_ERR_NULL_DEREF,
  MEM_ERR_OOB,
  MEM_ERR_UNSAFE_FFI,
  MEM_ERR_UNSAFE_GLOBAL_MUT,
  MEM_ERR_UNSAFE_INDIRECT,
  MEM_ERR_UNSAFE_RAW_PTR,
  MEM_ERR_USE_AFTER_FREE,
  MEM_ERR_USE_AFTER_MOVE,
  ROLE_CONSUMED,
  ROLE_ESCAPES,
  ROLE_MUT_BORROW,
  ROLE_READ,
  memSummaryParamRole,
} from "../std/formal/memory-safety";

function bufJsonStr(b: usize, p: ptr<u8>, len: i32): void {
  bufByte(b, 34); // '"'
  for (let i: i32 = 0; i < len; i++) {
    let c: i32 = p[i] as i32;
    if (c == 34 || c == 92) {
      bufByte(b, 92);
      bufByte(b, c);
    } else if (c >= 32) {
      bufByte(b, c);
    }
  }
  bufByte(b, 34);
}

function bufJsonBytes(b: usize, p: usize, len: i32): void {
  bufJsonStr(b, p as ptr<u8>, len);
}

function utf8SpanToUtf16Len(srcPtr: usize, start: i32, end: i32): i32 {
  let units: i32 = 0;
  let i: i32 = start;
  while (i < end) {
    let b: i32 = load<u8>(srcPtr + (i as usize)) as i32;
    if (b < 0x80) { units += 1; i += 1; }
    else if ((b & 0xE0) == 0xC0) { units += 1; i += 2; }
    else if ((b & 0xF0) == 0xE0) { units += 1; i += 3; }
    else if ((b & 0xF8) == 0xF0) { units += 2; i += 4; }
    else { units += 1; i += 1; }
  }
  return units;
}

export function lspLineCol(srcPtr: usize, offset: i32, outLine: ptr<i32>, outCol: ptr<i32>): void {
  let ln: i32 = 1;
  let cl: i32 = 1;
  let i: i32 = 0;
  while (i < offset) {
    let b: i32 = load<u8>(srcPtr + (i as usize)) as i32;
    if (b == 10) {
      ln += 1;
      cl = 1;
      i += 1;
    } else if (b < 0x80) {
      cl += 1;
      i += 1;
    } else if ((b & 0xE0) == 0xC0) {
      cl += 1;
      i += 2;
    } else if ((b & 0xF0) == 0xE0) {
      cl += 1;
      i += 3;
    } else if ((b & 0xF8) == 0xF0) {
      cl += 2;
      i += 4;
    } else {
      cl += 1;
      i += 1;
    }
  }
  outLine[0] = ln;
  outCol[0] = cl;
}

export function lspUtf16LineColToOffset(srcPtr: usize, srcLen: i32, targetLine1: i32, targetCol1: i32): i32 {
  let ln: i32 = 1;
  let cl: i32 = 1;
  let i: i32 = 0;
  while (i < srcLen) {
    if (ln == targetLine1 && cl >= targetCol1) return i;
    let b: i32 = load<u8>(srcPtr + (i as usize)) as i32;
    if (b == 10) {
      if (ln == targetLine1) return i;
      ln += 1;
      cl = 1;
      i += 1;
    } else if (b < 0x80) {
      cl += 1;
      i += 1;
    } else if ((b & 0xE0) == 0xC0) {
      cl += 1;
      i += 2;
    } else if ((b & 0xF0) == 0xE0) {
      cl += 1;
      i += 3;
    } else if ((b & 0xF8) == 0xF0) {
      cl += 2;
      i += 4;
    } else {
      cl += 1;
      i += 1;
    }
  }
  return srcLen;
}

function collectLspCstErrors(
  arenaPtr: usize,
  nodeId: i32,
  srcPtr: usize,
  lastLc: ptr<i32>,
  diagBuf: usize,
  depth: i32,
  langMask: i32
): void {
  if (depth > 1024 || nodeId < 0) return;
  let n: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, nodeId));
  if (n.kind == CST_ERROR && n.end > n.start) {
    let lcAddr: usize = alloc(16);
    let lc: ptr<i32> = lcAddr as ptr<i32>;
    lspLineCol(srcPtr, n.start, lc, (lcAddr + 4) as ptr<i32>);
    lspLineCol(srcPtr, n.end, (lcAddr + 8) as ptr<i32>, (lcAddr + 12) as ptr<i32>);
    if (lc[0] != lastLc[0] || lc[1] != lastLc[1]) {
      lastLc[0] = lc[0];
      lastLc[1] = lc[1];
      let eb: usize = bufNew(256);
      bufI32(eb, lc[0]); bufByte(eb, 58); bufI32(eb, lc[1]);
      bufByte(eb, 45);
      bufI32(eb, lc[2]); bufByte(eb, 58); bufI32(eb, lc[3]);
      bufStr(eb, (langMask & LANG_AR) != 0 ? ": خطأ: رمز غير متوقع '" : ": error: Unexpected '");
      let tLen: i32 = n.end - n.start;
      if (tLen > 32) tLen = 32;
      bufBytes(eb, (srcPtr + (n.start as usize)) as ptr<u8>, tLen);
      bufStr(eb, "'\n");
      let ep: ptr<u8> = changetype<Buf>(eb).data as ptr<u8>;
      let el: i32 = bufLen(eb);
      if (diagBuf != 0) bufBytes(diagBuf, ep, el);
      host_eprint(ep as usize, el);
    }
  }
  let ch: i32 = n.firstChild;
  while (ch >= 0) {
    collectLspCstErrors(arenaPtr, ch, srcPtr, lastLc, diagBuf, depth + 1, langMask);
    ch = changetype<CstNode>(cstNodePtr(arenaPtr, ch)).nextSibling;
  }
}

export function emitLspCstErrors(
  arenaPtr: usize,
  nodeId: i32,
  srcPtr: usize,
  lastLc: ptr<i32>,
  depth: i32
): void {
  collectLspCstErrors(arenaPtr, nodeId, srcPtr, lastLc, 0, depth, 0);
}

function appendTypeNode(b: usize, tnPtr: usize): bool {
  if (tnPtr == 0) return false;
  let tn: AstNode = changetype<AstNode>(tnPtr);
  if (tn.namePtr == 0 || tn.nameLen <= 0) return false;
  bufBytes(b, tn.namePtr as ptr<u8>, tn.nameLen);
  if (tn.firstChild != 0) {
    bufByte(b, 60); // '<'
    let ta: usize = tn.firstChild;
    let firstTa: i32 = 1;
    while (ta != 0) {
      if (firstTa == 0) bufStr(b, ", ");
      firstTa = 0;
      appendTypeNode(b, ta);
      ta = changetype<AstNode>(ta).next;
    }
    bufByte(b, 62); // '>'
  }
  return true;
}

function appendStructNameById(b: usize, progPtr: usize, id: i32): bool {
  let cur: usize = changetype<AstNode>(progPtr).firstChild;
  let stIdx: i32 = 0;
  while (cur != 0) {
    let d: AstNode = changetype<AstNode>(cur);
    if (d.kind == NK_STRUCT || d.kind == NK_CLASS || d.kind == NK_ENTITY || d.kind == NK_METACLASS) {
      if ((TY_STRUCT_BASE + stIdx == id || d.resolvedIdx == id) && d.nameLen > 0) {
        bufBytes(b, d.namePtr as ptr<u8>, d.nameLen);
        return true;
      }
      stIdx += 1;
    }
    cur = d.next;
  }
  return false;
}

function appendResolvedType(b: usize, progPtr: usize, ty: i32, depth: i32): void {
  if (depth > 8) { bufStr(b, "ptr"); return; }
  if (ty == TY_I32) bufStr(b, "i32");
  else if (ty == TY_I64) bufStr(b, "i64");
  else if (ty == TY_F32) bufStr(b, "f32");
  else if (ty == TY_F64) bufStr(b, "f64");
  else if (ty == TY_U8) bufStr(b, "u8");
  else if (ty == TY_U32) bufStr(b, "u32");
  else if (ty == TY_BOOL) bufStr(b, "bool");
  else if (ty == TY_VOID) bufStr(b, "void");
  else if (ty == TY_USIZE) bufStr(b, "usize");
  else if (ty == TY_STR) bufStr(b, "str");
  else if (ty >= TY_STRUCT_BASE && ty < TY_PTR_TAG) {
    if (!appendStructNameById(b, progPtr, ty)) bufStr(b, "struct");
  } else if (isPtrType(ty)) {
    bufStr(b, "ptr<");
    appendResolvedType(b, progPtr, ptrElemType(ty), depth + 1);
    bufByte(b, 62);
  } else {
    bufStr(b, "any");
  }
}

function findFnReturnTypeBuf(b: usize, progPtr: usize, namePtr: usize, nameLen: i32): bool {
  let cur: usize = changetype<AstNode>(progPtr).firstChild;
  while (cur != 0) {
    let d: AstNode = changetype<AstNode>(cur);
    if (d.kind == NK_FN && sliceEq(d.namePtr, d.nameLen, namePtr, nameLen)) {
      if (appendTypeNode(b, d.extra)) return true;
      if (d.resolvedType != 0) {
        appendResolvedType(b, progPtr, d.resolvedType, 0);
        return true;
      }
    }
    cur = d.next;
  }
  return false;
}

function appendInferredType(b: usize, progPtr: usize, nodePtr: usize): void {
  let d: AstNode = changetype<AstNode>(nodePtr);
  if (d.kind == NK_FN) {
    if (appendTypeNode(b, d.extra)) return;
  } else if (appendTypeNode(b, d.typeNode)) {
    return;
  }
  if (d.resolvedType != 0) {
    appendResolvedType(b, progPtr, d.resolvedType, 0);
    return;
  }
  if (d.kind == NK_FN) {
    bufStr(b, "void");
    return;
  }
  if (d.right != 0) {
    let rhs: AstNode = changetype<AstNode>(d.right);
    if (rhs.kind == NK_INT) { bufStr(b, "i32"); return; }
    if (rhs.kind == NK_FLOAT) { bufStr(b, "f64"); return; }
    if (rhs.kind == NK_STR) { bufStr(b, "ptr<u8>"); return; }
    if (rhs.kind == NK_BOOL) { bufStr(b, "bool"); return; }
    if (rhs.kind == NK_CAST && appendTypeNode(b, rhs.typeNode)) return;
    if (rhs.kind == NK_RECORD_LIT && rhs.left != 0) {
      let tn: AstNode = changetype<AstNode>(rhs.left);
      if (tn.nameLen > 0) { bufBytes(b, tn.namePtr as ptr<u8>, tn.nameLen); return; }
    }
    if (rhs.kind == NK_CALL && rhs.left != 0) {
      let cn: AstNode = changetype<AstNode>(rhs.left);
      if (cn.kind == NK_IDENT && cn.nameLen > 0 && findFnReturnTypeBuf(b, progPtr, cn.namePtr, cn.nameLen)) return;
    }
  }
  bufStr(b, "any");
}

function appendDeclDetail(b: usize, progPtr: usize, nodePtr: usize): void {
  let d: AstNode = changetype<AstNode>(nodePtr);
  if (d.kind == NK_STRUCT) { bufStr(b, "struct"); return; }
  if (d.kind == NK_ENTITY) { bufStr(b, "entity"); return; }
  if (d.kind == NK_METACLASS) { bufStr(b, "meta"); return; }
  appendInferredType(b, progPtr, nodePtr);
}

function appendSignatureStr(sig: usize, progPtr: usize, dPtr: usize): void {
  let d: AstNode = changetype<AstNode>(dPtr);
  let k: i32 = d.kind;
  if (k == NK_FN) {
    bufStr(sig, "function ");
    bufBytes(sig, d.namePtr as ptr<u8>, d.nameLen);
    bufByte(sig, 40); // '('
    let pCur: usize = d.firstChild;
    let firstP: i32 = 1;
    while (pCur != 0) {
      let pn: AstNode = changetype<AstNode>(pCur);
      if (pn.kind == NK_PARAM && pn.nameLen > 0) {
        if (firstP == 0) bufStr(sig, ", ");
        firstP = 0;
        bufBytes(sig, pn.namePtr as ptr<u8>, pn.nameLen);
        bufStr(sig, ": ");
        appendInferredType(sig, progPtr, pCur);
      }
      pCur = pn.next;
    }
    bufStr(sig, "): ");
    appendInferredType(sig, progPtr, dPtr);
    return;
  }
  if (k == NK_STRUCT || k == NK_ENTITY || k == NK_METACLASS) {
    if (k == NK_STRUCT) bufStr(sig, "struct ");
    else if (k == NK_ENTITY) bufStr(sig, "entity ");
    else bufStr(sig, "meta ");
    bufBytes(sig, d.namePtr as ptr<u8>, d.nameLen);
    bufStr(sig, " { ");
    let fCur: usize = d.firstChild;
    let firstF: i32 = 1;
    let shown: i32 = 0;
    while (fCur != 0 && shown < 8) {
      let fnNode: AstNode = changetype<AstNode>(fCur);
      if ((fnNode.kind == NK_FIELD || fnNode.kind == NK_PROP) && fnNode.nameLen > 0) {
        if (firstF == 0) bufStr(sig, ", ");
        firstF = 0;
        bufBytes(sig, fnNode.namePtr as ptr<u8>, fnNode.nameLen);
        bufStr(sig, ": ");
        appendInferredType(sig, progPtr, fCur);
        shown += 1;
      }
      fCur = fnNode.next;
    }
    bufStr(sig, " }");
    return;
  }
  bufStr(sig, "let ");
  bufBytes(sig, d.namePtr as ptr<u8>, d.nameLen);
  bufStr(sig, ": ");
  appendInferredType(sig, progPtr, dPtr);
}

function maxAstLine(nodePtr: usize, curMax: i32, depth: i32): i32 {
  if (nodePtr == 0 || depth > 128) return curMax;
  let n: AstNode = changetype<AstNode>(nodePtr);
  let m: i32 = n.line > curMax ? n.line : curMax;
  m = maxAstLine(n.left, m, depth + 1);
  m = maxAstLine(n.right, m, depth + 1);
  m = maxAstLine(n.extra, m, depth + 1);
  let ch: usize = n.firstChild;
  while (ch != 0) {
    m = maxAstLine(ch, m, depth + 1);
    ch = changetype<AstNode>(ch).next;
  }
  return m;
}

function findFnEndLine(
  fStarts: ptr<i32>,
  fEnds: ptr<i32>,
  fCnt: i32,
  fnNode: AstNode
): i32 {
  for (let i: i32 = 0; i < fCnt; i++) {
    if (fStarts[i] == fnNode.line || fStarts[i] == fnNode.line + 1) {
      if (fEnds[i] >= fnNode.line) return fEnds[i];
    }
  }
  return maxAstLine(fnNode.right, fnNode.line, 0) + 1;
}

struct RefList {
  ptrs: ptr<usize>;
  lens: ptr<i32>;
  count: i32;
  cap: i32;
}

function addUniqueRefName(rl: RefList, p: usize, l: i32): void {
  if (p == 0 || l <= 0 || rl.count >= rl.cap) return;
  for (let i: i32 = 0; i < rl.count; i++) {
    if (sliceEq(rl.ptrs[i], rl.lens[i], p, l)) return;
  }
  rl.ptrs[rl.count] = p;
  rl.lens[rl.count] = l;
  rl.count += 1;
}

struct LocalEmitState {
  out: usize;
  progPtr: usize;
  firstLocal: i32;
  firstHint: i32;
  hintsBuf: usize;
  fnPtr: usize;
  fnLen: i32;
  startLine: i32;
  endLine: i32;
  refs: RefList;
}

function emitLocalEntry(
  ls: LocalEmitState,
  nodePtr: usize,
  kindStr: ptr<u8>
): void {
  let d: AstNode = changetype<AstNode>(nodePtr);
  if (d.nameLen <= 0) return;
  if (ls.firstLocal == 0) bufByte(ls.out, 44);
  ls.firstLocal = 0;
  bufStr(ls.out, "{\"name\":");
  bufJsonBytes(ls.out, d.namePtr, d.nameLen);
  bufStr(ls.out, ",\"type\":");
  let tb: usize = bufNew(64);
  appendInferredType(tb, ls.progPtr, nodePtr);
  bufJsonBytes(ls.out, changetype<Buf>(tb).data as usize, bufLen(tb));
  bufStr(ls.out, ",\"kind\":\"");
  bufStr(ls.out, kindStr);
  bufStr(ls.out, "\",\"fnName\":");
  bufJsonBytes(ls.out, ls.fnPtr, ls.fnLen);
  bufStr(ls.out, ",\"startLine\":");
  bufI32(ls.out, ls.startLine);
  bufStr(ls.out, ",\"endLine\":");
  bufI32(ls.out, ls.endLine);
  bufStr(ls.out, ",\"line\":");
  bufI32(ls.out, d.line);
  bufStr(ls.out, ",\"col\":");
  bufI32(ls.out, d.col);
  bufByte(ls.out, 125);

  addUniqueRefName(ls.refs, d.namePtr, d.nameLen);

  // Also emit inlay hint for untyped local `let` whose type was inferred
  if (d.kind == NK_LET && d.typeNode == 0 && bufLen(tb) > 0) {
    let anyPtr: ptr<u8> = "any" as ptr<u8>;
    if (!sliceEq(changetype<Buf>(tb).data as usize, bufLen(tb), anyPtr as usize, 3)) {
      if (ls.firstHint == 0) bufByte(ls.hintsBuf, 44);
      ls.firstHint = 0;
      bufStr(ls.hintsBuf, "{\"line\":");
      bufI32(ls.hintsBuf, d.line);
      bufStr(ls.hintsBuf, ",\"col\":");
      bufI32(ls.hintsBuf, d.col + utf8SpanToUtf16Len(d.namePtr, 0, d.nameLen));
      bufStr(ls.hintsBuf, ",\"label\":\": ");
      bufBytes(ls.hintsBuf, changetype<Buf>(tb).data as ptr<u8>, bufLen(tb));
      bufStr(ls.hintsBuf, "\"}");
    }
  }
}

function collectLocalsInStmt(ls: LocalEmitState, stmtPtr: usize, depth: i32): void {
  if (stmtPtr == 0 || depth > 128) return;
  let s: AstNode = changetype<AstNode>(stmtPtr);
  let k: i32 = s.kind;
  if (k == NK_LET) {
    emitLocalEntry(ls, stmtPtr, "local" as ptr<u8>);
    return;
  }
  if (k == NK_BLOCK) {
    let ch: usize = s.firstChild;
    while (ch != 0) {
      collectLocalsInStmt(ls, ch, depth + 1);
      ch = changetype<AstNode>(ch).next;
    }
    return;
  }
  if (k == NK_IF) {
    collectLocalsInStmt(ls, s.right, depth + 1);
    collectLocalsInStmt(ls, s.extra, depth + 1);
    return;
  }
  if (k == NK_WHILE) {
    collectLocalsInStmt(ls, s.right, depth + 1);
    return;
  }
  if (k == NK_FOR) {
    collectLocalsInStmt(ls, s.extra, depth + 1);
    collectLocalsInStmt(ls, s.firstChild, depth + 1);
  }
}

function isBuiltinTypeTok(srcPtr: usize, s: i32, len: i32): bool {
  let p: usize = srcPtr + (s as usize);
  if (len > 0 && (load<u8>(p) as i32) >= 0x80) {
    if (sliceEq(p, len, ("ص٣٢" as ptr<u8>) as usize, 6) || sliceEq(p, len, ("صحيح٣٢" as ptr<u8>) as usize, 12)) return true;
    if (sliceEq(p, len, ("ص٦٤" as ptr<u8>) as usize, 6) || sliceEq(p, len, ("صحيح٦٤" as ptr<u8>) as usize, 12)) return true;
    if (sliceEq(p, len, ("ع٣٢" as ptr<u8>) as usize, 6) || sliceEq(p, len, ("عشري٣٢" as ptr<u8>) as usize, 12)) return true;
    if (sliceEq(p, len, ("ع٦٤" as ptr<u8>) as usize, 6) || sliceEq(p, len, ("عشري٦٤" as ptr<u8>) as usize, 12)) return true;
    if (sliceEq(p, len, ("منطقي" as ptr<u8>) as usize, 10)) return true;
    if (sliceEq(p, len, ("نص" as ptr<u8>) as usize, 4)) return true;
    if (sliceEq(p, len, ("فراغ" as ptr<u8>) as usize, 8)) return true;
    if (sliceEq(p, len, ("حجم" as ptr<u8>) as usize, 6)) return true;
    if (sliceEq(p, len, ("بايت" as ptr<u8>) as usize, 8)) return true;
  }
  if (sliceEq(p, len, ("i32" as ptr<u8>) as usize, 3)) return true;
  if (sliceEq(p, len, ("i64" as ptr<u8>) as usize, 3)) return true;
  if (sliceEq(p, len, ("f32" as ptr<u8>) as usize, 3)) return true;
  if (sliceEq(p, len, ("f64" as ptr<u8>) as usize, 3)) return true;
  if (sliceEq(p, len, ("u8" as ptr<u8>) as usize, 2)) return true;
  if (sliceEq(p, len, ("u32" as ptr<u8>) as usize, 3)) return true;
  if (sliceEq(p, len, ("bool" as ptr<u8>) as usize, 4)) return true;
  if (sliceEq(p, len, ("void" as ptr<u8>) as usize, 4)) return true;
  if (sliceEq(p, len, ("usize" as ptr<u8>) as usize, 5)) return true;
  if (sliceEq(p, len, ("ptr" as ptr<u8>) as usize, 3)) return true;
  return false;
}

function classifyIdentSemToken(progPtr: usize, p: usize, len: i32, srcPtr: usize, s: i32): i32 {
  if (isBuiltinTypeTok(srcPtr, s, len)) return 1; // type
  let cur: usize = changetype<AstNode>(progPtr).firstChild;
  while (cur != 0) {
    let d: AstNode = changetype<AstNode>(cur);
    if (d.nameLen == len && sliceEq(d.namePtr, d.nameLen, p, len)) {
      if (d.kind == NK_STRUCT || d.kind == NK_ENTITY || d.kind == NK_METACLASS) return 4; // struct
      if (d.kind == NK_FN) return 2; // function
    }
    cur = d.next;
  }
  return 3; // variable
}

struct SemWalkState {
  arena: usize;
  progPtr: usize;
  srcPtr: usize;
  out: usize;
  prevLine0: i32;
  prevCol0: i32;
  count: i32;
  lcBuf: usize;
  collectCap: i32;
  tokStarts: ptr<i32>;
  tokLine0s: ptr<i32>;
  tokCol0s: ptr<i32>;
  tokLens: ptr<i32>;
  tokTypes: ptr<i32>;
}

function walkSemanticTokens(st: SemWalkState, nodeId: i32, depth: i32): void {
  if (depth > 1024 || nodeId < 0 || st.count >= 4096) return;
  let n: CstNode = changetype<CstNode>(cstNodePtr(st.arena, nodeId));
  if (n.kind == CST_ERROR) return;
  if (n.firstChild < 0 && n.end > n.start) {
    let tType: i32 = -1;
    if (n.kind >= LEX_KW_BASE && n.kind < LEX_OP_BASE) tType = 0; // keyword
    else if (n.kind == LEX_INT || n.kind == LEX_FLOAT) tType = 5; // number
    else if (n.kind == LEX_STR) tType = 6; // string
    else if (n.kind == LEX_IDENT) {
      tType = classifyIdentSemToken(st.progPtr, st.srcPtr + (n.start as usize), n.end - n.start, st.srcPtr, n.start);
    } else if (n.kind >= LEX_OP_BASE) {
      tType = 8; // operator
    }
    if (tType >= 0) {
      let lc: ptr<i32> = st.lcBuf as ptr<i32>;
      lspLineCol(st.srcPtr, n.start, lc, (st.lcBuf + 4) as ptr<i32>);
      let ln0: i32 = lc[0] - 1;
      let col0: i32 = lc[1] - 1;
      let tokLen: i32 = utf8SpanToUtf16Len(st.srcPtr, n.start, n.end);
      if (st.collectCap > 0) {
        if (st.count < st.collectCap) {
          let ci: i32 = st.count;
          st.tokStarts[ci] = n.start;
          st.tokLine0s[ci] = ln0;
          st.tokCol0s[ci] = col0;
          st.tokLens[ci] = tokLen;
          st.tokTypes[ci] = tType;
          st.count += 1;
        }
      } else if (ln0 > st.prevLine0 || (ln0 == st.prevLine0 && col0 >= st.prevCol0)) {
        let dl: i32 = ln0 - st.prevLine0;
        let dc: i32 = dl == 0 ? (col0 - st.prevCol0) : col0;
        if (st.count > 0) bufByte(st.out, 44);
        bufI32(st.out, dl); bufByte(st.out, 44);
        bufI32(st.out, dc); bufByte(st.out, 44);
        bufI32(st.out, tokLen); bufByte(st.out, 44);
        bufI32(st.out, tType); bufByte(st.out, 44);
        bufI32(st.out, 0);
        st.prevLine0 = ln0;
        st.prevCol0 = col0;
        st.count += 1;
      }
    }
    return;
  }
  let ch: i32 = n.firstChild;
  while (ch >= 0) {
    walkSemanticTokens(st, ch, depth + 1);
    ch = changetype<CstNode>(cstNodePtr(st.arena, ch)).nextSibling;
  }
}

const Q_ITEM_SIGS: i32 = 1;
const Q_FILE_JSON: i32 = 2;
const Q_FILE_DIAGS: i32 = 3;
const Q_FN_BODY: i32 = 4;
const Q_FN_LOCALS: i32 = 5;
const Q_FN_CHECK: i32 = 6;
const Q_ITEM_PARSE: i32 = 7;
const Q_ITEM_SKEL: i32 = 8;
const Q_FN_SEMTOKS: i32 = 9;
const Q_FN_REFS: i32 = 10;
const Q_FILE_GOOD_JSON: i32 = 11;
const Q_FILE_BIN: i32 = 12;
const ACC_DIAG: i32 = 1;
const DOM_SAFE_MEMORY: i32 = 1;

let gLspSafeMemory: i32 = 0;
let gLastParseHits: i32 = 0;
let gLastParseMisses: i32 = 0;
let gFileHadErr: usize = 0;
let gElidedCount: i32 = 0;
let gElidedKeys: usize = 0;
let gElidedStarts: usize = 0;
let gElidedOpens: usize = 0;
let gElidedCloses: usize = 0;
let gElidedHit: usize = 0;
let gElidedStartL0: usize = 0;

function collectIdentSpansInRange(
  arenaPtr: usize,
  nodeId: i32,
  minOff: i32,
  maxOff: i32,
  baseOff: i32,
  outRelStarts: ptr<i32>,
  outLens: ptr<i32>,
  cntPtr: ptr<i32>,
  cap: i32,
  depth: i32
): void {
  if (depth > 1024 || nodeId < 0 || cntPtr[0] >= cap) return;
  let n: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, nodeId));
  if (n.kind == CST_ERROR) return;
  if (n.end <= minOff || n.start >= maxOff) return;
  if (n.firstChild < 0 && n.end > n.start) {
    if (n.kind == LEX_IDENT && n.start >= minOff && n.end <= maxOff) {
      let c: i32 = cntPtr[0];
      if (c < cap) {
        outRelStarts[c] = n.start - baseOff;
        outLens[c] = n.end - n.start;
        cntPtr[0] = c + 1;
      }
    }
    return;
  }
  let ch: i32 = n.firstChild;
  while (ch >= 0) {
    collectIdentSpansInRange(arenaPtr, ch, minOff, maxOff, baseOff, outRelStarts, outLens, cntPtr, cap, depth + 1);
    ch = changetype<CstNode>(cstNodePtr(arenaPtr, ch)).nextSibling;
  }
}

function offsetLine0(srcPtr: usize, off: i32): i32 {
  let ln0: i32 = 0;
  for (let i: i32 = 0; i < off; i++) {
    if ((load<u8>(srcPtr + (i as usize)) as i32) == 10) ln0 += 1;
  }
  return ln0;
}

function scanIdentRefsInSrc(
  srcPtr: usize,
  srcLen: i32,
  namePtr: usize,
  nameLen: i32,
  outStarts: ptr<i32>,
  outEnds: ptr<i32>,
  maxOut: i32
): i32 {
  if (nameLen <= 0 || maxOut <= 0) return 0;
  let cnt: i32 = 0;
  let i: i32 = 0;
  while (i + nameLen <= srcLen && cnt < maxOut) {
    let ch: i32 = load<u8>(srcPtr + (i as usize)) as i32;
    if (ch == 47 && i + 1 < srcLen && (load<u8>(srcPtr + ((i + 1) as usize)) as i32) == 47) {
      i += 2;
      while (i < srcLen && (load<u8>(srcPtr + (i as usize)) as i32) != 10) i += 1;
      continue;
    }
    if (ch == 34) {
      i += 1;
      while (i < srcLen) {
        let sc: i32 = load<u8>(srcPtr + (i as usize)) as i32;
        if (sc == 92 && i + 1 < srcLen) { i += 2; continue; }
        i += 1;
        if (sc == 34) break;
      }
      continue;
    }
    let prevCh: i32 = i == 0 ? 32 : (load<u8>(srcPtr + ((i - 1) as usize)) as i32);
    let nextCh: i32 = i + nameLen < srcLen ? (load<u8>(srcPtr + ((i + nameLen) as usize)) as i32) : 32;
    if (!reparseIsIdentChar(prevCh) && !reparseIsIdentChar(nextCh)) {
      if (sliceEq(srcPtr + (i as usize), nameLen, namePtr, nameLen)) {
        outStarts[cnt] = i;
        outEnds[cnt] = i + nameLen;
        cnt += 1;
        i += nameLen;
        continue;
      }
    }
    i += 1;
  }
  return cnt;
}

function reparseIsIdentChar(c: i32): bool {
  return (c >= 97 && c <= 122) || (c >= 65 && c <= 90) || (c >= 48 && c <= 57) || c == 95;
}

export function lspCoreBuildReparseBuf(fileId: i32, srcPtr: usize, srcLen: i32): usize {
  gLastParseHits = 0;
  gLastParseMisses = 0;
  gElidedCount = 0;
  if (srcPtr == 0 || srcLen <= 0) return srcPtr;
  let db: usize = ensureQueryDb();
  if (gFileHadErr != 0 && fileId > 0 && fileId < 64 && load<u8>(gFileHadErr + (fileId as usize)) != 0) {
    return srcPtr;
  }
  if (gElidedKeys == 0) {
    gElidedKeys = alloc(128 * 4);
    gElidedStarts = alloc(128 * 4);
    gElidedOpens = alloc(128 * 4);
    gElidedCloses = alloc(128 * 4);
    gElidedHit = alloc(128);
    gElidedStartL0 = alloc(128 * 4);
  }

  let fnStarts: ptr<i32> = alloc(128 * 4) as ptr<i32>;
  let fnOpens: ptr<i32> = alloc(128 * 4) as ptr<i32>;
  let fnCloses: ptr<i32> = alloc(128 * 4) as ptr<i32>;
  let fnKeys: ptr<i32> = alloc(128 * 4) as ptr<i32>;
  let fnCnt: i32 = 0;

  let skelHash: i32 = -2128831035;
  let depth: i32 = 0;
  let i: i32 = 0;
  let curFnStart: i32 = -1;
  let curFnOpen: i32 = -1;
  let curFnKey: i32 = 0;

  while (i < srcLen) {
    let ch: i32 = load<u8>(srcPtr + (i as usize)) as i32;
    if (depth == 0) skelHash = (skelHash ^ ch) * 16777619;

    // Skip line comments `// ...`
    if (ch == 47 && i + 1 < srcLen && (load<u8>(srcPtr + ((i + 1) as usize)) as i32) == 47) {
      i += 2;
      while (i < srcLen && (load<u8>(srcPtr + (i as usize)) as i32) != 10) i += 1;
      continue;
    }
    // Skip string literals `"..."`
    if (ch == 34) {
      i += 1;
      while (i < srcLen) {
        let sc: i32 = load<u8>(srcPtr + (i as usize)) as i32;
        if (sc == 92 && i + 1 < srcLen) { i += 2; continue; }
        i += 1;
        if (sc == 34) break;
      }
      continue;
    }
    if (ch == 123) { // '{'
      if (depth == 0 && curFnStart >= 0 && curFnOpen < 0) curFnOpen = i;
      depth += 1;
      i += 1;
      continue;
    }
    if (ch == 125) { // '}'
      depth -= 1;
      if (depth < 0) return srcPtr; // Unbalanced braces: parse raw
      if (depth == 0 && curFnStart >= 0 && curFnOpen >= 0) {
        if (fnCnt < 128) {
          fnStarts[fnCnt] = curFnStart;
          fnOpens[fnCnt] = curFnOpen;
          fnCloses[fnCnt] = i;
          fnKeys[fnCnt] = curFnKey;
          fnCnt += 1;
        }
        curFnStart = -1;
        curFnOpen = -1;
        curFnKey = 0;
      }
      i += 1;
      continue;
    }
    if (depth == 0 && ch == 59 && curFnStart >= 0 && curFnOpen < 0) {
      // Forward declaration `declare fn ...;` has no body
      curFnStart = -1;
      curFnKey = 0;
      i += 1;
      continue;
    }

    // Match top-level `fn <name>`
    if (
      depth == 0 &&
      curFnStart < 0 &&
      ch == 102 &&
      i + 2 < srcLen &&
      (load<u8>(srcPtr + ((i + 1) as usize)) as i32) == 110
    ) {
      let prevCh: i32 = i == 0 ? 32 : (load<u8>(srcPtr + ((i - 1) as usize)) as i32);
      let nextCh: i32 = load<u8>(srcPtr + ((i + 2) as usize)) as i32;
      if (!reparseIsIdentChar(prevCh) && (nextCh == 32 || nextCh == 9)) {
        let j: i32 = i + 2;
        while (j < srcLen && ((load<u8>(srcPtr + (j as usize)) as i32) == 32 || (load<u8>(srcPtr + (j as usize)) as i32) == 9)) j += 1;
        let ns: i32 = j;
        while (j < srcLen && reparseIsIdentChar(load<u8>(srcPtr + (j as usize)) as i32)) j += 1;
        if (j > ns) {
          curFnStart = i;
          curFnOpen = -1;
          curFnKey = ((fileId * 65537) ^ (queryHashLo(srcPtr + (ns as usize), j - ns) & 1073741823)) & 2147483647;
        }
      }
    }
    i += 1;
  }

  if (depth != 0 || fnCnt < 2) {
    gLastParseHits = 0;
    gLastParseMisses = fnCnt;
    return srcPtr;
  }

  let prevSkel: i32 = queryCheckMemo(db, Q_ITEM_SKEL, fileId);
  let skelSame: bool = prevSkel >= 0 && queryMemoValLen(db, prevSkel) == 4 && load<i32>(queryMemoValPtr(db, prevSkel)) == skelHash;
  let skelBuf: usize = alloc(4);
  store<i32>(skelBuf, skelHash);
  let skM: i32 = queryBeginCompute(db, Q_ITEM_SKEL, fileId);
  queryEndCompute(db, skM, skelBuf, 4);

  let outBuf: usize = alloc(srcLen + 1);
  for (let bi: i32 = 0; bi < srcLen; bi++) {
    store<u8>(outBuf + (bi as usize), load<u8>(srcPtr + (bi as usize)));
  }
  store<u8>(outBuf + (srcLen as usize), 0);

  let eKeys: ptr<i32> = gElidedKeys as ptr<i32>;
  let eStarts: ptr<i32> = gElidedStarts as ptr<i32>;
  let eOpens: ptr<i32> = gElidedOpens as ptr<i32>;
  let eCloses: ptr<i32> = gElidedCloses as ptr<i32>;
  let eHit: ptr<u8> = gElidedHit as ptr<u8>;
  let eStartL0: ptr<i32> = gElidedStartL0 as ptr<i32>;
  let hits: i32 = 0;
  let misses: i32 = 0;
  gElidedCount = fnCnt;
  for (let fi: i32 = 0; fi < fnCnt; fi++) {
    let fKey: i32 = fnKeys[fi];
    let itemPtr: usize = srcPtr + (fnStarts[fi] as usize);
    let itemLen: i32 = (fnCloses[fi] + 1) - fnStarts[fi];
    eKeys[fi] = fKey;
    eStarts[fi] = fnStarts[fi];
    eOpens[fi] = fnOpens[fi];
    eCloses[fi] = fnCloses[fi];
    eStartL0[fi] = offsetLine0(srcPtr, fnStarts[fi]);
    let prevItem: i32 = queryCheckMemo(db, Q_ITEM_PARSE, fKey);
    let hitOk: bool =
      skelSame &&
      prevItem >= 0 &&
      queryMemoValLen(db, prevItem) == itemLen &&
      sliceEq(queryMemoValPtr(db, prevItem), itemLen, itemPtr, itemLen);
    if (hitOk) {
      hits += 1;
      eHit[fi] = 1;
      let oB: i32 = fnOpens[fi];
      let cB: i32 = fnCloses[fi];
      for (let k: i32 = oB + 1; k < cB; k++) {
        if ((load<u8>(outBuf + (k as usize)) as i32) != 10) {
          store<u8>(outBuf + (k as usize), 32);
        }
      }
    } else {
      misses += 1;
      eHit[fi] = 0;
      let pm: i32 = queryBeginCompute(db, Q_ITEM_PARSE, fKey);
      queryEndCompute(db, pm, itemPtr, itemLen);
    }
  }
  gLastParseHits = hits;
  gLastParseMisses = misses;
  return outBuf;
}

function lineStartOffset(srcBuf: usize, srcLen: i32, targetLine: i32): i32 {
  if (targetLine <= 1) return 0;
  let ln: i32 = 1;
  for (let i: i32 = 0; i < srcLen; i++) {
    if ((load<u8>(srcBuf + (i as usize)) as i32) == 10) {
      ln += 1;
      if (ln == targetLine) return i + 1;
    }
  }
  return srcLen;
}

function lineEndOffset(srcBuf: usize, srcLen: i32, targetLine: i32): i32 {
  let ln: i32 = 1;
  for (let i: i32 = 0; i < srcLen; i++) {
    if ((load<u8>(srcBuf + (i as usize)) as i32) == 10) {
      if (ln == targetLine) return i + 1;
      ln += 1;
    }
  }
  return srcLen;
}

let gQueryDb: usize = 0;
let gWsIndex: usize = 0;
let gLintRunner: usize = 0;

function ensureQueryDb(): usize {
  if (gQueryDb == 0) {
    gQueryDb = queryNew(1048576);
  }
  return gQueryDb;
}

export function ensureWorkspaceIndex(): usize {
  if (gWsIndex == 0) {
    gWsIndex = wsNew(ensureQueryDb(), 131072);
  }
  return gWsIndex;
}

export function ensureLintRunner(): usize {
  if (gLintRunner == 0) {
    gLintRunner = lintRunnerNew(ensureWorkspaceIndex(), ensureQueryDb());
    lintRegisterRule(gLintRunner, NK_FN, 1, 1, 2, "fn-sig" as usize, 6);
  }
  return gLintRunner;
}

export function lspCoreSyncParsedSymbols(
  fileId: i32,
  srcBuf: usize,
  srcLen: i32,
  progPtr: usize
): i32 {
  if (progPtr == 0) return 0;
  let ws: usize = ensureWorkspaceIndex();
  let lr: usize = ensureLintRunner();
  wsRegisterDocument(ws, fileId, srcBuf, srcLen, 0, -1);
  wsBeginResourceUpdate(ws, fileId);
  let cur: usize = changetype<AstNode>(progPtr).firstChild;
  while (cur != 0) {
    let d: AstNode = changetype<AstNode>(cur);
    let k: i32 = d.kind;
    if ((k == NK_FN || k == NK_ENTITY || k == NK_METACLASS || k == NK_STRUCT || k == NK_LET || k == NK_GLOBAL_LET) && d.nameLen > 0) {
      let symId: i32 = ((fileId * 65537) ^ (queryHashLo(d.namePtr, d.nameLen) & 1073741823)) & 2147483647;
      if (symId <= 0) symId = 1;
      let sOff: i32 = lineStartOffset(srcBuf, srcLen, d.line);
      let eOff: i32 = lineEndOffset(srcBuf, srcLen, d.line);
      if (eOff < sOff) eOff = sOff;
      if (wsUpsertSymbol(ws, symId, 0, WS_DOMAIN_MS, fileId, k, sOff, eOff, d.namePtr, d.nameLen, d.namePtr, d.nameLen, d.op, -1) != 0) {
        lintEvictSymbolDiags(lr, symId);
      }
    }
    cur = d.next;
  }
  wsFinishResourceUpdate(ws, fileId);
  lintSetResourceFilter(lr, fileId);
  lintResetCursor(lr);
  let sOut: ptr<i32> = alloc(4) as ptr<i32>;
  let lOut: ptr<i32> = alloc(4) as ptr<i32>;
  let guard: i32 = 0;
  while (guard < 256) {
    guard += 1;
    let st: i32 = lintNextPendingTask(lr, 1, 0, sOut, lOut);
    if (st == LINT_STEP_DONE) break;
    if (st == LINT_STEP_TASK) {
      lintStoreSymbolCache(lr, sOut[0], lOut[0], 1, 0, 0);
    }
  }
  lintSetResourceFilter(lr, -1);
  return wsLastStructuralChangedCount(ws);
}

function buildCanonicalItemSigs(progPtr: usize): usize {
  let sb: usize = bufNew(1024);
  let cur: usize = changetype<AstNode>(progPtr).firstChild;
  while (cur != 0) {
    let d: AstNode = changetype<AstNode>(cur);
    let k: i32 = d.kind;
    if ((k == NK_FN || k == NK_ENTITY || k == NK_METACLASS || k == NK_STRUCT || k == NK_LET || k == NK_GLOBAL_LET) && d.nameLen > 0) {
      appendSignatureStr(sb, progPtr, cur);
      bufByte(sb, 10);
    }
    cur = d.next;
  }
  return sb;
}

function extractLocalRefNames(refs: RefList, bufPtr: usize, bufLenVal: i32): void {
  // Scan cached JSON `"name":"..."` entries (bytes 34,110,97,109,101,34,58,34) so `references` remains complete on cache hit
  let i: i32 = 0;
  while (i + 8 < bufLenVal) {
    if (
      (load<u8>(bufPtr + (i as usize)) as i32) == 34 &&
      (load<u8>(bufPtr + ((i + 1) as usize)) as i32) == 110 &&
      (load<u8>(bufPtr + ((i + 2) as usize)) as i32) == 97 &&
      (load<u8>(bufPtr + ((i + 3) as usize)) as i32) == 109 &&
      (load<u8>(bufPtr + ((i + 4) as usize)) as i32) == 101 &&
      (load<u8>(bufPtr + ((i + 5) as usize)) as i32) == 34 &&
      (load<u8>(bufPtr + ((i + 6) as usize)) as i32) == 58 &&
      (load<u8>(bufPtr + ((i + 7) as usize)) as i32) == 34
    ) {
      let s: i32 = i + 8;
      let e: i32 = s;
      while (e < bufLenVal && (load<u8>(bufPtr + (e as usize)) as i32) != 34) e += 1;
      if (e > s) addUniqueRefName(refs, bufPtr + (s as usize), e - s);
      i = e + 1;
      continue;
    }
    i += 1;
  }
}

export function lspCoreInputPtr(fileId: i32): usize {
  let db: usize = ensureQueryDb();
  return queryGetInputPtr(db, fileId);
}

const MAX_GOOD_FILES: i32 = 64;
let gLastGoodJsonPtr: usize = 0;
let gLastGoodJsonLen: usize = 0;
let gLastGoodJsonCap: usize = 0;
let gProbeBuf: usize = 0;
let gProbeBufCap: i32 = 0;

function ensureLastGoodTables(): void {
  if (gLastGoodJsonPtr == 0) {
    gLastGoodJsonPtr = alloc(MAX_GOOD_FILES * 8);
    gLastGoodJsonLen = alloc(MAX_GOOD_FILES * 4);
    gLastGoodJsonCap = alloc(MAX_GOOD_FILES * 4);
    for (let i: i32 = 0; i < MAX_GOOD_FILES; i++) {
      store<usize>(gLastGoodJsonPtr + ((i * 8) as usize), 0);
      store<i32>(gLastGoodJsonLen + ((i * 4) as usize), 0);
      store<i32>(gLastGoodJsonCap + ((i * 4) as usize), 0);
    }
  }
}

function saveLastGoodJson(fileId: i32, srcPtr: usize, len: i32): void {
  if (fileId <= 0 || len <= 0) return;
  if (gQueryDb != 0) {
    let gm: i32 = queryBeginCompute(gQueryDb, Q_FILE_GOOD_JSON, fileId);
    queryGetInputPtr(gQueryDb, fileId);
    queryEndCompute(gQueryDb, gm, srcPtr, len);
  }
}

export function lspCoreDisposeFile(fileId: i32): i32 {
  if (gLastGoodJsonLen != 0 && fileId > 0 && fileId < MAX_GOOD_FILES) {
    store<i32>(gLastGoodJsonLen + ((fileId * 4) as usize), 0);
  }
  if (gWsIndex != 0) {
    wsDisposeResource(gWsIndex, fileId);
  }
  if (gQueryDb == 0) return 0;
  let evicted: i32 = queryRemoveInput(gQueryDb, fileId);
  queryCompact(gQueryDb);
  return evicted;
}

export function lspCoreCancel(flag: i32): void {
  let db: usize = ensureQueryDb();
  if (flag != 0) queryCancel(db);
  else queryResetCancel(db);
}

export function lspCoreSetSafeMemory(flag: i32): void {
  let next: i32 = flag != 0 ? 1 : 0;
  if (next != gLspSafeMemory) {
    gLspSafeMemory = next;
    if (gQueryDb != 0) queryInvalidateDomain(gQueryDb, DOM_SAFE_MEMORY);
  }
}

export function lspCoreSaveSnapshot(outPtr: usize, maxCap: i32): i32 {
  let db: usize = ensureQueryDb();
  return querySaveSnapshot(db, outPtr, maxCap);
}

export function lspCoreLoadSnapshot(inPtr: usize, inLen: i32): i32 {
  let db: usize = ensureQueryDb();
  return queryLoadSnapshot(db, inPtr, inLen);
}

export function lspCoreMergeSnapshot(inPtr: usize, inLen: i32): i32 {
  let db: usize = ensureQueryDb();
  return queryMergeSnapshot(db, inPtr, inLen);
}

export function lspCorePrepareInput(fileId: i32, srcPtr: usize, srcLen: i32, durability: i32): i32 {
  let db: usize = ensureQueryDb();
  if (queryIsCancelled(db) != 0) return QUERY_CANCELLED;
  querySetInput(db, fileId, srcPtr, srcLen, durability);
  let sigIdx: i32 = queryCheckMemo(db, Q_ITEM_SIGS, fileId);
  if (sigIdx == QUERY_CANCELLED) return QUERY_CANCELLED;
  if (sigIdx < 0) return 0;
  let jsonIdx: i32 = queryCheckMemo(db, Q_FILE_JSON, fileId);
  if (jsonIdx == QUERY_CANCELLED) return QUERY_CANCELLED;
  if (jsonIdx >= 0) {
    let accPtrs: ptr<usize> = alloc(16 * 8) as ptr<usize>;
    let accLens: ptr<i32> = alloc(16 * 4) as ptr<i32>;
    let nAcc: i32 = queryCollectAccumulated(db, jsonIdx, ACC_DIAG, accPtrs, accLens, 16);
    if (nAcc > 0) {
      for (let ai: i32 = 0; ai < nAcc; ai++) {
        if (accLens[ai] > 0) host_eprint(accPtrs[ai], accLens[ai]);
      }
    } else {
      let diagIdx: i32 = queryCheckMemo(db, Q_FILE_DIAGS, fileId);
      if (diagIdx >= 0 && queryMemoValLen(db, diagIdx) > 0) {
        host_eprint(queryMemoValPtr(db, diagIdx), queryMemoValLen(db, diagIdx));
      }
    }
    let vPtr: usize = queryMemoValPtr(db, jsonIdx);
    let vLen: i32 = queryMemoValLen(db, jsonIdx);
    if (vPtr != 0 && vLen > 0) {
      host_print(vPtr, vLen);
      return 1;
    }
  }
  return 0;
}

function hasTopDeclName(progPtr: usize, namePtr: usize, nameLen: i32, kindMask: i32): bool {
  let cur: usize = changetype<AstNode>(progPtr).firstChild;
  while (cur != 0) {
    let d: AstNode = changetype<AstNode>(cur);
    let k: i32 = d.kind;
    if ((kindMask & 1) != 0 && (k == NK_ENTITY || k == NK_STRUCT || k == NK_CLASS || k == NK_METACLASS || k == NK_NEWTYPE)) {
      if (d.nameLen > 0 && sliceEq(d.namePtr, d.nameLen, namePtr, nameLen)) return true;
    }
    if ((kindMask & 2) != 0 && (k == NK_GLOBAL_LET || k == NK_FN)) {
      if (d.nameLen > 0 && sliceEq(d.namePtr, d.nameLen, namePtr, nameLen)) return true;
    }
    cur = d.next;
  }
  return false;
}

function appendPolyglotStubForName(progPtr: usize, tail: usize, line: i32, col: i32, namePtr: usize, nameLen: i32): usize {
  if (namePtr == 0 || nameLen <= 0) return tail;
  if (!hasTopDeclName(progPtr, namePtr, nameLen, 1)) {
    let entPtr: usize = newNode(NK_ENTITY, line, col);
    let ent: AstNode = changetype<AstNode>(entPtr);
    ent.namePtr = namePtr;
    ent.nameLen = nameLen;
    if (tail == 0) changetype<AstNode>(progPtr).firstChild = entPtr;
    else changetype<AstNode>(tail).next = entPtr;
    tail = entPtr;
  }
  if (!hasTopDeclName(progPtr, namePtr, nameLen, 2)) {
    let tyPtr: usize = newNode(NK_TYPE_NAMED, line, col);
    changetype<AstNode>(tyPtr).namePtr = namePtr;
    changetype<AstNode>(tyPtr).nameLen = nameLen;
    let glPtr: usize = newNode(NK_GLOBAL_LET, line, col);
    let gl: AstNode = changetype<AstNode>(glPtr);
    gl.namePtr = namePtr;
    gl.nameLen = nameLen;
    gl.typeNode = tyPtr;
    if (tail == 0) changetype<AstNode>(progPtr).firstChild = glPtr;
    else changetype<AstNode>(tail).next = glPtr;
    tail = glPtr;
  }
  return tail;
}

function attachPolyglotImportStubs(progPtr: usize): usize {
  let origTail: usize = changetype<AstNode>(progPtr).firstChild;
  if (origTail != 0) {
    while (changetype<AstNode>(origTail).next != 0) {
      origTail = changetype<AstNode>(origTail).next;
    }
  }
  let tail: usize = origTail;
  let stopAt: usize = origTail;
  let stemLenSlot: ptr<i32> = alloc(4) as ptr<i32>;
  let cur: usize = changetype<AstNode>(progPtr).firstChild;
  while (cur != 0) {
    let imp: AstNode = changetype<AstNode>(cur);
    if (imp.kind == NK_IMPORT && imp.nameLen > 0 && langDetectExt(imp.namePtr, imp.nameLen) != LANG_UNKNOWN) {
      let hasProp: bool = false;
      let pCur: usize = imp.firstChild;
      while (pCur != 0) {
        let an: AstNode = changetype<AstNode>(pCur);
        if (an.kind == NK_PROP && an.extLen > 0) {
          hasProp = true;
          let localPtr: usize = (an.nameLen > 0 && an.namePtr != 0) ? an.namePtr : an.extPtr;
          let localLen: i32 = (an.nameLen > 0 && an.namePtr != 0) ? an.nameLen : an.extLen;
          tail = appendPolyglotStubForName(progPtr, tail, imp.line, imp.col, localPtr, localLen);
        }
        pCur = an.next;
      }
      if (!hasProp) {
        store<i32>(stemLenSlot as usize, 0);
        let stemPtr: usize = langStemName(imp.namePtr, imp.nameLen, stemLenSlot as usize);
        let stemLen: i32 = load<i32>(stemLenSlot as usize);
        tail = appendPolyglotStubForName(progPtr, tail, imp.line, imp.col, stemPtr, stemLen);
      }
    }
    if (cur == stopAt) break;
    cur = imp.next;
  }
  return origTail;
}

function cstHasError(arenaPtr: usize, nodeId: i32, depth: i32): bool {
  if (depth > 1024 || nodeId < 0) return false;
  let n: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, nodeId));
  if (n.kind == CST_ERROR && n.end > n.start) return true;
  let ch: i32 = n.firstChild;
  while (ch >= 0) {
    if (cstHasError(arenaPtr, ch, depth + 1)) return true;
    ch = changetype<CstNode>(cstNodePtr(arenaPtr, ch)).nextSibling;
  }
  return false;
}

function lspCoreBuildJsonEx(
  arena: usize,
  root: i32,
  srcBuf: usize,
  srcLen: i32,
  withQuery: i32,
  fileId: i32,
  suppressPrint: i32
): usize {
  let lastLc: ptr<i32> = alloc(8) as ptr<i32>;
  lastLc[0] = -1;
  lastLc[1] = -1;
  let langMask: i32 = dslDetectSourceLangMask(srcBuf, srcLen);
  setCheckDiagLocale((langMask & LANG_AR) != 0 ? 1 : 0);
  let diagBuf: usize = withQuery != 0 ? bufNew(512) : 0;
  let hadSyntaxErr: bool = false;
  if (root >= 0 && arena != 0) {
    if (suppressPrint != 0) {
      hadSyntaxErr = cstHasError(arena, root, 0);
    } else {
      collectLspCstErrors(arena, root, srcBuf, lastLc, diagBuf, 0, langMask);
      hadSyntaxErr = lastLc[0] >= 0;
    }
  }
  if (withQuery != 0 && fileId > 0 && fileId < 64) {
    if (gFileHadErr == 0) gFileHadErr = alloc(64);
    store<u8>(gFileHadErr + (fileId as usize), hadSyntaxErr ? 1 : 0);
  }
  let progPtr: usize = lowerGlrCstToAst(arena, root, srcBuf);
  synthesizeMainFromTopStmts(progPtr);
  elaborateProgram(progPtr);

  let cgPtr: usize = (root >= 0 && arena != 0) ? cgNew(arena, root) : 0;
  let fStartL: ptr<i32> = alloc(128 * 4) as ptr<i32>;
  let fEndL: ptr<i32> = alloc(128 * 4) as ptr<i32>;
  let fCnt: i32 = cgPtr != 0 ? cgCollectFoldingRanges(cgPtr, fStartL, fEndL, 128) : 0;

  let db: usize = 0;
  let sigMemo: i32 = -1;
  let jsonMemo: i32 = -1;
  let fnCheckHits: i32 = 0;
  let fnCheckMisses: i32 = 0;
  let skipMask: usize = 0;
  let defFnCount: i32 = 0;
  let fnKeys: ptr<i32> = 0 as ptr<i32>;

  if (withQuery != 0) {
    db = ensureQueryDb();
    let diagMemo: i32 = queryBeginCompute(db, Q_FILE_DIAGS, fileId);
    queryGetInputPtr(db, fileId);
    if (bufLen(diagBuf) > 0) {
      queryAccumulate(db, ACC_DIAG, changetype<Buf>(diagBuf).data as usize, bufLen(diagBuf));
    }
    queryEndCompute(db, diagMemo, changetype<Buf>(diagBuf).data as usize, bufLen(diagBuf));

    sigMemo = queryBeginCompute(db, Q_ITEM_SIGS, fileId);
    queryGetInputPtr(db, fileId);
    let sigAll: usize = buildCanonicalItemSigs(progPtr);
    queryEndCompute(db, sigMemo, changetype<Buf>(sigAll).data as usize, bufLen(sigAll));
    lspCoreSyncParsedSymbols(fileId, srcBuf, srcLen, progPtr);

    skipMask = alloc(256);
    fnKeys = alloc(256 * 4) as ptr<i32>;
    let fCur: usize = changetype<AstNode>(progPtr).firstChild;
    while (fCur != 0) {
      let fnN: AstNode = changetype<AstNode>(fCur);
      if (fnN.kind == NK_FN && (fnN.op & 2) == 0 && defFnCount < 256) {
        let fKey: i32 = ((fileId * 65537) ^ (queryHashLo(fnN.namePtr, fnN.nameLen) & 1073741823)) & 2147483647;
        fnKeys[defFnCount] = fKey;
        let endL: i32 = findFnEndLine(fStartL, fEndL, fCnt, fnN);
        let sOff: i32 = lineStartOffset(srcBuf, srcLen, fnN.line);
        let eOff: i32 = lineEndOffset(srcBuf, srcLen, endL);
        if (eOff < sOff) eOff = sOff;
        let fm: i32 = queryBeginCompute(db, Q_FN_BODY, fKey);
        queryGetInputPtr(db, fileId);
        queryEndCompute(db, fm, srcBuf + (sOff as usize), eOff - sOff);

        let chkHit: i32 = queryCheckMemo(db, Q_FN_CHECK, fKey);
        if (chkHit >= 0 && (load<u8>(queryMemoValPtr(db, chkHit)) as i32) == 0) {
          store<u8>(skipMask + (defFnCount as usize), 1);
          fnCheckHits += 1;
        } else {
          store<u8>(skipMask + (defFnCount as usize), 0);
          fnCheckMisses += 1;
        }
        defFnCount += 1;
      }
      fCur = fnN.next;
    }
  }

  let didCheck: bool = !hadSyntaxErr && glrLowerErrorCount() == 0;
  if (didCheck && progPtr != 0) {
    let origTail: usize = attachPolyglotImportStubs(progPtr);
    setCheckerExitOnError(0);
    verifyDiProgram(progPtr);
    checkProgramWithSkip(progPtr, skipMask, defFnCount);
    verifyOntologyProgram(progPtr);
    verifyUnitsProgram(progPtr);
    verifyRequiresProgram(progPtr);
    verifyOwnershipProgramMode(progPtr, false, gLspSafeMemory != 0, 0);
    if (origTail != 0) changetype<AstNode>(origTail).next = 0;
    else changetype<AstNode>(progPtr).firstChild = 0;
  }

  if (withQuery != 0 && db != 0) {
    if (didCheck) {
      let okBuf: usize = alloc(4);
      store<u8>(okBuf, checkErrorCount() == 0 ? 0 : 1);
      for (let di: i32 = 0; di < defFnCount; di++) {
        if ((load<u8>(skipMask + (di as usize)) as i32) == 0) {
          let cm: i32 = queryBeginCompute(db, Q_FN_CHECK, fnKeys[di]);
          queryCheckMemo(db, Q_FN_BODY, fnKeys[di]);
          queryCheckMemo(db, Q_ITEM_SIGS, fileId);
          queryEndCompute(db, cm, okBuf, 1);
        }
      }
    }
    jsonMemo = queryBeginCompute(db, Q_FILE_JSON, fileId);
    queryGetInputPtr(db, fileId);
    queryGetDomainRevision(db, DOM_SAFE_MEMORY);
    queryCheckMemo(db, Q_ITEM_SIGS, fileId);
    queryCheckMemo(db, Q_FILE_DIAGS, fileId);
  }

  let refNames: RefList = changetype<RefList>(alloc(sizeof(RefList)));
  refNames.cap = 256;
  refNames.ptrs = alloc(256 * 8) as ptr<usize>;
  refNames.lens = alloc(256 * 4) as ptr<i32>;
  refNames.count = 0;

  let out: usize = bufNew(32768);
  bufStr(out, "{\"symbols\":[");
  let first: i32 = 1;
  let cur: usize = changetype<AstNode>(progPtr).firstChild;
  while (cur != 0) {
    let d: AstNode = changetype<AstNode>(cur);
    let k: i32 = d.kind;
    if ((k == NK_FN || k == NK_ENTITY || k == NK_METACLASS || k == NK_STRUCT || k == NK_LET || k == NK_GLOBAL_LET) && d.nameLen > 0) {
      if (first == 0) bufByte(out, 44);
      first = 0;
      bufStr(out, "{\"name\":");
      bufJsonStr(out, d.namePtr as ptr<u8>, d.nameLen);
      bufStr(out, ",\"kind\":");
      if (k == NK_FN) bufStr(out, "\"fn\"");
      else if (k == NK_ENTITY) bufStr(out, "\"entity\"");
      else if (k == NK_METACLASS) bufStr(out, "\"meta\"");
      else if (k == NK_STRUCT) bufStr(out, "\"struct\"");
      else bufStr(out, "\"let\"");
      bufStr(out, ",\"line\":");
      bufI32(out, d.line);
      bufStr(out, ",\"col\":");
      bufI32(out, d.col);
      let pCnt: i32 = 0;
      let pCur: usize = d.firstChild;
      while (pCur != 0) { pCnt += 1; pCur = changetype<AstNode>(pCur).next; }
      bufStr(out, ",\"params\":");
      bufI32(out, pCnt);
      bufStr(out, ",\"detail\":");
      let detBuf: usize = bufNew(64);
      appendDeclDetail(detBuf, progPtr, cur);
      bufJsonBytes(out, changetype<Buf>(detBuf).data as usize, bufLen(detBuf));
      bufStr(out, ",\"signature\":");
      let sigBuf: usize = bufNew(256);
      appendSignatureStr(sigBuf, progPtr, cur);
      bufJsonBytes(out, changetype<Buf>(sigBuf).data as usize, bufLen(sigBuf));

      if (k == NK_FN) {
        bufStr(out, ",\"returnType\":");
        let rtBuf: usize = bufNew(64);
        appendInferredType(rtBuf, progPtr, cur);
        bufJsonBytes(out, changetype<Buf>(rtBuf).data as usize, bufLen(rtBuf));
        bufStr(out, ",\"paramDetails\":[");
        let ppCur: usize = d.firstChild;
        let firstP: i32 = 1;
        while (ppCur != 0) {
          let pn: AstNode = changetype<AstNode>(ppCur);
          if (pn.kind == NK_PARAM && pn.nameLen > 0) {
            if (firstP == 0) bufByte(out, 44);
            firstP = 0;
            bufStr(out, "{\"name\":");
            bufJsonBytes(out, pn.namePtr, pn.nameLen);
            bufStr(out, ",\"type\":");
            let ptBuf: usize = bufNew(64);
            appendInferredType(ptBuf, progPtr, ppCur);
            bufJsonBytes(out, changetype<Buf>(ptBuf).data as usize, bufLen(ptBuf));
            bufByte(out, 125);
          }
          ppCur = pn.next;
        }
        bufByte(out, 93);
      } else if (k == NK_STRUCT || k == NK_ENTITY || k == NK_METACLASS) {
        bufStr(out, ",\"typeParams\":[");
        let tpCur: usize = d.left;
        let firstTp: i32 = 1;
        while (tpCur != 0) {
          let tpNode: AstNode = changetype<AstNode>(tpCur);
          if (tpNode.kind == NK_PARAM && tpNode.nameLen > 0) {
            if (firstTp == 0) bufByte(out, 44);
            firstTp = 0;
            bufJsonBytes(out, tpNode.namePtr, tpNode.nameLen);
          }
          tpCur = tpNode.next;
        }
        bufStr(out, "],\"fields\":[");
        let fCur: usize = d.firstChild;
        let firstF: i32 = 1;
        while (fCur != 0) {
          let fnNode: AstNode = changetype<AstNode>(fCur);
          if ((fnNode.kind == NK_FIELD || fnNode.kind == NK_PROP) && fnNode.nameLen > 0) {
            if (firstF == 0) bufByte(out, 44);
            firstF = 0;
            bufStr(out, "{\"name\":");
            bufJsonBytes(out, fnNode.namePtr, fnNode.nameLen);
            bufStr(out, ",\"type\":");
            let ftBuf: usize = bufNew(64);
            appendInferredType(ftBuf, progPtr, fCur);
            bufJsonBytes(out, changetype<Buf>(ftBuf).data as usize, bufLen(ftBuf));
            bufStr(out, ",\"line\":");
            bufI32(out, fnNode.line);
            bufStr(out, ",\"col\":");
            bufI32(out, fnNode.col);
            bufByte(out, 125);
            addUniqueRefName(refNames, fnNode.namePtr, fnNode.nameLen);
          }
          fCur = fnNode.next;
        }
        bufStr(out, "],\"methods\":[");
        let mCur: usize = changetype<AstNode>(progPtr).firstChild;
        let firstM: i32 = 1;
        while (mCur != 0) {
          let mNode: AstNode = changetype<AstNode>(mCur);
          if (mNode.kind == NK_FN && mNode.nameLen > d.nameLen + 1 &&
              sliceEq(mNode.namePtr, d.nameLen, d.namePtr, d.nameLen) &&
              (load<u8>(mNode.namePtr + (d.nameLen as usize)) as i32) == 95) {
            let shortPtr: usize = mNode.namePtr + ((d.nameLen + 1) as usize);
            let shortLen: i32 = mNode.nameLen - (d.nameLen + 1);
            if (firstM == 0) bufByte(out, 44);
            firstM = 0;
            bufStr(out, "{\"name\":");
            bufJsonBytes(out, shortPtr, shortLen);
            bufStr(out, ",\"returnType\":");
            let mrBuf: usize = bufNew(64);
            appendInferredType(mrBuf, progPtr, mCur);
            bufJsonBytes(out, changetype<Buf>(mrBuf).data as usize, bufLen(mrBuf));
            bufStr(out, ",\"signature\":");
            let msBuf: usize = bufNew(128);
            appendSignatureStr(msBuf, progPtr, mCur);
            bufJsonBytes(out, changetype<Buf>(msBuf).data as usize, bufLen(msBuf));
            bufStr(out, ",\"line\":");
            bufI32(out, mNode.line);
            bufStr(out, ",\"col\":");
            bufI32(out, mNode.col);
            bufByte(out, 125);
          }
          mCur = mNode.next;
        }
        bufByte(out, 93);
      }

      bufByte(out, 125);
      addUniqueRefName(refNames, d.namePtr, d.nameLen);
    }
    cur = d.next;
  }

  // Locals + extra inlay hints (untyped local `let`s)
  let hintsBuf: usize = bufNew(4096);
  let ls: LocalEmitState = changetype<LocalEmitState>(alloc(sizeof(LocalEmitState)));
  ls.out = out;
  ls.progPtr = progPtr;
  ls.firstLocal = 1;
  ls.firstHint = 1;
  ls.hintsBuf = hintsBuf;
  ls.refs = refNames;

  // Seed top-level hints for omitted types (missing fn return types, untyped let/global_let, untyped struct fields)
  let hCur: usize = changetype<AstNode>(progPtr).firstChild;
  while (hCur != 0) {
    let hd: AstNode = changetype<AstNode>(hCur);
    let hk: i32 = hd.kind;
    if (hk == NK_FN && hd.nameLen > 0) {
      let htBuf: usize = bufNew(64);
      if (hd.resolvedType != 0) {
        appendResolvedType(htBuf, progPtr, hd.resolvedType, 0);
      } else {
        appendInferredType(htBuf, progPtr, hCur);
      }
      if (bufLen(htBuf) > 0) {
        let hLine: i32 = (hd.extra == 0 && hd.endLine > 0) ? hd.endLine : hd.line;
        let hCol: i32 = (hd.extra == 0 && hd.endCol > 0) ? hd.endCol : (hd.col + hd.nameLen);
        if (ls.firstHint == 0) bufByte(hintsBuf, 44);
        ls.firstHint = 0;
        bufStr(hintsBuf, "{\"line\":");
        bufI32(hintsBuf, hLine);
        bufStr(hintsBuf, ",\"col\":");
        bufI32(hintsBuf, hCol);
        bufStr(hintsBuf, ",\"label\":\": ");
        bufBytes(hintsBuf, changetype<Buf>(htBuf).data as ptr<u8>, bufLen(htBuf));
        bufStr(hintsBuf, "\"}");
      }
    } else if ((hk == NK_LET || hk == NK_GLOBAL_LET) && hd.typeNode == 0 && hd.nameLen > 0) {
      let htBuf: usize = bufNew(64);
      if (hd.resolvedType != 0) {
        appendResolvedType(htBuf, progPtr, hd.resolvedType, 0);
      } else {
        appendInferredType(htBuf, progPtr, hCur);
      }
      if (bufLen(htBuf) > 0) {
        if (ls.firstHint == 0) bufByte(hintsBuf, 44);
        ls.firstHint = 0;
        bufStr(hintsBuf, "{\"line\":");
        bufI32(hintsBuf, hd.line);
        bufStr(hintsBuf, ",\"col\":");
        bufI32(hintsBuf, hd.col + hd.nameLen);
        bufStr(hintsBuf, ",\"label\":\": ");
        bufBytes(hintsBuf, changetype<Buf>(htBuf).data as ptr<u8>, bufLen(htBuf));
        bufStr(hintsBuf, "\"}");
      }
    } else if (hk == NK_STRUCT || hk == NK_CLASS || hk == NK_ENTITY || hk == NK_METACLASS) {
      let fCur: usize = hd.firstChild;
      while (fCur != 0) {
        let fldN: AstNode = changetype<AstNode>(fCur);
        if ((fldN.kind == NK_FIELD || fldN.kind == NK_PROP) && fldN.typeNode == 0 && fldN.nameLen > 0 && fldN.resolvedType != 0) {
          let ftBuf: usize = bufNew(64);
          appendResolvedType(ftBuf, progPtr, fldN.resolvedType, 0);
          if (bufLen(ftBuf) > 0) {
            if (ls.firstHint == 0) bufByte(hintsBuf, 44);
            ls.firstHint = 0;
            bufStr(hintsBuf, "{\"line\":");
            bufI32(hintsBuf, fldN.line);
            bufStr(hintsBuf, ",\"col\":");
            bufI32(hintsBuf, fldN.col + fldN.nameLen);
            bufStr(hintsBuf, ",\"label\":\": ");
            bufBytes(hintsBuf, changetype<Buf>(ftBuf).data as ptr<u8>, bufLen(ftBuf));
            bufStr(hintsBuf, "\"}");
          }
        }
        fCur = fldN.next;
      }
    }
    hCur = hd.next;
  }

  bufStr(out, "],\"locals\":[");
  let revNow: i32 = (withQuery != 0 && db != 0) ? queryDbRevision(db) : 0;
  let fnCount: i32 = 0;
  let fnBackdates: i32 = 0;
  let fnLocalHits: i32 = 0;
  let fnLocalMisses: i32 = 0;
  let lCur: usize = changetype<AstNode>(progPtr).firstChild;
  while (lCur != 0) {
    let fnNode: AstNode = changetype<AstNode>(lCur);
    if (fnNode.kind == NK_FN && fnNode.nameLen > 0) {
      ls.fnPtr = fnNode.namePtr;
      ls.fnLen = fnNode.nameLen;
      ls.startLine = fnNode.line;
      ls.endLine = findFnEndLine(fStartL, fEndL, fCnt, fnNode);

      if (withQuery != 0 && db != 0) {
        let sOff: i32 = lineStartOffset(srcBuf, srcLen, fnNode.line);
        let eOff: i32 = lineEndOffset(srcBuf, srcLen, ls.endLine);
        if (eOff < sOff) eOff = sOff;
        let fnKey: i32 = ((fileId * 65537) ^ (queryHashLo(fnNode.namePtr, fnNode.nameLen) & 1073741823)) & 2147483647;
        let fm: i32 = queryCheckMemo(db, Q_FN_BODY, fnKey);
        if (fm < 0) {
          fm = queryBeginCompute(db, Q_FN_BODY, fnKey);
          queryGetInputPtr(db, fileId);
          queryEndCompute(db, fm, srcBuf + (sOff as usize), eOff - sOff);
        }
        fnCount += 1;
        if (queryMemoChangedAt(db, fm) < revNow) fnBackdates += 1;

        let locHit: i32 = queryCheckMemo(db, Q_FN_LOCALS, fnKey);
        if (locHit >= 0) {
          fnLocalHits += 1;
          let lp: usize = queryMemoValPtr(db, locHit);
          let ll: i32 = queryMemoValLen(db, locHit);
          if (ll > 0) {
            if (ls.firstLocal == 0) bufByte(out, 44);
            ls.firstLocal = 0;
            bufBytes(out, lp as ptr<u8>, ll);
            extractLocalRefNames(ls.refs, lp, ll);
          }
          lCur = fnNode.next;
          continue;
        }
        fnLocalMisses += 1;
        let locMemo: i32 = queryBeginCompute(db, Q_FN_LOCALS, fnKey);
        queryCheckMemo(db, Q_FN_BODY, fnKey);
        queryCheckMemo(db, Q_ITEM_SIGS, fileId);
        let fnLocBuf: usize = bufNew(512);
        let origOut: usize = ls.out;
        let origFirst: i32 = ls.firstLocal;
        ls.out = fnLocBuf;
        ls.firstLocal = 1;
        let pCur: usize = fnNode.firstChild;
        while (pCur != 0) {
          if (changetype<AstNode>(pCur).kind == NK_PARAM) {
            emitLocalEntry(ls, pCur, "param" as ptr<u8>);
          }
          pCur = changetype<AstNode>(pCur).next;
        }
        collectLocalsInStmt(ls, fnNode.right, 0);
        ls.out = origOut;
        ls.firstLocal = origFirst;
        let flp: ptr<u8> = changetype<Buf>(fnLocBuf).data as ptr<u8>;
        let fll: i32 = bufLen(fnLocBuf);
        queryEndCompute(db, locMemo, flp as usize, fll);
        if (fll > 0) {
          if (ls.firstLocal == 0) bufByte(out, 44);
          ls.firstLocal = 0;
          bufBytes(out, flp, fll);
        }
      } else {
        let pCur: usize = fnNode.firstChild;
        while (pCur != 0) {
          if (changetype<AstNode>(pCur).kind == NK_PARAM) {
            emitLocalEntry(ls, pCur, "param" as ptr<u8>);
          }
          pCur = changetype<AstNode>(pCur).next;
        }
        collectLocalsInStmt(ls, fnNode.right, 0);
      }
    }
    lCur = fnNode.next;
  }

  bufStr(out, "],\"imports\":[");
  let iCur: usize = changetype<AstNode>(progPtr).firstChild;
  let firstImp: i32 = 1;
  while (iCur != 0) {
    let imp: AstNode = changetype<AstNode>(iCur);
    if (imp.kind == NK_IMPORT && imp.nameLen > 0) {
      if (firstImp == 0) bufByte(out, 44);
      firstImp = 0;
      bufStr(out, "{\"path\":");
      bufJsonBytes(out, imp.namePtr, imp.nameLen);
      bufStr(out, ",\"line\":");
      bufI32(out, imp.line);
      bufStr(out, ",\"col\":");
      bufI32(out, imp.col);
      bufStr(out, ",\"specs\":[");
      let pCur: usize = imp.firstChild;
      let firstSpec: i32 = 1;
      while (pCur != 0) {
        let an: AstNode = changetype<AstNode>(pCur);
        if (an.kind == NK_PROP && an.extLen > 0) {
          if (firstSpec == 0) bufByte(out, 44);
          firstSpec = 0;
          bufStr(out, "{\"name\":");
          bufJsonBytes(out, an.extPtr, an.extLen);
          bufStr(out, ",\"alias\":");
          if (an.nameLen > 0 && an.namePtr != 0) {
            bufJsonBytes(out, an.namePtr, an.nameLen);
          } else {
            bufStr(out, "null");
          }
          bufByte(out, 125);
        }
        pCur = an.next;
      }
      bufStr(out, "]}");
    }
    iCur = imp.next;
  }

  bufStr(out, "],\"foldingRanges\":[");
  for (let fi: i32 = 0; fi < fCnt; fi++) {
    if (fi > 0) bufByte(out, 44);
    bufStr(out, "{\"startLine\":");
    bufI32(out, fStartL[fi]);
    bufStr(out, ",\"endLine\":");
    bufI32(out, fEndL[fi]);
    bufByte(out, 125);
  }

  if (withQuery != 0 && db != 0 && gElidedCount >= 2 && root >= 0 && arena != 0) {
    let eKeysR: ptr<i32> = gElidedKeys as ptr<i32>;
    let eStartsR: ptr<i32> = gElidedStarts as ptr<i32>;
    let eClosesR: ptr<i32> = gElidedCloses as ptr<i32>;
    let eHitR: ptr<u8> = gElidedHit as ptr<u8>;
    let rRelS: ptr<i32> = alloc(512 * 4) as ptr<i32>;
    let rRelL: ptr<i32> = alloc(512 * 4) as ptr<i32>;
    let rCntSlot: ptr<i32> = alloc(4) as ptr<i32>;
    let rPack: ptr<i32> = alloc((1 + 512 * 2) * 4) as ptr<i32>;
    for (let fi: i32 = 0; fi < gElidedCount; fi++) {
      if (eHitR[fi] == 0) {
        rCntSlot[0] = 0;
        collectIdentSpansInRange(arena, root, eStartsR[fi], eClosesR[fi] + 1, eStartsR[fi], rRelS, rRelL, rCntSlot, 512, 0);
        let cntR: i32 = rCntSlot[0];
        rPack[0] = cntR;
        for (let k: i32 = 0; k < cntR; k++) {
          rPack[1 + k * 2] = rRelS[k];
          rPack[2 + k * 2] = rRelL[k];
        }
        let rm: i32 = queryBeginCompute(db, Q_FN_REFS, eKeysR[fi]);
        queryEndCompute(db, rm, rPack as usize, (1 + cntR * 2) * 4);
      }
    }
  }

  bufStr(out, "],\"references\":{");
  if (cgPtr != 0) {
    let rStarts: ptr<i32> = alloc(64 * 4) as ptr<i32>;
    let rEnds: ptr<i32> = alloc(64 * 4) as ptr<i32>;
    let rlAddr: usize = alloc(8);
    let rlPtr: ptr<i32> = rlAddr as ptr<i32>;
    let rcPtr: ptr<i32> = (rlAddr + 4) as ptr<i32>;
    let firstSymRef: i32 = 1;
    let eKeysM: ptr<i32> = gElidedKeys as ptr<i32>;
    let eStartsM: ptr<i32> = gElidedStarts as ptr<i32>;
    let eHitM: ptr<u8> = gElidedHit as ptr<u8>;
    for (let ni: i32 = 0; ni < refNames.count; ni++) {
      let np: usize = refNames.ptrs[ni];
      let nl: i32 = refNames.lens[ni];
      if (firstSymRef == 0) bufByte(out, 44);
      firstSymRef = 0;
      bufJsonBytes(out, np, nl);
      bufStr(out, ":[");
      let rCnt: i32 = cgFindIdentRefs(cgPtr, np, nl, rStarts, rEnds, 64);
      if (withQuery != 0 && db != 0 && gLastParseHits > 0 && gElidedCount >= 2) {
        for (let fi: i32 = 0; fi < gElidedCount && rCnt < 64; fi++) {
          if (eHitM[fi] != 0) {
            let hitRef: i32 = queryCheckMemo(db, Q_FN_REFS, eKeysM[fi]);
            if (hitRef >= 0) {
              let rp: ptr<i32> = queryMemoValPtr(db, hitRef) as ptr<i32>;
              let rl: i32 = queryMemoValLen(db, hitRef);
              if (rl >= 4) {
                let sCnt: i32 = rp[0];
                let baseS: i32 = eStartsM[fi];
                for (let k: i32 = 0; k < sCnt && rCnt < 64 && (4 + k * 8 + 8) <= rl; k++) {
                  let tokLen: i32 = rp[2 + k * 2];
                  if (tokLen == nl) {
                    let absS: i32 = baseS + rp[1 + k * 2];
                    if (sliceEq(srcBuf + (absS as usize), tokLen, np, nl)) {
                      let dupRef: bool = false;
                      for (let di: i32 = 0; di < rCnt; di++) {
                        if (rStarts[di] == absS) { dupRef = true; break; }
                      }
                      if (!dupRef) {
                        rStarts[rCnt] = absS;
                        rEnds[rCnt] = absS + tokLen;
                        rCnt += 1;
                      }
                    }
                  }
                }
              }
            }
          }
        }
        for (let si: i32 = 1; si < rCnt; si++) {
          let ks: i32 = rStarts[si];
          let ke: i32 = rEnds[si];
          let sj: i32 = si - 1;
          while (sj >= 0 && rStarts[sj] > ks) {
            rStarts[sj + 1] = rStarts[sj];
            rEnds[sj + 1] = rEnds[sj];
            sj -= 1;
          }
          rStarts[sj + 1] = ks;
          rEnds[sj + 1] = ke;
        }
      }
      for (let ri: i32 = 0; ri < rCnt; ri++) {
        if (ri > 0) bufByte(out, 44);
        lspLineCol(srcBuf, rStarts[ri], rlPtr, rcPtr);
        let colS: i32 = rcPtr[0];
        let colE: i32 = colS + (rEnds[ri] - rStarts[ri]);
        bufStr(out, "{\"line\":");
        bufI32(out, rlPtr[0]);
        bufStr(out, ",\"col\":");
        bufI32(out, colS);
        bufStr(out, ",\"endCol\":");
        bufI32(out, colE);
        bufByte(out, 125);
      }
      bufByte(out, 93);
    }
  }

  if (didCheck && progPtr != 0) {
    let oCur: usize = changetype<AstNode>(progPtr).firstChild;
    while (oCur != 0) {
      let oFn: AstNode = changetype<AstNode>(oCur);
      if (oFn.kind == NK_FN && (oFn.op & 2) == 0) {
        let sumPtr: usize = ownershipFnSummary(oFn.resolvedIdx);
        if (sumPtr != 0) {
          let pIdx: i32 = 0;
          let opCur: usize = oFn.firstChild;
          while (opCur != 0) {
            let opNode: AstNode = changetype<AstNode>(opCur);
            if (opNode.kind == NK_PARAM) {
              if (opNode.nameLen > 0 && (opNode.resolvedType >= TY_STRUCT_BASE || opNode.resolvedType >= TY_PTR_TAG)) {
                let role: i32 = memSummaryParamRole(sumPtr, pIdx);
                if (role != 0) {
                  if (bufLen(hintsBuf) > 0 || ls.firstHint == 0) bufByte(hintsBuf, 44);
                  ls.firstHint = 0;
                  bufStr(hintsBuf, "{\"line\":");
                  bufI32(hintsBuf, opNode.line);
                  bufStr(hintsBuf, ",\"col\":");
                  bufI32(hintsBuf, opNode.col + opNode.nameLen);
                  bufStr(hintsBuf, ",\"label\":\" /* ");
                  if ((role & ROLE_CONSUMED) != 0) bufStr(hintsBuf, "consumes");
                  else if ((role & ROLE_ESCAPES) != 0) bufStr(hintsBuf, "escapes");
                  else if ((role & ROLE_MUT_BORROW) != 0) bufStr(hintsBuf, "mut");
                  else if ((role & ROLE_READ) != 0) bufStr(hintsBuf, "borrows");
                  else bufStr(hintsBuf, "borrows");
                  bufStr(hintsBuf, " */\"}");
                }
              }
              pIdx += 1;
            }
            opCur = opNode.next;
          }
        }
      }
      oCur = oFn.next;
    }
  }

  bufStr(out, "},\"inlayHints\":[");
  if (bufLen(hintsBuf) > 0) {
    bufBytes(out, changetype<Buf>(hintsBuf).data as ptr<u8>, bufLen(hintsBuf));
  }

  bufStr(out, "],\"semanticTokens\":[");
  if (root >= 0 && arena != 0) {
    let sw: SemWalkState = changetype<SemWalkState>(alloc(sizeof(SemWalkState)));
    sw.arena = arena;
    sw.progPtr = progPtr;
    sw.srcPtr = srcBuf;
    sw.out = out;
    sw.prevLine0 = 0;
    sw.prevCol0 = 0;
    sw.count = 0;
    sw.lcBuf = alloc(8);
    if (withQuery != 0 && db != 0 && gElidedCount >= 2) {
      let capT: i32 = 2048;
      sw.collectCap = capT;
      sw.tokStarts = alloc(capT * 4) as ptr<i32>;
      sw.tokLine0s = alloc(capT * 4) as ptr<i32>;
      sw.tokCol0s = alloc(capT * 4) as ptr<i32>;
      sw.tokLens = alloc(capT * 4) as ptr<i32>;
      sw.tokTypes = alloc(capT * 4) as ptr<i32>;
      walkSemanticTokens(sw, root, 0);

      let fL0: ptr<i32> = alloc(capT * 4) as ptr<i32>;
      let fC0: ptr<i32> = alloc(capT * 4) as ptr<i32>;
      let fLn: ptr<i32> = alloc(capT * 4) as ptr<i32>;
      let fTy: ptr<i32> = alloc(capT * 4) as ptr<i32>;
      let finN: i32 = 0;
      for (let ti: i32 = 0; ti < sw.count && finN < capT; ti++) {
        fL0[finN] = sw.tokLine0s[ti];
        fC0[finN] = sw.tokCol0s[ti];
        fLn[finN] = sw.tokLens[ti];
        fTy[finN] = sw.tokTypes[ti];
        finN += 1;
      }
      let eKeys: ptr<i32> = gElidedKeys as ptr<i32>;
      let eOpens: ptr<i32> = gElidedOpens as ptr<i32>;
      let eCloses: ptr<i32> = gElidedCloses as ptr<i32>;
      let eHit: ptr<u8> = gElidedHit as ptr<u8>;
      let eStartL0: ptr<i32> = gElidedStartL0 as ptr<i32>;
      let tmpTokBuf: ptr<i32> = alloc((512 * 4 + 2) * 4) as ptr<i32>;
      for (let fi: i32 = 0; fi < gElidedCount; fi++) {
        let fKey: i32 = eKeys[fi];
        let oB: i32 = eOpens[fi];
        let cB: i32 = eCloses[fi];
        let baseL0: i32 = eStartL0[fi];
        if (eHit[fi] == 0) {
          let subN: i32 = 0;
          for (let ti: i32 = 0; ti < sw.count && subN < 512; ti++) {
            let so: i32 = sw.tokStarts[ti];
            if (so > oB && so < cB) {
              let bOff: i32 = 2 + subN * 4;
              tmpTokBuf[bOff] = sw.tokLine0s[ti] - baseL0;
              tmpTokBuf[bOff + 1] = sw.tokCol0s[ti];
              tmpTokBuf[bOff + 2] = sw.tokLens[ti];
              tmpTokBuf[bOff + 3] = sw.tokTypes[ti];
              subN += 1;
            }
          }
          tmpTokBuf[0] = baseL0;
          tmpTokBuf[1] = subN;
          let sm: i32 = queryBeginCompute(db, Q_FN_SEMTOKS, fKey);
          queryEndCompute(db, sm, tmpTokBuf as usize, (2 + subN * 4) * 4);
        } else {
          let hitTok: i32 = queryCheckMemo(db, Q_FN_SEMTOKS, fKey);
          if (hitTok >= 0) {
            let mp: ptr<i32> = queryMemoValPtr(db, hitTok) as ptr<i32>;
            let ml: i32 = queryMemoValLen(db, hitTok);
            if (ml >= 8) {
              let cntTok: i32 = mp[1];
              for (let k: i32 = 0; k < cntTok && finN < capT && (8 + k * 16 + 16) <= ml; k++) {
                let bOff: i32 = 2 + k * 4;
                fL0[finN] = baseL0 + mp[bOff];
                fC0[finN] = mp[bOff + 1];
                fLn[finN] = mp[bOff + 2];
                fTy[finN] = mp[bOff + 3];
                finN += 1;
              }
            }
          }
        }
      }
      // Insertion sort tokens by (line0, col0)
      for (let i: i32 = 1; i < finN; i++) {
        let kl: i32 = fL0[i];
        let kc: i32 = fC0[i];
        let kn: i32 = fLn[i];
        let kt: i32 = fTy[i];
        let j: i32 = i - 1;
        while (j >= 0 && (fL0[j] > kl || (fL0[j] == kl && fC0[j] > kc))) {
          fL0[j + 1] = fL0[j];
          fC0[j + 1] = fC0[j];
          fLn[j + 1] = fLn[j];
          fTy[j + 1] = fTy[j];
          j -= 1;
        }
        fL0[j + 1] = kl;
        fC0[j + 1] = kc;
        fLn[j + 1] = kn;
        fTy[j + 1] = kt;
      }
      let pL0: i32 = 0;
      let pC0: i32 = 0;
      let emitted: i32 = 0;
      for (let i: i32 = 0; i < finN; i++) {
        let l0: i32 = fL0[i];
        let c0: i32 = fC0[i];
        if (l0 > pL0 || (l0 == pL0 && c0 >= pC0)) {
          let dl: i32 = l0 - pL0;
          let dc: i32 = dl == 0 ? (c0 - pC0) : c0;
          if (emitted > 0) bufByte(out, 44);
          bufI32(out, dl); bufByte(out, 44);
          bufI32(out, dc); bufByte(out, 44);
          bufI32(out, fLn[i]); bufByte(out, 44);
          bufI32(out, fTy[i]); bufByte(out, 44);
          bufI32(out, 0);
          pL0 = l0;
          pC0 = c0;
          emitted += 1;
        }
      }
    } else {
      sw.collectCap = 0;
      walkSemanticTokens(sw, root, 0);
    }
  }

  bufStr(out, "],\"completions\":[\"function\",\"export\",\"let\",\"const\",\"if\",\"else\",\"while\",\"for\",\"return\",\"struct\",\"entity\",\"meta\",\"import\",\"from\",\"as\",\"ptr\",\"i32\",\"i64\",\"f32\",\"f64\",\"u8\",\"bool\",\"void\",\"usize\"");
  let cCur: usize = changetype<AstNode>(progPtr).firstChild;
  let cStemLenSlot: ptr<i32> = alloc(4) as ptr<i32>;
  while (cCur != 0) {
    let imp: AstNode = changetype<AstNode>(cCur);
    if (imp.kind == NK_IMPORT && imp.nameLen > 0) {
      let hasProp: bool = false;
      let pCur: usize = imp.firstChild;
      while (pCur != 0) {
        let an: AstNode = changetype<AstNode>(pCur);
        if (an.kind == NK_PROP && an.extLen > 0) {
          hasProp = true;
          let localPtr: usize = (an.nameLen > 0 && an.namePtr != 0) ? an.namePtr : an.extPtr;
          let localLen: i32 = (an.nameLen > 0 && an.namePtr != 0) ? an.nameLen : an.extLen;
          if (localPtr != 0 && localLen > 0) {
            bufByte(out, 44);
            bufJsonBytes(out, localPtr, localLen);
          }
        }
        pCur = an.next;
      }
      if (!hasProp && langDetectExt(imp.namePtr, imp.nameLen) != LANG_UNKNOWN) {
        store<i32>(cStemLenSlot as usize, 0);
        let stemPtr: usize = langStemName(imp.namePtr, imp.nameLen, cStemLenSlot as usize);
        let stemLen: i32 = load<i32>(cStemLenSlot as usize);
        if (stemPtr != 0 && stemLen > 0) {
          bufByte(out, 44);
          bufJsonBytes(out, stemPtr, stemLen);
        }
      }
    }
    cCur = imp.next;
  }
  bufByte(out, 93);
  if (didCheck && progPtr != 0) {
    let diagCnt: i32 = ownershipDiagCount();
    if (diagCnt > 0) {
      bufStr(out, ",\"diagnostics\":[");
      for (let oi: i32 = 0; oi < diagCnt; oi++) {
        if (oi > 0) bufByte(out, 44);
        let dCode: i32 = ownershipDiagCode(oi);
        let dLine: i32 = ownershipDiagLine(oi);
        if (dLine < 1) dLine = 1;
        let dKill: i32 = ownershipDiagKillLine(oi);
        let dProv: i32 = ownershipDiagProv(oi);
        let dOff: i32 = lineStartOffset(srcBuf, srcLen, dLine);
        let dEndOff: i32 = lineEndOffset(srcBuf, srcLen, dLine);
        while (dOff < dEndOff && ((load<u8>(srcBuf + (dOff as usize)) as i32) == 32 || (load<u8>(srcBuf + (dOff as usize)) as i32) == 9)) {
          dOff += 1;
        }
        let dColS: i32 = (dOff - lineStartOffset(srcBuf, srcLen, dLine)) + 1;
        let dColE: i32 = (dEndOff - lineStartOffset(srcBuf, srcLen, dLine)) + 1;
        if (dColE <= dColS) dColE = dColS + 1;
        bufStr(out, "{\"line\":");
        bufI32(out, dLine);
        bufStr(out, ",\"col\":");
        bufI32(out, dColS);
        bufStr(out, ",\"endCol\":");
        bufI32(out, dColE);
        bufStr(out, ",\"severity\":2,\"source\":\"memory-safety\",\"message\":\"memory-safety: ");
        if (dCode == MEM_ERR_USE_AFTER_FREE) bufStr(out, "use-after-free");
        else if (dCode == MEM_ERR_DOUBLE_FREE) bufStr(out, "double-free");
        else if (dCode == MEM_ERR_USE_AFTER_MOVE) bufStr(out, "use-after-move");
        else if (dCode == MEM_ERR_MUT_ALIAS) bufStr(out, "mutable-alias-conflict");
        else if (dCode == MEM_ERR_DANGLING_ESCAPE) bufStr(out, "dangling-stack-escape");
        else if (dCode == MEM_ERR_OOB) bufStr(out, "out-of-bounds");
        else if (dCode == MEM_ERR_NULL_DEREF) bufStr(out, "null-dereference");
        else if (dCode == MEM_ERR_DATA_RACE) bufStr(out, "data-race");
        else if (dCode == MEM_ERR_UNSAFE_RAW_PTR) bufStr(out, "Unsafe raw pointer operation requires @unsafe fn");
        else if (dCode == MEM_ERR_UNSAFE_FFI) bufStr(out, "Call to unannotated external FFI function requires @unsafe fn");
        else if (dCode == MEM_ERR_UNSAFE_GLOBAL_MUT) bufStr(out, "Mutating global variable requires @unsafe fn");
        else if (dCode == MEM_ERR_UNSAFE_INDIRECT) bufStr(out, "Indirect function call requires @unsafe fn");
        else if (dCode == MEM_ERR_CONSERVATIVE_TOP) bufStr(out, "Sound analysis capacity exceeded; mark function @unsafe or simplify");
        else bufStr(out, "ownership-violation");
        if (dKill > 0) {
          bufStr(out, " (origin line ");
          bufI32(out, dKill);
          bufStr(out, ", prov=");
          bufI32(out, dProv);
          bufByte(out, 41);
        } else {
          bufStr(out, " (prov=");
          bufI32(out, dProv);
          bufByte(out, 41);
        }
        bufStr(out, "\"}");
      }
      bufByte(out, 93);
    }
  }
  bufStr(out, ",\"annotations\":[");
  let firstAnn: i32 = 1;
  let aCur: usize = changetype<AstNode>(progPtr).firstChild;
  while (aCur != 0) {
    let ad: AstNode = changetype<AstNode>(aCur);
    if (ad.kind == NK_ANNOTATION && ad.nameLen > 0) {
      if (firstAnn == 0) bufByte(out, 44);
      firstAnn = 0;
      bufStr(out, "{\"name\":");
      bufJsonStr(out, ad.namePtr as ptr<u8>, ad.nameLen);
      bufStr(out, ",\"line\":");
      bufI32(out, ad.line);
      bufStr(out, ",\"col\":");
      bufI32(out, ad.col);
      bufStr(out, ",\"endLine\":");
      bufI32(out, ad.endLine > 0 ? ad.endLine : ad.line);
      bufStr(out, ",\"endCol\":");
      bufI32(out, ad.endCol > 0 ? ad.endCol : ad.col + ad.nameLen);
      bufByte(out, 125);
    }
    aCur = ad.next;
  }
  bufByte(out, 93);
  if (withQuery != 0 && db != 0 && jsonMemo >= 0) {
    bufStr(out, ",\"query\":{\"fileId\":");
    bufI32(out, fileId);
    bufStr(out, ",\"revision\":");
    bufI32(out, revNow);
    bufStr(out, ",\"sigChangedAt\":");
    bufI32(out, queryMemoChangedAt(db, sigMemo));
    bufStr(out, ",\"sigBackdates\":");
    bufI32(out, queryMemoBackdates(db, sigMemo));
    bufStr(out, ",\"sigRecomputes\":");
    bufI32(out, queryMemoRecomputes(db, sigMemo));
    bufStr(out, ",\"recomputes\":");
    bufI32(out, queryMemoRecomputes(db, jsonMemo) + 1);
    bufStr(out, ",\"fnCount\":");
    bufI32(out, fnCount);
    bufStr(out, ",\"fnBackdates\":");
    bufI32(out, fnBackdates);
    bufStr(out, ",\"fnChanged\":");
    bufI32(out, fnCount - fnBackdates);
    bufStr(out, ",\"fnLocalHits\":");
    bufI32(out, fnLocalHits);
    bufStr(out, ",\"fnLocalMisses\":");
    bufI32(out, fnLocalMisses);
    bufStr(out, ",\"fnCheckHits\":");
    bufI32(out, fnCheckHits);
    bufStr(out, ",\"fnCheckMisses\":");
    bufI32(out, fnCheckMisses);
    bufStr(out, ",\"parseItemHits\":");
    bufI32(out, gLastParseHits);
    bufStr(out, ",\"parseItemMisses\":");
    bufI32(out, gLastParseMisses);
    bufStr(out, ",\"errCount\":");
    bufI32(out, hadSyntaxErr ? 1 : 0);
    bufStr(out, ",\"slabUsed\":");
    bufI32(out, queryDbSlabUsed(db));
    bufByte(out, 125);
  }
  bufStr(out, "}\n");

  if (withQuery != 0 && db != 0 && jsonMemo >= 0) {
    queryEndCompute(db, jsonMemo, changetype<Buf>(out).data as usize, bufLen(out));
    buildAndStoreFileBin(db, fileId, progPtr);
    if (!hadSyntaxErr && glrLowerErrorCount() == 0) {
      saveLastGoodJson(fileId, changetype<Buf>(out).data as usize, bufLen(out));
    }
  }
  if (suppressPrint == 0) {
    host_print(changetype<Buf>(out).data as usize, bufLen(out));
  }
  return out;
}

function binAddStr(strBuf: usize, p: usize, len: i32, outOff: ptr<i32>): i32 {
  if (p == 0 || len <= 0) { outOff[0] = 0; return 0; }
  outOff[0] = bufLen(strBuf);
  bufBytes(strBuf, p as ptr<u8>, len);
  return len;
}

function buildAndStoreFileBin(db: usize, fileId: i32, progPtr: usize): void {
  let symRecs: usize = bufNew(1024);
  let strBuf: usize = bufNew(2048);
  let symCnt: i32 = 0;
  let offSlot: ptr<i32> = alloc(4) as ptr<i32>;
  let cur: usize = changetype<AstNode>(progPtr).firstChild;
  while (cur != 0) {
    let d: AstNode = changetype<AstNode>(cur);
    let k: i32 = d.kind;
    if ((k == NK_FN || k == NK_ENTITY || k == NK_METACLASS || k == NK_STRUCT || k == NK_LET || k == NK_GLOBAL_LET) && d.nameLen > 0) {
      let kindNum: i32 = 13;
      if (k == NK_FN) kindNum = 12;
      else if (k == NK_ENTITY || k == NK_METACLASS || k == NK_STRUCT) kindNum = 23;

      let nLen: i32 = binAddStr(strBuf, d.namePtr, d.nameLen, offSlot);
      let nOff: i32 = offSlot[0];
      let detBuf: usize = bufNew(64);
      appendDeclDetail(detBuf, progPtr, cur);
      let dLen: i32 = binAddStr(strBuf, changetype<Buf>(detBuf).data as usize, bufLen(detBuf), offSlot);
      let dOff: i32 = offSlot[0];
      let sigBuf: usize = bufNew(256);
      appendSignatureStr(sigBuf, progPtr, cur);
      let sLen: i32 = binAddStr(strBuf, changetype<Buf>(sigBuf).data as usize, bufLen(sigBuf), offSlot);
      let sOff: i32 = offSlot[0];

      // Append 9 x i32 = 36 bytes into symRecs
      let rec: ptr<i32> = alloc(36) as ptr<i32>;
      rec[0] = nOff; rec[1] = nLen;
      rec[2] = kindNum; rec[3] = d.line; rec[4] = d.col;
      rec[5] = dOff; rec[6] = dLen;
      rec[7] = sOff; rec[8] = sLen;
      bufBytes(symRecs, rec as ptr<u8>, 36);
      symCnt += 1;
    }
    cur = d.next;
  }
  let hdrSize: i32 = 16;
  let recBytes: i32 = bufLen(symRecs);
  let strOff: i32 = hdrSize + recBytes;
  let totalBytes: i32 = strOff + bufLen(strBuf);
  let blob: usize = alloc(totalBytes);
  let hdr: ptr<i32> = blob as ptr<i32>;
  hdr[0] = 0x4C535042; // "LSPB"
  hdr[1] = symCnt;
  hdr[2] = hdrSize;
  hdr[3] = strOff;
  for (let i: i32 = 0; i < recBytes; i++) {
    store<u8>(blob + ((hdrSize + i) as usize), load<u8>((changetype<Buf>(symRecs).data as usize) + (i as usize)));
  }
  let strLen: i32 = bufLen(strBuf);
  for (let i: i32 = 0; i < strLen; i++) {
    store<u8>(blob + ((strOff + i) as usize), load<u8>((changetype<Buf>(strBuf).data as usize) + (i as usize)));
  }
  let bm: i32 = queryBeginCompute(db, Q_FILE_BIN, fileId);
  queryGetInputPtr(db, fileId);
  queryEndCompute(db, bm, blob, totalBytes);
}

export function lspCoreAnalyze(arena: usize, root: i32, srcBuf: usize, srcLen: i32): i32 {
  lspCoreBuildJsonEx(arena, root, srcBuf, srcLen, 0, 0, 0);
  return 0;
}

export function lspCoreCommitFile(fileId: i32, arena: usize, root: i32, srcBuf: usize, srcLen: i32): i32 {
  lspCoreBuildJsonEx(arena, root, srcBuf, srcLen, 1, fileId, 0);
  return 0;
}

export function lspCoreHasSyntaxErr(fileId: i32): i32 {
  if (gFileHadErr == 0 || fileId <= 0 || fileId >= 64) return 0;
  return (load<u8>(gFileHadErr + (fileId as usize)) as i32) != 0 ? 1 : 0;
}

export function lspCoreGetFileJson(fileId: i32, outPtr: ptr<usize>, outLen: ptr<i32>): bool {
  if (gQueryDb != 0 && fileId > 0) {
    let jIdx: i32 = queryCheckMemo(gQueryDb, Q_FILE_JSON, fileId);
    if (jIdx >= 0) {
      outPtr[0] = queryMemoValPtr(gQueryDb, jIdx);
      outLen[0] = queryMemoValLen(gQueryDb, jIdx);
      return outLen[0] > 0;
    }
  }
  return false;
}

export function lspCoreGetLastGoodJson(fileId: i32, outPtr: ptr<usize>, outLen: ptr<i32>): bool {
  if (gQueryDb != 0 && fileId > 0) {
    let gIdx: i32 = queryCheckMemo(gQueryDb, Q_FILE_GOOD_JSON, fileId);
    if (gIdx >= 0) {
      outPtr[0] = queryMemoValPtr(gQueryDb, gIdx);
      outLen[0] = queryMemoValLen(gQueryDb, gIdx);
      return outLen[0] > 0;
    }
  }
  return false;
}

export function lspCoreGetFileBin(fileId: i32, outPtr: ptr<usize>, outLen: ptr<i32>): bool {
  if (gQueryDb != 0 && fileId > 0) {
    let bIdx: i32 = queryCheckMemo(gQueryDb, Q_FILE_BIN, fileId);
    if (bIdx >= 0) {
      outPtr[0] = queryMemoValPtr(gQueryDb, bIdx);
      outLen[0] = queryMemoValLen(gQueryDb, bIdx);
      return outLen[0] >= 16;
    }
  }
  return false;
}

export function lspCoreGetFileDiags(fileId: i32, outPtr: ptr<usize>, outLen: ptr<i32>): bool {
  if (gQueryDb != 0 && fileId > 0) {
    let dIdx: i32 = queryCheckMemo(gQueryDb, Q_FILE_DIAGS, fileId);
    if (dIdx >= 0) {
      outPtr[0] = queryMemoValPtr(gQueryDb, dIdx);
      outLen[0] = queryMemoValLen(gQueryDb, dIdx);
      return outLen[0] > 0;
    }
  }
  return false;
}

export function lspCoreLineStartOffset(srcBuf: usize, srcLen: i32, targetLine: i32): i32 {
  return lineStartOffset(srcBuf, srcLen, targetLine);
}

export function lspCoreLineCol(srcPtr: usize, off: i32, outLine: ptr<i32>, outCol: ptr<i32>): void {
  lspLineCol(srcPtr, off, outLine, outCol);
}

export function lspCoreBufJsonBytes(b: usize, ptr: usize, len: i32): void {
  bufJsonBytes(b, ptr, len);
}

export function lspCoreAnalyzeToBuf(
  arena: usize,
  root: i32,
  srcBuf: usize,
  srcLen: i32,
  outPtrSlot: usize,
  outLenSlot: usize
): i32 {
  let b: usize = lspCoreBuildJsonEx(arena, root, srcBuf, srcLen, 0, 0, 1);
  store<usize>(outPtrSlot, changetype<Buf>(b).data as usize);
  store<i32>(outLenSlot, bufLen(b));
  return 0;
}
