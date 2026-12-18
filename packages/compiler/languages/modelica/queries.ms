// SPDX-License-Identifier: AGPL-3.0-or-later
// Salsa Query Layer for Modelica (Q_CLASS_INTERFACE vs Q_CLASS_BODY + Lints).
// Operates directly on the single spliced GLR CstArena via types, cst-helpers, and glr-tables.

import { scratchAlloc, scratchMark, scratchReset } from "../../stage0/arena";
import { stdAlloc, stdSliceEq } from "../../std/alloc/arena";
import {
  QUERY_DUR_LOW,
  queryBeginCompute,
  queryCheckMemo,
  queryEndCompute,
  queryHashLo,
  queryLoadSnapshot,
  queryMemoValLen,
  queryMemoValPtr,
  queryNew,
  querySaveSnapshot,
  querySetInput,
} from "../../std/query/query";
import { stringInternerIntern, stringInternerLen, stringInternerPtr } from "../../std/text/interner";
import { hashMapU64Get, hashMapU64New, hashMapU64Set } from "../../std/collections/hashmap-u64";
import {
  diagBufCode,
  diagBufCount,
  diagBufEmit,
  diagBufEnd,
  diagBufStart,
} from "../../std/text/buf";
import { LEX_FLOAT, LEX_IDENT, LEX_INT, LEX_STR } from "../../dsl/automata";
import { CST_ERROR, CstArena, CstNode } from "../../dsl/linear-cst";
import {
  CallInfo,
  CLASS_NONE,
  ClassFlags,
  ClassId,
  ClassSections,
  CompFlags,
  CST_NONE,
  cstFirstChild,
  CstId,
  cstNextSibling,
  cstNode,
  cstTextLen,
  cstTextPtr,
  GLR_OP_EQEQ,
  GLR_OP_GE,
  GLR_OP_LE,
  GLR_OP_NEQ,
  ModFlags,
  NAME_NONE,
  NameId,
  RuleKind,
  strSlice,
  StrSlice,
  TokKind,
  UnpackedArg,
} from "./types";
import {
  MO_CLS_BLOCK,
  MO_CLS_CONNECTOR,
  MO_CLS_FUNCTION,
  MO_CLS_MODEL,
  MO_CLS_PACKAGE,
  MO_CLS_RECORD,
  MO_CLS_REDECLARE_FLAG,
  MO_CLS_REPLACEABLE_FLAG,
  MO_CLS_TYPE,
  MO_MOD_EACH,
  MO_MOD_REDECLARE,
  MO_PFX_CONST,
  MO_PFX_FINAL,
  MO_PFX_FLOW,
  MO_PFX_INPUT,
  MO_PFX_OUTPUT,
  MO_PFX_PARAM,
  MO_PFX_PROTECTED,
  MO_PFX_REDECLARE,
  MO_PFX_REPLACEABLE,
  MO_PFX_STREAM,
  moCallExtract,
  moClassComposition,
  moClassEndIdentNode,
  moClassNameNode,
  moClassSpec,
  moCollectCallArgs,
  moCollectClassSections,
  moCompClauseFlags,
  moCompClauseType,
  moDeclCondExpr,
  moDeclDims,
  moDeclMod,
  moDeclNameNode,
  moElemPrefixFlags,
  moFindChildRule,
  moFindChildTok,
  moFirstLeafKind,
  moHasChildTok,
  moIsRealLeaf,
  moIsRule,
  moIsTok,
  moModBindingExpr,
  moModClassMod,
  moUnpackArgument,
  moUnwrapExpr,
  TOK_COLON,
  TOK_DOT,
  TOK_LBRACE,
  TOK_LBRACK,
  TOK_LPAREN,
} from "./cst-helpers";
import {
  CST_R_ADD_OP,
  CST_R_ALGORITHM_SECTION,
  CST_R_ANNOTATION_CLAUSE,
  CST_R_ARG_OR_INH,
  CST_R_ARG_OR_INH_LIST,
  CST_R_ARGUMENT,
  CST_R_ARGUMENT_LIST,
  CST_R_ARITHMETIC_EXPR,
  CST_R_ARRAY_ARGUMENTS,
  CST_R_ARRAY_SUBSCRIPTS,
  CST_R_CLASS_DEFINITION,
  CST_R_CLASS_IDENT,
  CST_R_CLASS_MODIFICATION,
  CST_R_CLASS_OR_INH_MODIFICATION,
  CST_R_COMP_REF_SEG,
  CST_R_COMP_SECTION,
  CST_R_COMPONENT_CLAUSE,
  CST_R_COMPONENT_CLAUSE1,
  CST_R_COMPONENT_DECLARATION,
  CST_R_COMPONENT_LIST,
  CST_R_COMPONENT_REFERENCE,
  CST_R_CONNECT_EQUATION,
  CST_R_CONSTRAINING_CLAUSE,
  CST_R_DER_CLASS_SPECIFIER,
  CST_R_ELEMENT,
  CST_R_ELEMENT_LIST,
  CST_R_ELSEIF_EQ_BRANCH,
  CST_R_ELSEIF_EXPR,
  CST_R_ELSEIF_STMT_BRANCH,
  CST_R_ELSEWHEN_EQ_BRANCH,
  CST_R_ELSEWHEN_STMT_BRANCH,
  CST_R_ENUM_LIST,
  CST_R_ENUMERATION_LITERAL,
  CST_R_EQUATION_SECTION,
  CST_R_EXPRESSION,
  CST_R_EXPRESSION_LIST,
  CST_R_EXTENDS_CLAUSE,
  CST_R_EXTERNAL_TAIL,
  CST_R_FACTOR,
  CST_R_FOR_EQUATION,
  CST_R_FOR_INDEX,
  CST_R_FOR_INDICES,
  CST_R_FOR_STATEMENT,
  CST_R_FUNCTION_ARGUMENT,
  CST_R_FUNCTION_ARGUMENTS,
  CST_R_FUNCTION_CALL,
  CST_R_FUNCTION_CALL_ARGS,
  CST_R_FUNCTION_PARTIAL_APPLICATION,
  CST_R_IF_EQUATION,
  CST_R_IF_EXPRESSION,
  CST_R_IF_STATEMENT,
  CST_R_INHERITANCE_MODIFICATION,
  CST_R_LOGICAL_EXPR,
  CST_R_LOGICAL_FACTOR,
  CST_R_LOGICAL_TERM,
  CST_R_LONG_CLASS_SPECIFIER,
  CST_R_MATRIX_ROWS,
  CST_R_MODIFICATION,
  CST_R_MUL_OP,
  CST_R_NAMED_ARGUMENT,
  CST_R_NAMED_ARGUMENTS,
  CST_R_OPT_EXPR,
  CST_R_OUTPUT_EXPRESSION_LIST,
  CST_R_POSTFIX_EXPR,
  CST_R_POW_OP,
  CST_R_PRIMARY,
  CST_R_REL_OP,
  CST_R_RELATION,
  CST_R_SHORT_CLASS_SPECIFIER,
  CST_R_SIMPLE_EXPRESSION,
  CST_R_SOME_EQUATION,
  CST_R_STATEMENT,
  CST_R_SUBSCRIPT,
  CST_R_TERM,
  CST_R_TRAILING_DOT_FLOAT,
  CST_R_TYPE_SPECIFIER,
  CST_R_WHEN_EQUATION,
  CST_R_WHEN_STATEMENT,
  CST_R_WHILE_STATEMENT,
  cstField_name,
  cstField_type,
  cstField_value,
  TOK_KW_AND,
  TOK_KW_BREAK,
  TOK_KW_DER,
  TOK_KW_ELSE,
  TOK_KW_END,
  TOK_KW_ENUMERATION,
  TOK_KW_FALSE,
  TOK_KW_FOR,
  TOK_KW_INITIAL,
  TOK_KW_NOT,
  TOK_KW_OR,
  TOK_KW_PROTECTED,
  TOK_KW_PURE,
  TOK_KW_RETURN,
  TOK_KW_TIME,
  TOK_KW_TRUE,
} from "./glr-tables";
import {
  moClassEntry,
  moClassIsEncapsulated,
  moIsConnectorClass,
  moIsEnumClass,
  moIsExpandableConnector,
  moIsFunctionClass,
  moIsRecordClass,
  moLookupClass,
  moResolveClassAlias,
  moResolveImportAliasSlice,
  MoClassEntry,
  MoClassTable,
} from "./indexer";

export const MO_Q_INTERFACE: i32 = 3001;
export const MO_Q_BODY: i32 = 3002;

const CLS_SKIP: ClassId = -2;
const CLS_BUILTIN: ClassId = -3;

export struct MoQueryDb {
  tbl: MoClassTable;
  queryDbPtr: usize;
}

let gLintVisited: usize = 0;
let gLintDepth: i32 = 0;

export function moQueryDbNew(tbl: MoClassTable): MoQueryDb {
  let m: MoQueryDb = stdAlloc(sizeof(MoQueryDb)) as MoQueryDb;
  m.tbl = tbl;
  m.queryDbPtr = queryNew(65536);
  return m;
}

@inline
function isOptExprNode(arena: CstArena, id: CstId): bool {
  if (id < 0) return false;
  let n: CstNode = cstNode(arena, id);
  return (n.firstChild >= 0 || n.end == n.start) && n.kind == CST_R_OPT_EXPR;
}

function copySlice(dst: usize, src: usize, len: i32): void {
  for (let i: i32 = 0; i < len; i += 1) {
    store<u8>(dst + (i as usize), load<u8>(src + (i as usize)));
  }
}

function hashElementListComponents(arena: CstArena, elListId: CstId, h: i32): i32 {
  if (elListId < 0) return h;
  let ch: CstId = cstFirstChild(arena, elListId);
  while (ch >= 0) {
    if (moIsRule(arena, ch, CST_R_ELEMENT)) {
      let cc: CstId = moFindChildRule(arena, ch, CST_R_COMPONENT_CLAUSE);
      if (cc >= 0) {
        let cn: CstNode = cstNode(arena, cc);
        let sh: i32 = queryHashLo(arena.srcPtr + (cn.start as usize), cn.end - cn.start);
        h = (h * 16777619) ^ sh;
      }
    }
    ch = cstNextSibling(arena, ch);
  }
  return h;
}

// Computes & caches interface digest (public components & parameters) vs body digest (equations & protected).
export function moClassInterfaceHash(mq: MoQueryDb, classId: ClassId): i32 {
  let tbl: MoClassTable = mq.tbl;
  let arena: CstArena = tbl.arena;
  let ce: MoClassEntry = moClassEntry(tbl, classId);
  if ((ce as usize) == 0 || ce.cstNodeId < 0) return 0;
  let clsN: CstNode = cstNode(arena, ce.cstNodeId);

  let inpKey: i32 = 50000 + classId;
  querySetInput(mq.queryDbPtr, inpKey, arena.srcPtr + (clsN.start as usize), clsN.end - clsN.start, QUERY_DUR_LOW);

  let hit: i32 = queryCheckMemo(mq.queryDbPtr, MO_Q_INTERFACE, classId);
  if (hit >= 0) {
    let vp: usize = queryMemoValPtr(mq.queryDbPtr, hit);
    if (vp != 0 && queryMemoValLen(mq.queryDbPtr, hit) >= 4) return load<i32>(vp);
  }

  let mark: usize = scratchMark();
  defer scratchReset(mark);
  let m: i32 = queryBeginCompute(mq.queryDbPtr, MO_Q_INTERFACE, classId);
  let h: i32 = 216613626;
  let comp: CstId = moClassComposition(arena, ce.cstNodeId);
  if (comp >= 0) {
    let sec: ClassSections = moCollectClassSections(arena, ce.cstNodeId, 64);
    for (let i: i32 = 0; i < sec.elCount; i += 1) {
      if (sec.elProt[i] == 0) {
        h = hashElementListComponents(arena, sec.elLists[i], h);
      }
    }
  } else {
    let spec: CstId = moClassSpec(arena, ce.cstNodeId);
    if (spec >= 0) {
      let sn: CstNode = cstNode(arena, spec);
      h = (h * 16777619) ^ queryHashLo(arena.srcPtr + (sn.start as usize), sn.end - sn.start);
    }
  }
  let box: ptr<i32> = scratchAlloc(4) as ptr<i32>;
  box[0] = h;
  queryEndCompute(mq.queryDbPtr, m, box as usize, 4);
  return h;
}

export function moClassBodyHash(mq: MoQueryDb, classId: ClassId): i32 {
  let tbl: MoClassTable = mq.tbl;
  let arena: CstArena = tbl.arena;
  let ce: MoClassEntry = moClassEntry(tbl, classId);
  if ((ce as usize) == 0 || ce.cstNodeId < 0) return 0;

  let hit: i32 = queryCheckMemo(mq.queryDbPtr, MO_Q_BODY, classId);
  if (hit >= 0) {
    let vp: usize = queryMemoValPtr(mq.queryDbPtr, hit);
    if (vp != 0 && queryMemoValLen(mq.queryDbPtr, hit) >= 4) return load<i32>(vp);
  }

  let mark: usize = scratchMark();
  defer scratchReset(mark);
  let m: i32 = queryBeginCompute(mq.queryDbPtr, MO_Q_BODY, classId);
  let h: i32 = 16777619;
  let sec: ClassSections = moCollectClassSections(arena, ce.cstNodeId, 64);
  for (let i: i32 = 0; i < sec.eqCount; i += 1) {
    let en: CstNode = cstNode(arena, sec.eqSecs[i]);
    h = (h * 16777619) ^ queryHashLo(arena.srcPtr + (en.start as usize), en.end - en.start);
  }
  for (let i: i32 = 0; i < sec.algCount; i += 1) {
    let an: CstNode = cstNode(arena, sec.algSecs[i]);
    h = (h * 16777619) ^ queryHashLo(arena.srcPtr + (an.start as usize), an.end - an.start);
  }
  for (let i: i32 = 0; i < sec.elCount; i += 1) {
    if ((sec.elProt[i] & MO_PFX_PROTECTED) != 0) {
      h = hashElementListComponents(arena, sec.elLists[i], h);
    }
  }
  for (let i: i32 = 0; i < sec.extCount; i += 1) {
    let xn: CstNode = cstNode(arena, sec.extClauses[i]);
    h = (h * 16777619) ^ queryHashLo(arena.srcPtr + (xn.start as usize), xn.end - xn.start);
  }
  let box: ptr<i32> = scratchAlloc(4) as ptr<i32>;
  box[0] = h;
  queryEndCompute(mq.queryDbPtr, m, box as usize, 4);
  return h;
}

export function moQuerySaveCache(mq: MoQueryDb, pathPtr: usize, pathLen: i32): i32 {
  return querySaveSnapshot(mq.queryDbPtr, pathPtr, pathLen);
}

export function moQueryLoadCache(mq: MoQueryDb, pathPtr: usize, pathLen: i32): i32 {
  return queryLoadSnapshot(mq.queryDbPtr, pathPtr, pathLen);
}

function checkExtendsInElList(tbl: MoClassTable, startClassId: ClassId, curClassId: ClassId, elListId: CstId, depth: i32): bool {
  if (elListId < 0) return false;
  let arena: CstArena = tbl.arena;
  let ch: CstId = cstFirstChild(arena, elListId);
  while (ch >= 0) {
    if (moIsRule(arena, ch, CST_R_ELEMENT)) {
      let ext: CstId = moFindChildRule(arena, ch, CST_R_EXTENDS_CLAUSE);
      if (ext >= 0) {
        let ts: CstId = cstField_type(arena as usize, ext);
        if (ts < 0) ts = moFindChildRule(arena, ext, CST_R_TYPE_SPECIFIER);
        if (ts >= 0) {
          let bClsId: ClassId = moLookupClass(tbl, curClassId, cstTextPtr(arena, ts), cstTextLen(arena, ts));
          if (bClsId >= 0 && checkExtendsCycle(tbl, startClassId, bClsId, depth + 1)) return true;
        }
      }
    }
    ch = cstNextSibling(arena, ch);
  }
  return false;
}

function checkExtendsCycle(tbl: MoClassTable, startClassId: ClassId, curClassId: ClassId, depth: i32): bool {
  if (depth > 16) return true;
  if (depth > 0 && curClassId == startClassId) return true;
  let arena: CstArena = tbl.arena;
  let ce: MoClassEntry = moClassEntry(tbl, curClassId);
  if ((ce as usize) == 0) return false;
  let spec: CstId = moClassSpec(arena, ce.cstNodeId);
  if (spec < 0) return false;
  if (moIsRule(arena, spec, CST_R_SHORT_CLASS_SPECIFIER) && !moHasChildTok(arena, spec, TOK_KW_ENUMERATION)) {
    let ts: CstId = moFindChildRule(arena, spec, CST_R_TYPE_SPECIFIER);
    if (ts >= 0) {
      let bClsId: ClassId = moLookupClass(tbl, curClassId, cstTextPtr(arena, ts), cstTextLen(arena, ts));
      if (bClsId >= 0 && checkExtendsCycle(tbl, startClassId, bClsId, depth + 1)) return true;
    }
    return false;
  }
  let mark: usize = scratchMark();
  defer scratchReset(mark);
  let sec: ClassSections = moCollectClassSections(arena, ce.cstNodeId, 64);
  for (let i: i32 = 0; i < sec.elCount; i += 1) {
    if (checkExtendsInElList(tbl, startClassId, curClassId, sec.elLists[i], depth)) return true;
  }
  return false;
}

// Semantic Type Codes for Modelica Linter
const TY_UNKNOWN: i32 = 0;
const TY_REAL: i32 = 1;
const TY_INT: i32 = 2;
const TY_BOOL: i32 = 3;
const TY_STRING: i32 = 4;
const TY_ENUM: i32 = 5;
const TY_RECORD: i32 = 6;
const TY_CLASS: i32 = 7;
const TY_CLOCK: i32 = 8;

const TOK_STAR: TokKind = 1042;
const TOK_PLUS: TokKind = 1043;
const TOK_MINUS: TokKind = 1045;
const TOK_SLASH: TokKind = 1047;
const TOK_LT: TokKind = 1060;
const TOK_GT: TokKind = 1062;
const TOK_CARET: TokKind = 1094;

function isBuiltinMoType(p: usize, len: i32): bool {
  return (
    stdSliceEq(p, len, "Real" as usize, 4) ||
    stdSliceEq(p, len, "Integer" as usize, 7) ||
    stdSliceEq(p, len, "Boolean" as usize, 7) ||
    stdSliceEq(p, len, "String" as usize, 6) ||
    stdSliceEq(p, len, "StateSelect" as usize, 11) ||
    stdSliceEq(p, len, "ExternalObject" as usize, 14) ||
    stdSliceEq(p, len, "Clock" as usize, 5)
  );
}

function builtinNameToSemTy(p: usize, len: i32): i32 {
  if (stdSliceEq(p, len, "Real" as usize, 4)) return TY_REAL;
  if (stdSliceEq(p, len, "Integer" as usize, 7)) return TY_INT;
  if (stdSliceEq(p, len, "Boolean" as usize, 7)) return TY_BOOL;
  if (stdSliceEq(p, len, "String" as usize, 6)) return TY_STRING;
  if (stdSliceEq(p, len, "StateSelect" as usize, 11)) return TY_ENUM;
  if (stdSliceEq(p, len, "Clock" as usize, 5)) return TY_CLOCK;
  return TY_UNKNOWN;
}

function isBuiltinAttrForType(semTy: i32, p: usize, len: i32): bool {
  if (
    stdSliceEq(p, len, "start" as usize, 5) ||
    stdSliceEq(p, len, "quantity" as usize, 8)
  ) return true;
  if (semTy == TY_STRING) return false;
  if (stdSliceEq(p, len, "fixed" as usize, 5)) return true;
  if (semTy == TY_BOOL) return false;
  if (
    stdSliceEq(p, len, "min" as usize, 3) ||
    stdSliceEq(p, len, "max" as usize, 3)
  ) return true;
  if (semTy == TY_INT || semTy == TY_ENUM) return false;
  return (
    stdSliceEq(p, len, "unit" as usize, 4) ||
    stdSliceEq(p, len, "displayUnit" as usize, 11) ||
    stdSliceEq(p, len, "nominal" as usize, 7) ||
    stdSliceEq(p, len, "unbounded" as usize, 9) ||
    stdSliceEq(p, len, "stateSelect" as usize, 11)
  );
}

function builtinAttrSemTy(baseTy: i32, p: usize, len: i32): i32 {
  if (stdSliceEq(p, len, "start" as usize, 5) || stdSliceEq(p, len, "min" as usize, 3) ||
      stdSliceEq(p, len, "max" as usize, 3) || stdSliceEq(p, len, "nominal" as usize, 7)) {
    return baseTy;
  }
  if (stdSliceEq(p, len, "fixed" as usize, 5) || stdSliceEq(p, len, "unbounded" as usize, 9)) {
    return TY_BOOL;
  }
  if (stdSliceEq(p, len, "unit" as usize, 4) || stdSliceEq(p, len, "displayUnit" as usize, 11) ||
      stdSliceEq(p, len, "quantity" as usize, 8)) {
    return TY_STRING;
  }
  return TY_UNKNOWN;
}

function msgStrLen(p: usize): i32 {
  let n: i32 = 0;
  while (load<u8>(p + (n as usize)) != (0u8)) n += 1;
  return n;
}

function emitDiagUnique(diagBufPtr: usize, code: i32, startByte: i32, endByte: i32, msgPtr: usize, msgLen: i32): i32 {
  let cnt: i32 = diagBufCount(diagBufPtr);
  for (let i: i32 = 0; i < cnt; i += 1) {
    if (diagBufCode(diagBufPtr, i) == code && diagBufStart(diagBufPtr, i) == startByte && diagBufEnd(diagBufPtr, i) == endByte) {
      return 0;
    }
  }
  diagBufEmit(diagBufPtr, code, startByte, endByte, msgPtr, msgLen);
  return 1;
}

function emitDiagUniqueCstr(diagBufPtr: usize, code: i32, startByte: i32, endByte: i32, msgPtr: ptr<u8>): i32 {
  return emitDiagUnique(diagBufPtr, code, startByte, endByte, msgPtr as usize, msgStrLen(msgPtr as usize));
}

function resolveShortBuiltinSemTy(tbl: MoClassTable, classId: ClassId, outClsBox: ptr<ClassId>, depth: i32): i32 {
  if (depth > 8 || classId < 0) return TY_UNKNOWN;
  let arena: CstArena = tbl.arena;
  let ce: MoClassEntry = moClassEntry(tbl, classId);
  if ((ce as usize) == 0) return TY_UNKNOWN;
  let spec: CstId = moClassSpec(arena, ce.cstNodeId);
  if (spec < 0) return TY_UNKNOWN;

  if (moIsRule(arena, spec, CST_R_SHORT_CLASS_SPECIFIER)) {
    if (moHasChildTok(arena, spec, TOK_KW_ENUMERATION)) {
      if ((outClsBox as usize) != 0) outClsBox[0] = classId;
      return TY_ENUM;
    }
    let ts: CstId = moFindChildRule(arena, spec, CST_R_TYPE_SPECIFIER);
    if (ts < 0) return TY_UNKNOWN;
    let bp: usize = cstTextPtr(arena, ts);
    let bl: i32 = cstTextLen(arena, ts);
    let bTy: i32 = builtinNameToSemTy(bp, bl);
    if (bTy != TY_UNKNOWN) return bTy;
    let bCls: ClassId = moLookupClass(tbl, classId, bp, bl);
    if (bCls < 0) return TY_UNKNOWN;
    return resolveShortBuiltinSemTy(tbl, bCls, outClsBox, depth + 1);
  }

  let mark: usize = scratchMark();
  defer scratchReset(mark);
  let sec: ClassSections = moCollectClassSections(arena, ce.cstNodeId, 64);
  if (sec.eqCount > 0 || sec.algCount > 0) return TY_UNKNOWN;
  let extTs: CstId = CST_NONE;
  for (let i: i32 = 0; i < sec.elCount; i += 1) {
    let ech: CstId = cstFirstChild(arena, sec.elLists[i]);
    while (ech >= 0) {
      if (moIsRule(arena, ech, CST_R_ELEMENT)) {
        if (moFindChildRule(arena, ech, CST_R_COMPONENT_CLAUSE) >= 0) return TY_UNKNOWN;
        let ext: CstId = moFindChildRule(arena, ech, CST_R_EXTENDS_CLAUSE);
        if (ext >= 0) {
          let ts: CstId = cstField_type(arena as usize, ext);
          if (ts < 0) ts = moFindChildRule(arena, ext, CST_R_TYPE_SPECIFIER);
          if (ts >= 0) extTs = ts;
        }
      }
      ech = cstNextSibling(arena, ech);
    }
  }
  if (extTs < 0) return TY_UNKNOWN;
  let bp: usize = cstTextPtr(arena, extTs);
  let bl: i32 = cstTextLen(arena, extTs);
  let bTy: i32 = builtinNameToSemTy(bp, bl);
  if (bTy != TY_UNKNOWN) return bTy;
  let bCls: ClassId = moLookupClass(tbl, classId, bp, bl);
  if (bCls < 0) return TY_UNKNOWN;
  return resolveShortBuiltinSemTy(tbl, bCls, outClsBox, depth + 1);
}

function classToSemTy(tbl: MoClassTable, classId: ClassId, outClsBox: ptr<ClassId>): i32 {
  if (classId < 0) return TY_UNKNOWN;
  let rc: ClassId = moResolveClassAlias(tbl, classId);
  let sb: i32 = resolveShortBuiltinSemTy(tbl, rc, outClsBox, 0);
  if (sb != TY_UNKNOWN) return sb;
  if ((outClsBox as usize) != 0) outClsBox[0] = rc;
  if (moIsRecordClass(tbl, rc)) return TY_RECORD;
  return TY_CLASS;
}

function classIsSubtypeOf(tbl: MoClassTable, subCls: ClassId, baseCls: ClassId, depth: i32): bool {
  if (subCls < 0 || baseCls < 0 || depth > 12) return false;
  let rSub: ClassId = moResolveClassAlias(tbl, subCls);
  let rBase: ClassId = moResolveClassAlias(tbl, baseCls);
  if (rSub == rBase) return true;
  let ce: MoClassEntry = moClassEntry(tbl, rSub);
  if ((ce as usize) == 0) return false;
  let arena: CstArena = tbl.arena;
  let mark: usize = scratchMark();
  defer scratchReset(mark);
  let sec: ClassSections = moCollectClassSections(arena, ce.cstNodeId, 32);
  for (let i: i32 = 0; i < sec.elCount; i += 1) {
    let elemId: CstId = cstFirstChild(arena, sec.elLists[i]);
    while (elemId >= 0) {
      if (moIsRule(arena, elemId, CST_R_ELEMENT)) {
        let ext: CstId = moFindChildRule(arena, elemId, CST_R_EXTENDS_CLAUSE);
        if (ext >= 0) {
          let ts: CstId = cstField_type(arena as usize, ext);
          if (ts < 0) ts = moFindChildRule(arena, ext, CST_R_TYPE_SPECIFIER);
          if (ts >= 0) {
            let bCls: ClassId = moLookupClass(tbl, rSub, cstTextPtr(arena, ts), cstTextLen(arena, ts));
            if (bCls >= 0 && bCls != rSub && classIsSubtypeOf(tbl, bCls, rBase, depth + 1)) return true;
          }
        }
      }
      elemId = cstNextSibling(arena, elemId);
    }
  }
  if (ce.parentClassId >= 0) {
    let spec: CstId = moClassSpec(arena, ce.cstNodeId);
    if (spec >= 0 && moIsRule(arena, spec, CST_R_LONG_CLASS_SPECIFIER) && moHasChildTok(arena, spec, TOK_KW_EXTENDS)) {
      let ceNameId: CstId = moClassNameNode(arena, ce.cstNodeId);
      if (ceNameId >= 0) {
        let baseMem: ClassId = findClassMemberInExtendsOnly(
          tbl, ce.parentClassId, cstTextPtr(arena, ceNameId), cstTextLen(arena, ceNameId), depth + 1
        );
        if (baseMem >= 0 && baseMem != rSub && classIsSubtypeOf(tbl, baseMem, rBase, depth + 1)) return true;
      }
    }
  }
  return false;
}

function typesAreCompatible(tbl: MoClassTable, expectedTy: i32, expectedCls: ClassId, actualTy: i32, actualCls: ClassId, symmetric: bool): bool {
  if (expectedTy == TY_UNKNOWN || actualTy == TY_UNKNOWN) return true;
  if (expectedTy == actualTy) {
    if (expectedTy == TY_ENUM && expectedCls >= 0 && actualCls >= 0) {
      return expectedCls == actualCls;
    }
    if (expectedTy == TY_RECORD && expectedCls >= 0 && actualCls >= 0) {
      if (expectedCls == actualCls) return true;
      if (classIsSubtypeOf(tbl, actualCls, expectedCls, 0)) return true;
      if (symmetric && classIsSubtypeOf(tbl, expectedCls, actualCls, 0)) return true;
      return false;
    }
    return true;
  }
  if (expectedTy == TY_REAL && actualTy == TY_INT) return true;
  if (symmetric && expectedTy == TY_INT && actualTy == TY_REAL) return true;
  if ((expectedTy == TY_ENUM && actualTy == TY_INT) || (expectedTy == TY_INT && actualTy == TY_ENUM)) return true;
  return false;
}

function modHasBreakForName(arena: CstArena, modNodeId: CstId, namePtr: usize, nameLen: i32): bool {
  if (modNodeId < 0) return false;
  let argList: CstId = moFindChildRule(arena, modNodeId, CST_R_ARG_OR_INH_LIST);
  if (argList < 0) argList = moFindChildRule(arena, modNodeId, CST_R_ARGUMENT_LIST);
  if (argList < 0) return false;
  let mark: usize = scratchMark();
  defer scratchReset(mark);
  let ch: CstId = cstFirstChild(arena, argList);
  while (ch >= 0) {
    if (moIsRule(arena, ch, CST_R_ARG_OR_INH) || moIsRule(arena, ch, CST_R_ARGUMENT)) {
      let ua: UnpackedArg = moUnpackArgument(arena, ch);
      if (ua.valid && ua.isBreak && ua.targetName >= 0) {
        if (stdSliceEq(cstTextPtr(arena, ua.targetName), cstTextLen(arena, ua.targetName), namePtr, nameLen)) {
          return true;
        }
      }
    }
    ch = cstNextSibling(arena, ch);
  }
  return false;
}

function findElementInElList(
  tbl: MoClassTable,
  classId: ClassId,
  elListId: CstId,
  isProtected: CompFlags,
  namePtr: usize,
  nameLen: i32,
  outFlagsBox: ptr<CompFlags>,
  outSemTyBox: ptr<i32>
): ClassId {
  if (elListId < 0) return CLASS_NONE;
  let arena: CstArena = tbl.arena;
  let elemId: CstId = cstFirstChild(arena, elListId);
  while (elemId >= 0) {
    if (moIsRule(arena, elemId, CST_R_ELEMENT)) {
      let ccId: CstId = moFindChildRule(arena, elemId, CST_R_COMPONENT_CLAUSE);
      if (ccId >= 0) {
        let cListId: CstId = moFindChildRule(arena, ccId, CST_R_COMPONENT_LIST);
        if (cListId >= 0) {
          let cdId: CstId = cstFirstChild(arena, cListId);
          while (cdId >= 0) {
            if (moIsRule(arena, cdId, CST_R_COMPONENT_DECLARATION)) {
              let nId: CstId = moDeclNameNode(arena, cdId);
              if (nId >= 0) {
                if (stdSliceEq(cstTextPtr(arena, nId), cstTextLen(arena, nId), namePtr, nameLen)) {
                  if ((outFlagsBox as usize) != 0) {
                    outFlagsBox[0] = moCompClauseFlags(arena, ccId, elemId, isProtected);
                  }
                  let tId: CstId = moCompClauseType(arena, ccId);
                  if (tId < 0) {
                    if ((outSemTyBox as usize) != 0) outSemTyBox[0] = TY_UNKNOWN;
                    return CLASS_NONE;
                  }
                  let tPtr: usize = cstTextPtr(arena, tId);
                  let tLen: i32 = cstTextLen(arena, tId);
                  if (isBuiltinMoType(tPtr, tLen)) {
                    if ((outSemTyBox as usize) != 0) outSemTyBox[0] = builtinNameToSemTy(tPtr, tLen);
                    return CLS_BUILTIN;
                  }
                  let rCls: ClassId = moLookupClass(tbl, classId, tPtr, tLen);
                  if ((outSemTyBox as usize) != 0) outSemTyBox[0] = classToSemTy(tbl, rCls, 0 as ptr<ClassId>);
                  return rCls;
                }
              }
            }
            cdId = cstNextSibling(arena, cdId);
          }
        }
      } else {
        let subClsDef: CstId = moFindChildRule(arena, elemId, CST_R_CLASS_DEFINITION);
        if (subClsDef >= 0) {
          let idNId: CstId = moClassNameNode(arena, subClsDef);
          if (idNId >= 0) {
            if (stdSliceEq(cstTextPtr(arena, idNId), cstTextLen(arena, idNId), namePtr, nameLen)) {
              if ((outFlagsBox as usize) != 0) outFlagsBox[0] = moElemPrefixFlags(arena, elemId, isProtected);
              let subCls: ClassId = moLookupClass(tbl, classId, namePtr, nameLen);
              if ((outSemTyBox as usize) != 0) outSemTyBox[0] = classToSemTy(tbl, subCls, 0 as ptr<ClassId>);
              return subCls;
            }
          }
        }
      }
    }
    elemId = cstNextSibling(arena, elemId);
  }
  return CLASS_NONE;
}

function findElementInExtendsList(
  tbl: MoClassTable,
  classId: ClassId,
  elListId: CstId,
  isProtected: CompFlags,
  namePtr: usize,
  nameLen: i32,
  outFlagsBox: ptr<CompFlags>,
  outSemTyBox: ptr<i32>,
  depth: i32
): ClassId {
  if (elListId < 0) return CLASS_NONE;
  let arena: CstArena = tbl.arena;
  let elemId: CstId = cstFirstChild(arena, elListId);
  while (elemId >= 0) {
    if (moIsRule(arena, elemId, CST_R_ELEMENT)) {
      let ext: CstId = moFindChildRule(arena, elemId, CST_R_EXTENDS_CLAUSE);
      if (ext >= 0) {
        let mod: CstId = moFindChildRule(arena, ext, CST_R_CLASS_OR_INH_MODIFICATION);
        if (mod >= 0 && modHasBreakForName(arena, mod, namePtr, nameLen)) {
          elemId = cstNextSibling(arena, elemId);
          continue;
        }
        if (mod >= 0) {
          let argList: CstId = moFindChildRule(arena, mod, CST_R_ARG_OR_INH_LIST);
          if (argList < 0) argList = moFindChildRule(arena, mod, CST_R_ARGUMENT_LIST);
          if (argList >= 0) {
            let aId: CstId = cstFirstChild(arena, argList);
            while (aId >= 0) {
              if (moIsRule(arena, aId, CST_R_ARG_OR_INH) || moIsRule(arena, aId, CST_R_ARGUMENT)) {
                let ua: UnpackedArg = moUnpackArgument(arena, aId);
                if (ua.valid && (ua.modFlags & MO_MOD_REDECLARE) != 0 && !ua.isBreak && ua.targetName >= 0 &&
                    stdSliceEq(cstTextPtr(arena, ua.targetName), cstTextLen(arena, ua.targetName), namePtr, nameLen)) {
                  let rTyN: CstId = ua.redeclType if ua.redeclType >= 0 else ua.valCst;
                  if (rTyN >= 0) {
                    let rp: usize = cstTextPtr(arena, rTyN);
                    let rl: i32 = cstTextLen(arena, rTyN);
                    if (isBuiltinMoType(rp, rl)) {
                      if ((outFlagsBox as usize) != 0) {
                        outFlagsBox[0] = MO_PFX_REPLACEABLE if (ua.modFlags & MO_MOD_REPLACEABLE) != 0 else 0;
                      }
                      if ((outSemTyBox as usize) != 0) outSemTyBox[0] = builtinNameToSemTy(rp, rl);
                      return CLS_BUILTIN;
                    }
                    let rc: ClassId = moLookupClass(tbl, classId, rp, rl);
                    if (rc >= 0) {
                      if ((outFlagsBox as usize) != 0) {
                        outFlagsBox[0] = MO_PFX_REPLACEABLE if (ua.modFlags & MO_MOD_REPLACEABLE) != 0 else 0;
                      }
                      if ((outSemTyBox as usize) != 0) outSemTyBox[0] = classToSemTy(tbl, rc, 0 as ptr<ClassId>);
                      return rc;
                    }
                  }
                }
              }
              aId = cstNextSibling(arena, aId);
            }
          }
        }
        let ts: CstId = cstField_type(arena as usize, ext);
        if (ts < 0) ts = moFindChildRule(arena, ext, CST_R_TYPE_SPECIFIER);
        if (ts >= 0) {
          let bCls: ClassId = moLookupClass(tbl, classId, cstTextPtr(arena, ts), cstTextLen(arena, ts));
          if (bCls >= 0) {
            let hit: ClassId = findElementInClassHierarchy(tbl, bCls, namePtr, nameLen, outFlagsBox, outSemTyBox, depth + 1);
            if (hit != CLASS_NONE) {
              if ((outFlagsBox as usize) != 0 && (isProtected & MO_PFX_PROTECTED) != 0) {
                outFlagsBox[0] |= MO_PFX_PROTECTED;
              }
              return hit;
            }
          }
        }
      }
    }
    elemId = cstNextSibling(arena, elemId);
  }
  return CLASS_NONE;
}

// Resolves component or nested class in `classId` and its `extends` chain.
// Returns: >=0 = classId, -3 (CLS_BUILTIN) = builtin type (semTy in outSemTyBox), -1 (CLASS_NONE) = not found.
function findElementInClassHierarchy(
  tbl: MoClassTable,
  classId: ClassId,
  namePtr: usize,
  nameLen: i32,
  outFlagsBox: ptr<CompFlags>,
  outSemTyBox: ptr<i32>,
  depth: i32
): ClassId {
  if (depth > 8 || classId < 0) return CLASS_NONE;
  classId = moResolveClassAlias(tbl, classId);
  let ce: MoClassEntry = moClassEntry(tbl, classId);
  if ((ce as usize) == 0) return CLASS_NONE;

  let mark: usize = scratchMark();
  defer scratchReset(mark);
  let sec: ClassSections = moCollectClassSections(tbl.arena, ce.cstNodeId, 64);

  for (let i: i32 = 0; i < sec.elCount; i += 1) {
    let hit: ClassId = findElementInElList(tbl, classId, sec.elLists[i], sec.elProt[i], namePtr, nameLen, outFlagsBox, outSemTyBox);
    if (hit != CLASS_NONE) return hit;
  }

  for (let i: i32 = 0; i < sec.elCount; i += 1) {
    let hit: ClassId = findElementInExtendsList(tbl, classId, sec.elLists[i], sec.elProt[i], namePtr, nameLen, outFlagsBox, outSemTyBox, depth);
    if (hit != CLASS_NONE) return hit;
  }
  if (ce.parentClassId >= 0) {
    let spec: CstId = moClassSpec(tbl.arena, ce.cstNodeId);
    if (spec >= 0 && moIsRule(tbl.arena, spec, CST_R_LONG_CLASS_SPECIFIER) && moHasChildTok(tbl.arena, spec, TOK_KW_EXTENDS)) {
      let ceNameId: CstId = moClassNameNode(tbl.arena, ce.cstNodeId);
      if (ceNameId >= 0) {
        let baseMem: ClassId = findClassMemberInExtendsOnly(
          tbl, ce.parentClassId, cstTextPtr(tbl.arena, ceNameId), cstTextLen(tbl.arena, ceNameId), depth + 1
        );
        if (baseMem >= 0 && baseMem != classId) {
          let bHit: ClassId = findElementInClassHierarchy(tbl, baseMem, namePtr, nameLen, outFlagsBox, outSemTyBox, depth + 1);
          if (bHit != CLASS_NONE) return bHit;
        }
      }
    }
  }
  return CLASS_NONE;
}

function findCompTypeInClassHierarchy(tbl: MoClassTable, classId: ClassId, namePtr: usize, nameLen: i32, outFlagsBox: ptr<CompFlags>, depth: i32): ClassId {
  return findElementInClassHierarchy(tbl, classId, namePtr, nameLen, outFlagsBox, 0 as ptr<i32>, depth);
}

function enumSpecContainsLiteral(arena: CstArena, spec: CstId, litP: usize, litL: i32): bool {
  if (spec < 0 || !moIsRule(arena, spec, CST_R_SHORT_CLASS_SPECIFIER) || !moHasChildTok(arena, spec, TOK_KW_ENUMERATION)) {
    return false;
  }
  let enumListId: CstId = moFindChildRule(arena, spec, CST_R_ENUM_LIST);
  if (enumListId < 0) return false;
  let lId: CstId = cstFirstChild(arena, enumListId);
  while (lId >= 0) {
    if (moIsRule(arena, lId, CST_R_ENUMERATION_LITERAL)) {
      let nameTokId: CstId = cstField_name(arena as usize, lId);
      if (nameTokId < 0) nameTokId = moFindChildTok(arena, lId, LEX_IDENT);
      if (nameTokId >= 0) {
        if (stdSliceEq(cstTextPtr(arena, nameTokId), cstTextLen(arena, nameTokId), litP, litL)) return true;
      }
    }
    lId = cstNextSibling(arena, lId);
  }
  return false;
}

function findRedeclEnumSpecInMod(arena: CstArena, modId: CstId, typeNameP: usize, typeNameL: i32): CstId {
  if (modId < 0) return CST_NONE;
  let argList: CstId = moFindChildRule(arena, modId, CST_R_ARGUMENT_LIST);
  if (argList < 0) argList = moFindChildRule(arena, modId, CST_R_ARG_OR_INH_LIST);
  if (argList < 0) return CST_NONE;
  let mArg: CstId = cstFirstChild(arena, argList);
  while (mArg >= 0) {
    let cur: CstId = mArg;
    if (moIsRule(arena, cur, CST_R_ARG_OR_INH)) cur = moFindChildRule(arena, cur, CST_R_ARGUMENT);
    if (cur >= 0 && moIsRule(arena, cur, CST_R_ARGUMENT)) {
      let erd: CstId = moFindChildRule(arena, cur, CST_R_ELEMENT_REDECLARATION);
      if (erd >= 0) {
        let erpl: CstId = moFindChildRule(arena, erd, CST_R_ELEMENT_REPLACEABLE);
        let cont: CstId = erpl if erpl >= 0 else erd;
        let clsDef: CstId = moFindChildRule(arena, cont, CST_R_CLASS_DEFINITION);
        if (clsDef >= 0) {
          let spec: CstId = moClassSpec(arena, clsDef);
          let nm: CstId = moClassNameNode(arena, clsDef) if spec >= 0 else CST_NONE;
          if (spec >= 0 && nm >= 0 && moIsRule(arena, spec, CST_R_SHORT_CLASS_SPECIFIER) && moHasChildTok(arena, spec, TOK_KW_ENUMERATION)) {
            if (stdSliceEq(cstTextPtr(arena, nm), cstTextLen(arena, nm), typeNameP, typeNameL)) return spec;
          }
        }
      }
    }
    mArg = cstNextSibling(arena, mArg);
  }
  return CST_NONE;
}

function findRedeclEnumSpecInClass(tbl: MoClassTable, ownerClsId: ClassId, typeNameP: usize, typeNameL: i32): CstId {
  if (ownerClsId < 0) return CST_NONE;
  let arena: CstArena = tbl.arena;
  let ce: MoClassEntry = moClassEntry(tbl, ownerClsId);
  if ((ce as usize) == 0) return CST_NONE;
  let spec: CstId = moClassSpec(arena, ce.cstNodeId);
  if (spec >= 0 && moIsRule(arena, spec, CST_R_SHORT_CLASS_SPECIFIER)) {
    let modId: CstId = moFindChildRule(arena, spec, CST_R_CLASS_MODIFICATION);
    let hit: CstId = findRedeclEnumSpecInMod(arena, modId, typeNameP, typeNameL);
    if (hit >= 0) return hit;
  }
  let mark: usize = scratchMark();
  defer scratchReset(mark);
  let sec: ClassSections = moCollectClassSections(arena, ce.cstNodeId, 32);
  for (let i: i32 = 0; i < sec.elCount; i += 1) {
    let elCh: CstId = cstFirstChild(arena, sec.elLists[i]);
    while (elCh >= 0) {
      if (moIsRule(arena, elCh, CST_R_ELEMENT)) {
        let ext: CstId = moFindChildRule(arena, elCh, CST_R_EXTENDS_CLAUSE);
        if (ext >= 0) {
          let extMod: CstId = moFindChildRule(arena, ext, CST_R_CLASS_OR_INH_MODIFICATION);
          let hit: CstId = findRedeclEnumSpecInMod(arena, extMod, typeNameP, typeNameL);
          if (hit >= 0) return hit;
        }
      }
      elCh = cstNextSibling(arena, elCh);
    }
  }
  return CST_NONE;
}

function checkEnumLiteralDotted(tbl: MoClassTable, scopeClsId: ClassId, p: usize, len: i32, outClsBox: ptr<ClassId>): bool {
  let arena: CstArena = tbl.arena;
  let lastDot: i32 = -1;
  for (let i: i32 = 0; i < len; i += 1) {
    if ((load<u8>(p + (i as usize)) as i32) == 46) lastDot = i;
  }
  if (lastDot <= 0 || lastDot + 1 >= len) return false;
  if (stdSliceEq(p, lastDot, "StateSelect" as usize, 11)) {
    let litP: usize = p + ((lastDot + 1) as usize);
    let litL: i32 = len - lastDot - 1;
    if (
      stdSliceEq(litP, litL, "never" as usize, 5) ||
      stdSliceEq(litP, litL, "avoid" as usize, 5) ||
      stdSliceEq(litP, litL, "default" as usize, 7) ||
      stdSliceEq(litP, litL, "prefer" as usize, 6) ||
      stdSliceEq(litP, litL, "always" as usize, 6)
    ) {
      if ((outClsBox as usize) != 0) outClsBox[0] = CLASS_NONE;
      return true;
    }
  }
  let litP: usize = p + ((lastDot + 1) as usize);
  let litL: i32 = len - lastDot - 1;
  // Check redeclared enumeration inside enclosing class extends/short-class modification (e.g. `Foo1.T.Two`)
  let prevDot: i32 = -1;
  for (let i: i32 = 0; i < lastDot; i += 1) {
    if ((load<u8>(p + (i as usize)) as i32) == 46) prevDot = i;
  }
  if (prevDot > 0 && prevDot + 1 < lastDot) {
    let ownerCls: ClassId = moLookupClass(tbl, scopeClsId, p, prevDot);
    if (ownerCls >= 0) {
      let rSpec: CstId = findRedeclEnumSpecInClass(tbl, ownerCls, p + ((prevDot + 1) as usize), lastDot - prevDot - 1);
      if (rSpec >= 0 && enumSpecContainsLiteral(arena, rSpec, litP, litL)) {
        let eCls0: ClassId = moLookupClass(tbl, scopeClsId, p, lastDot);
        if ((outClsBox as usize) != 0) outClsBox[0] = moResolveClassAlias(tbl, eCls0) if eCls0 >= 0 else ownerCls;
        return true;
      }
    }
  }
  let eCls: ClassId = moLookupClass(tbl, scopeClsId, p, lastDot);
  if (eCls < 0) return false;
  eCls = moResolveClassAlias(tbl, eCls);
  let ce: MoClassEntry = moClassEntry(tbl, eCls);
  if ((ce as usize) == 0) return false;
  let spec: CstId = moClassSpec(arena, ce.cstNodeId);
  if (enumSpecContainsLiteral(arena, spec, litP, litL)) {
    if ((outClsBox as usize) != 0) outClsBox[0] = eCls;
    return true;
  }
  return false;
}

function findCompDeclInElList(
  tbl: MoClassTable,
  elListId: CstId,
  namePtr: usize,
  nameLen: i32,
  outCcBox: ptr<CstId>
): CstId {
  if (elListId < 0) return CST_NONE;
  let arena: CstArena = tbl.arena;
  let elemId: CstId = cstFirstChild(arena, elListId);
  while (elemId >= 0) {
    if (moIsRule(arena, elemId, CST_R_ELEMENT)) {
      let ccId: CstId = moFindChildRule(arena, elemId, CST_R_COMPONENT_CLAUSE);
      if (ccId >= 0) {
        let cListId: CstId = moFindChildRule(arena, ccId, CST_R_COMPONENT_LIST);
        if (cListId >= 0) {
          let cdId: CstId = cstFirstChild(arena, cListId);
          while (cdId >= 0) {
            if (moIsRule(arena, cdId, CST_R_COMPONENT_DECLARATION)) {
              let nId: CstId = moDeclNameNode(arena, cdId);
              if (nId >= 0) {
                if (stdSliceEq(cstTextPtr(arena, nId), cstTextLen(arena, nId), namePtr, nameLen)) {
                  if ((outCcBox as usize) != 0) outCcBox[0] = ccId;
                  return cdId;
                }
              }
            }
            cdId = cstNextSibling(arena, cdId);
          }
        }
      }
    }
    elemId = cstNextSibling(arena, elemId);
  }
  return CST_NONE;
}

function findCompDeclNodeInClass(
  tbl: MoClassTable,
  classId: ClassId,
  namePtr: usize,
  nameLen: i32,
  outCcBox: ptr<CstId>,
  depth: i32
): CstId {
  if (depth > 8 || classId < 0) return CST_NONE;
  classId = moResolveClassAlias(tbl, classId);
  let arena: CstArena = tbl.arena;
  let ce: MoClassEntry = moClassEntry(tbl, classId);
  if ((ce as usize) == 0) return CST_NONE;

  let mark: usize = scratchMark();
  defer scratchReset(mark);
  let sec: ClassSections = moCollectClassSections(arena, ce.cstNodeId, 64);

  for (let i: i32 = 0; i < sec.elCount; i += 1) {
    let hit: CstId = findCompDeclInElList(tbl, sec.elLists[i], namePtr, nameLen, outCcBox);
    if (hit >= 0) return hit;
  }

  for (let i: i32 = 0; i < sec.elCount; i += 1) {
    let elemId: CstId = cstFirstChild(arena, sec.elLists[i]);
    while (elemId >= 0) {
      if (moIsRule(arena, elemId, CST_R_ELEMENT)) {
        let ext: CstId = moFindChildRule(arena, elemId, CST_R_EXTENDS_CLAUSE);
        if (ext >= 0) {
          let mod: CstId = moFindChildRule(arena, ext, CST_R_CLASS_OR_INH_MODIFICATION);
          if (mod >= 0 && modHasBreakForName(arena, mod, namePtr, nameLen)) {
            elemId = cstNextSibling(arena, elemId);
            continue;
          }
          let ts: CstId = cstField_type(arena as usize, ext);
          if (ts < 0) ts = moFindChildRule(arena, ext, CST_R_TYPE_SPECIFIER);
          if (ts >= 0) {
            let bCls: ClassId = moLookupClass(tbl, classId, cstTextPtr(arena, ts), cstTextLen(arena, ts));
            if (bCls >= 0) {
              let hit: CstId = findCompDeclNodeInClass(tbl, bCls, namePtr, nameLen, outCcBox, depth + 1);
              if (hit >= 0) return hit;
            }
          }
        }
      }
      elemId = cstNextSibling(arena, elemId);
    }
  }
  return CST_NONE;
}

function findCompRedeclInClass(tbl: MoClassTable, classId: ClassId, compNamePtr: usize, compNameLen: i32, subNamePtr: usize, subNameLen: i32): ClassId {
  let arena: CstArena = tbl.arena;
  let cdId: CstId = findCompDeclNodeInClass(tbl, classId, compNamePtr, compNameLen, 0 as ptr<CstId>, 0);
  if (cdId < 0) return CLASS_NONE;
  let modId: CstId = moDeclMod(arena, cdId);
  if (modId < 0) return CLASS_NONE;
  let cmod: CstId = moModClassMod(arena, modId);
  if (cmod < 0) return CLASS_NONE;
  let argList: CstId = moFindChildRule(arena, cmod, CST_R_ARGUMENT_LIST);
  if (argList < 0) return CLASS_NONE;

  let mark: usize = scratchMark();
  defer scratchReset(mark);
  let argId: CstId = cstFirstChild(arena, argList);
  while (argId >= 0) {
    if (moIsRule(arena, argId, CST_R_ARGUMENT)) {
      let ua: UnpackedArg = moUnpackArgument(arena, argId);
      if (ua.valid && (ua.modFlags & MO_MOD_REDECLARE) != 0 && ua.targetName >= 0) {
        if (stdSliceEq(cstTextPtr(arena, ua.targetName), cstTextLen(arena, ua.targetName), subNamePtr, subNameLen)) {
          let tyNodeId: CstId = ua.redeclType if ua.redeclType >= 0 else ua.valCst;
          if (tyNodeId >= 0 && !moIsTok(arena, tyNodeId, TOK_KW_BREAK)) {
            return moLookupClass(tbl, classId, cstTextPtr(arena, tyNodeId), cstTextLen(arena, tyNodeId));
          }
        }
      }
    }
    argId = cstNextSibling(arena, argId);
  }
  return CLASS_NONE;
}

function findClassRedeclInExtendsList(
  tbl: MoClassTable,
  scopeClsId: ClassId,
  typeClsId: ClassId,
  elListId: CstId,
  tnPtr: usize,
  tnLen: i32,
  depth: i32
): ClassId {
  if (elListId < 0) return typeClsId;
  let arena: CstArena = tbl.arena;
  let mark: usize = scratchMark();
  defer scratchReset(mark);
  let elemId: CstId = cstFirstChild(arena, elListId);
  while (elemId >= 0) {
    if (moIsRule(arena, elemId, CST_R_ELEMENT)) {
      let ext: CstId = moFindChildRule(arena, elemId, CST_R_EXTENDS_CLAUSE);
      if (ext >= 0) {
        let mod: CstId = moFindChildRule(arena, ext, CST_R_CLASS_OR_INH_MODIFICATION);
        if (mod >= 0) {
          let argList: CstId = moFindChildRule(arena, mod, CST_R_ARG_OR_INH_LIST);
          if (argList >= 0) {
            let argId: CstId = cstFirstChild(arena, argList);
            while (argId >= 0) {
              if (moIsRule(arena, argId, CST_R_ARG_OR_INH)) {
                let ua: UnpackedArg = moUnpackArgument(arena, argId);
                if (ua.valid && (ua.modFlags & MO_MOD_REDECLARE) != 0 && !ua.isBreak && ua.redeclType < 0 && ua.targetName >= 0 && ua.valCst >= 0) {
                  if (stdSliceEq(cstTextPtr(arena, ua.targetName), cstTextLen(arena, ua.targetName), tnPtr, tnLen)) {
                    let rc: ClassId = moLookupClass(tbl, scopeClsId, cstTextPtr(arena, ua.valCst), cstTextLen(arena, ua.valCst));
                    if (rc >= 0) return rc;
                  }
                }
              }
              argId = cstNextSibling(arena, argId);
            }
          }
        }
        let ts: CstId = cstField_type(arena as usize, ext);
        if (ts < 0) ts = moFindChildRule(arena, ext, CST_R_TYPE_SPECIFIER);
        if (ts >= 0) {
          let bCls: ClassId = moLookupClass(tbl, scopeClsId, cstTextPtr(arena, ts), cstTextLen(arena, ts));
          if (bCls >= 0) {
            let subHit: ClassId = findClassRedeclInExtends(tbl, bCls, typeClsId, depth + 1);
            if (subHit != typeClsId) return subHit;
          }
        }
      }
    }
    elemId = cstNextSibling(arena, elemId);
  }
  return typeClsId;
}

function findClassRedeclInExtends(tbl: MoClassTable, scopeClsId: ClassId, typeClsId: ClassId, depth: i32): ClassId {
  if (depth > 6 || scopeClsId < 0 || typeClsId < 0) return typeClsId;
  let arena: CstArena = tbl.arena;
  let tce: MoClassEntry = moClassEntry(tbl, typeClsId);
  if ((tce as usize) == 0) return typeClsId;
  let tNameId: CstId = moClassNameNode(arena, tce.cstNodeId);
  if (tNameId < 0) return typeClsId;
  let tnPtr: usize = cstTextPtr(arena, tNameId);
  let tnLen: i32 = cstTextLen(arena, tNameId);

  let sce: MoClassEntry = moClassEntry(tbl, scopeClsId);
  if ((sce as usize) == 0) return typeClsId;

  let mark: usize = scratchMark();
  defer scratchReset(mark);
  let sec: ClassSections = moCollectClassSections(arena, sce.cstNodeId, 64);
  for (let i: i32 = 0; i < sec.elCount; i += 1) {
    let hit: ClassId = findClassRedeclInExtendsList(tbl, scopeClsId, typeClsId, sec.elLists[i], tnPtr, tnLen, depth);
    if (hit != typeClsId) return hit;
  }
  return typeClsId;
}

// Resolves a dotted variable reference `p[0..len]` from `scopeClsId`.
// Returns: >=0 = component's classId, -3 (CLS_BUILTIN) = builtin/resolved leaf, -2 (CLS_SKIP) = expandable/skip, -1 (CLASS_NONE) = not found.
function resolveDottedVarInScopeFull(
  tbl: MoClassTable,
  scopeClsId: ClassId,
  p: usize,
  len: i32,
  loopScope: usize,
  outSemTyBox: ptr<i32>,
  outClsBox: ptr<ClassId>,
  outProtErrBox: ptr<i32>,
  outPkgClsBox: ptr<ClassId>,
  outFlagsBox: ptr<CompFlags>
): ClassId {
  if ((outSemTyBox as usize) != 0) outSemTyBox[0] = TY_UNKNOWN;
  if ((outClsBox as usize) != 0) outClsBox[0] = CLASS_NONE;
  if ((outProtErrBox as usize) != 0) outProtErrBox[0] = 0;
  if ((outPkgClsBox as usize) != 0) outPkgClsBox[0] = CLASS_NONE;
  if ((outFlagsBox as usize) != 0) outFlagsBox[0] = 0;
  if (len <= 0) return CLS_SKIP;

  if (stdSliceEq(p, len, "time" as usize, 4)) {
    if ((outSemTyBox as usize) != 0) outSemTyBox[0] = TY_REAL;
    return CLS_BUILTIN;
  }
  if (stdSliceEq(p, len, "end" as usize, 3)) {
    if ((outSemTyBox as usize) != 0) outSemTyBox[0] = TY_INT;
    return CLS_BUILTIN;
  }

  let fullId: NameId = stringInternerIntern(tbl.internerPtr, p, len);
  if (loopScope != 0 && hashMapU64Get(loopScope, fullId as u64, 0i64) > 0) {
    if ((outSemTyBox as usize) != 0) outSemTyBox[0] = TY_INT;
    return CLS_BUILTIN;
  }

  let mark: usize = scratchMark();
  defer scratchReset(mark);

  // Enum literal (`EnumType.Literal`)
  let enumClsBox: ptr<ClassId> = scratchAlloc(4) as ptr<ClassId>;
  if (checkEnumLiteralDotted(tbl, scopeClsId, p, len, enumClsBox)) {
    if ((outSemTyBox as usize) != 0) outSemTyBox[0] = TY_ENUM;
    if ((outClsBox as usize) != 0) outClsBox[0] = enumClsBox[0];
    if ((outFlagsBox as usize) != 0) outFlagsBox[0] = MO_PFX_CONST;
    return CLS_BUILTIN;
  }

  // Package constant / class member via qualified name (`Pkg.Const`, `P.cr.r`, `P.cr.r1.r`)
  let lastDot: i32 = -1;
  for (let i: i32 = 0; i < len; i += 1) {
    if ((load<u8>(p + (i as usize)) as i32) == 46) lastDot = i;
  }
  let fBox: ptr<CompFlags> = scratchAlloc(4) as ptr<CompFlags>;
  let tBox: ptr<i32> = scratchAlloc(4) as ptr<i32>;
  let walkStartPos: i32 = 0;
  let curCls: ClassId = scopeClsId;
  let firstSeg: bool = true;
  let prevSegStart: i32 = 0;
  let prevSegLen: i32 = 0;
  let prevCls: ClassId = scopeClsId;
  let inheritedConst: bool = false;

  if (lastDot > 0 && lastDot + 1 < len) {
    let dPos: i32 = lastDot;
    while (dPos > 0) {
      if ((load<u8>(p + (dPos as usize)) as i32) == 46) {
        let pkgCls: ClassId = moLookupClass(tbl, scopeClsId, p, dPos);
        if (pkgCls >= 0) {
          if (dPos == lastDot) {
            tBox[0] = TY_UNKNOWN;
            fBox[0] = 0;
            let hitPkg: ClassId = findElementInClassHierarchy(tbl, pkgCls, p + ((lastDot + 1) as usize), len - lastDot - 1, fBox, tBox, 0);
            if (hitPkg != CLASS_NONE) {
              if ((outSemTyBox as usize) != 0) outSemTyBox[0] = tBox[0];
              if ((outClsBox as usize) != 0) outClsBox[0] = hitPkg;
              if ((outPkgClsBox as usize) != 0) outPkgClsBox[0] = pkgCls;
              if ((outFlagsBox as usize) != 0) outFlagsBox[0] = fBox[0];
              return hitPkg;
            }
          } else {
            let nextDot: i32 = dPos + 1;
            while (nextDot < len && (load<u8>(p + (nextDot as usize)) as i32) != 46) nextDot += 1;
            let seg1Len: i32 = nextDot - (dPos + 1);
            if (seg1Len > 0) {
              tBox[0] = TY_UNKNOWN;
              fBox[0] = 0;
              let probeHit: ClassId = findElementInClassHierarchy(tbl, pkgCls, p + ((dPos + 1) as usize), seg1Len, fBox, tBox, 0);
              if (probeHit != CLASS_NONE && (fBox[0] & MO_PFX_CONST) != 0) {
                curCls = pkgCls;
                prevCls = pkgCls;
                walkStartPos = dPos + 1;
                firstSeg = false;
                inheritedConst = true;
                break;
              }
            }
          }
        }
      }
      dPos -= 1;
    }
  }

  // Walk dotted segments starting from `curCls`
  let pos: i32 = walkStartPos;

  while (pos < len) {
    let sStart: i32 = pos;
    while (pos < len && (load<u8>(p + (pos as usize)) as i32) != 46) pos += 1;
    let sLen: i32 = pos - sStart;
    if (sLen <= 0 && pos < len && (load<u8>(p + (pos as usize)) as i32) == 46) {
      pos += 1;
      continue;
    }
    if (curCls < 0) return CLASS_NONE;
    if (moIsExpandableConnector(tbl, curCls)) {
      if ((outSemTyBox as usize) != 0) outSemTyBox[0] = TY_UNKNOWN;
      return CLS_SKIP;
    }
    tBox[0] = TY_UNKNOWN;
    fBox[0] = 0;
    let nextCls: ClassId = findElementInClassHierarchy(tbl, curCls, p + (sStart as usize), sLen, fBox, tBox, 0);
    if (!firstSeg && prevCls >= 0) {
      let redeclCls: ClassId = findCompRedeclInClass(tbl, prevCls, p + (prevSegStart as usize), prevSegLen, p + (sStart as usize), sLen);
      if (redeclCls >= 0) {
        nextCls = redeclCls;
        tBox[0] = classToSemTy(tbl, redeclCls, 0 as ptr<ClassId>);
      }
    }
    if (nextCls == CLASS_NONE && firstSeg) {
      // Check imports and enclosing parent classes (unless encapsulated) for package constants / outer vars
      let segQId: NameId = stringInternerIntern(tbl.internerPtr, p + (sStart as usize), sLen);
      let walkCls: ClassId = curCls;
      while (walkCls >= 0) {
        let impQId: i64 = hashMapU64Get(tbl.importMap, ((walkCls as u64) << 32) | ((segQId as u64) & 0xffffffff as u64), -1i64);
        if (impQId >= 0) {
          let impP: usize = stringInternerPtr(tbl.internerPtr, impQId as NameId);
          let impL: i32 = stringInternerLen(tbl.internerPtr, impQId as NameId);
          let impHit: ClassId = resolveDottedVarInScopeFull(
            tbl, CLASS_NONE, impP, impL, 0, tBox, outClsBox, outProtErrBox, outPkgClsBox, fBox
          );
          if (impHit != CLASS_NONE) {
            nextCls = impHit;
            break;
          }
        }
        let wi: i32 = (hashMapU64Get(tbl.wildHeadMap, walkCls as u64, 0i64) as i32) - 1;
        while (wi >= 0) {
          let pkgQId: NameId = tbl.wildPkgPtr[wi];
          let pkgCls: i64 = hashMapU64Get(tbl.byQNameMap, pkgQId as u64, -1i64);
          if (pkgCls >= 0) {
            let wHit: ClassId = findElementInClassHierarchy(tbl, pkgCls as ClassId, p + (sStart as usize), sLen, fBox, tBox, 0);
            if (wHit != CLASS_NONE) {
              nextCls = wHit;
              break;
            }
          }
          wi = tbl.wildNextPtr[wi];
        }
        if (nextCls != CLASS_NONE) break;
        if (moClassIsEncapsulated(tbl, walkCls)) break;
        let pce: MoClassEntry = moClassEntry(tbl, walkCls);
        if ((pce as usize) == 0) break;
        walkCls = pce.parentClassId;
        if (walkCls < 0) break;
        nextCls = findElementInClassHierarchy(tbl, walkCls, p + (sStart as usize), sLen, fBox, tBox, 0);
        if (nextCls != CLASS_NONE) break;
      }
    }
    if (nextCls == CLASS_NONE) return CLASS_NONE;
    if ((fBox[0] & MO_PFX_CONST) != 0) inheritedConst = true;
    if (!firstSeg && (fBox[0] & MO_PFX_PROTECTED) != 0 && curCls != scopeClsId && (outProtErrBox as usize) != 0) {
      outProtErrBox[0] = 1;
    }
    if (nextCls >= 0) {
      let rNext: ClassId = findClassRedeclInExtends(tbl, scopeClsId, nextCls, 0);
      if (rNext >= 0 && rNext != nextCls) {
        nextCls = rNext;
        tBox[0] = classToSemTy(tbl, rNext, 0 as ptr<ClassId>);
      }
    }
    prevCls = curCls;
    prevSegStart = sStart;
    prevSegLen = sLen;
    curCls = nextCls;
    firstSeg = false;
    if (pos < len && (load<u8>(p + (pos as usize)) as i32) == 46) pos += 1;
    if (pos < len && curCls == CLS_BUILTIN) return CLASS_NONE; // Cannot dot into scalar builtin inside equation
  }
  if ((outSemTyBox as usize) != 0) outSemTyBox[0] = tBox[0];
  if ((outClsBox as usize) != 0) outClsBox[0] = curCls;
  if ((outFlagsBox as usize) != 0) outFlagsBox[0] = fBox[0] | (MO_PFX_CONST if inheritedConst else 0);
  return curCls;
}

function resolveDottedVarInScopeEx(
  tbl: MoClassTable,
  scopeClsId: ClassId,
  p: usize,
  len: i32,
  loopScope: usize,
  outSemTyBox: ptr<i32>,
  outClsBox: ptr<ClassId>,
  outProtErrBox: ptr<i32>,
  outPkgClsBox: ptr<ClassId>
): ClassId {
  return resolveDottedVarInScopeFull(
    tbl, scopeClsId, p, len, loopScope, outSemTyBox, outClsBox, outProtErrBox, outPkgClsBox, 0 as ptr<CompFlags>
  );
}

function resolveDottedVarInScope(
  tbl: MoClassTable,
  scopeClsId: ClassId,
  p: usize,
  len: i32,
  loopScope: usize,
  outSemTyBox: ptr<i32>,
  outClsBox: ptr<ClassId>
): ClassId {
  return resolveDottedVarInScopeEx(tbl, scopeClsId, p, len, loopScope, outSemTyBox, outClsBox, 0 as ptr<i32>, 0 as ptr<ClassId>);
}

function compRefHasSubscripts(arena: CstArena, crefId: CstId): bool {
  let ch: CstId = cstFirstChild(arena, crefId);
  while (ch >= 0) {
    if (moIsRule(arena, ch, CST_R_COMP_REF_SEG)) {
      if (moFindChildRule(arena, ch, CST_R_ARRAY_SUBSCRIPTS) >= 0) return true;
    }
    ch = cstNextSibling(arena, ch);
  }
  return false;
}

// Builds a dotted string from all CST_R_COMP_REF_SEG identifiers of a CST_R_COMPONENT_REFERENCE (ignoring subscripts).
// Allocates result in scratch memory (caller owns scratchMark).
function buildCompRefDottedName(arena: CstArena, crefId: CstId): StrSlice {
  let totalLen: i32 = 0;
  let segCnt: i32 = 0;
  let ch: CstId = cstFirstChild(arena, crefId);
  while (ch >= 0) {
    if (moIsRule(arena, ch, CST_R_COMP_REF_SEG)) {
      let idNode: CstId = moFindChildRule(arena, ch, CST_R_CLASS_IDENT);
      if (idNode >= 0) {
        if (segCnt > 0) totalLen += 1;
        totalLen += cstTextLen(arena, idNode);
        segCnt += 1;
      }
    }
    ch = cstNextSibling(arena, ch);
  }
  if (totalLen <= 0) return strSlice(0, 0);
  let buf: usize = scratchAlloc(totalLen);
  let off: i32 = 0;
  let first: bool = true;
  ch = cstFirstChild(arena, crefId);
  while (ch >= 0) {
    if (moIsRule(arena, ch, CST_R_COMP_REF_SEG)) {
      let idNode: CstId = moFindChildRule(arena, ch, CST_R_CLASS_IDENT);
      if (idNode >= 0) {
        if (!first) {
          store<u8>(buf + (off as usize), 46u8);
          off += 1;
        }
        let sl: i32 = cstTextLen(arena, idNode);
        copySlice(buf + (off as usize), cstTextPtr(arena, idNode), sl);
        off += sl;
        first = false;
      }
    }
    ch = cstNextSibling(arena, ch);
  }
  return strSlice(buf, off);
}

function countSubscripts(arena: CstArena, subsId: CstId): i32 {
  if (subsId < 0) return 0;
  let cnt: i32 = 0;
  let ch: CstId = cstFirstChild(arena, subsId);
  while (ch >= 0) {
    if (moIsRule(arena, ch, CST_R_SUBSCRIPT)) cnt += 1;
    ch = cstNextSibling(arena, ch);
  }
  return cnt;
}

function findCompDimsNode(arena: CstArena, ccId: CstId, cdId: CstId): CstId {
  if (cdId >= 0) {
    let dd: CstId = moDeclDims(arena, cdId);
    if (dd >= 0) return dd;
  }
  if (ccId >= 0) {
    return moFindChildRule(arena, ccId, CST_R_ARRAY_SUBSCRIPTS);
  }
  return CST_NONE;
}

function countCompDimsTotal(arena: CstArena, ccId: CstId, cdId: CstId): i32 {
  let total: i32 = 0;
  if (cdId >= 0) {
    let dd: CstId = moDeclDims(arena, cdId);
    if (dd >= 0) total += countSubscripts(arena, dd);
  }
  if (ccId >= 0) {
    let cd: CstId = moFindChildRule(arena, ccId, CST_R_ARRAY_SUBSCRIPTS);
    if (cd >= 0) total += countSubscripts(arena, cd);
  }
  return total;
}

function parseSimplePosInt(p: usize, len: i32): i32 {
  if (len <= 0) return -1;
  let v: i32 = 0;
  for (let i: i32 = 0; i < len; i += 1) {
    let ch: i32 = load<u8>(p + (i as usize)) as i32;
    if (ch < 48 || ch > 57) return -1;
    v = v * 10 + (ch - 48);
  }
  return v if v > 0 else -1;
}

function appendStaticDimsFromNode(arena: CstArena, subsId: CstId, outDims: ptr<i32>, ndimBox: ptr<i32>, maxDims: i32): bool {
  if (subsId < 0) return true;
  let ch: CstId = cstFirstChild(arena, subsId);
  while (ch >= 0) {
    if (moIsRule(arena, ch, CST_R_SUBSCRIPT)) {
      if (ndimBox[0] >= maxDims) return false;
      let u: CstId = moUnwrapExpr(arena, ch);
      if (u < 0 || !moIsTok(arena, u, LEX_INT)) return false;
      let iv: i32 = parseSimplePosInt(cstTextPtr(arena, u), cstTextLen(arena, u));
      if (iv <= 0) return false;
      outDims[ndimBox[0]] = iv;
      ndimBox[0] += 1;
    }
    ch = cstNextSibling(arena, ch);
  }
  return true;
}

function collectCompStaticDims(tbl: MoClassTable, scopeClsId: ClassId, rawExprId: CstId, outDims: ptr<i32>, maxDims: i32): i32 {
  let arena: CstArena = tbl.arena;
  let exprId: CstId = moUnwrapExpr(arena, rawExprId);
  if (exprId < 0 || !moIsRule(arena, exprId, CST_R_COMPONENT_REFERENCE)) return -1;
  if (compRefHasSubscripts(arena, exprId)) return -1;
  let n: CstNode = cstNode(arena, exprId);
  let p: usize = arena.srcPtr + (n.start as usize);
  let len: i32 = n.end - n.start;
  for (let i: i32 = 0; i < len; i += 1) {
    if ((load<u8>(p + (i as usize)) as i32) == 46) return -1;
  }
  let mark: usize = scratchMark();
  let ccBox: ptr<CstId> = scratchAlloc(4) as ptr<CstId>;
  ccBox[0] = CST_NONE;
  let cdId: CstId = findCompDeclNodeInClass(tbl, scopeClsId, p, len, ccBox, 0);
  let res: i32 = -1;
  if (cdId >= 0 && ccBox[0] >= 0) {
    let tId: CstId = moCompClauseType(arena, ccBox[0]);
    if (tId >= 0 && isBuiltinMoType(cstTextPtr(arena, tId), cstTextLen(arena, tId))) {
      let ndimBox: ptr<i32> = scratchAlloc(4) as ptr<i32>;
      ndimBox[0] = 0;
      let ok: bool = true;
      let dd: CstId = moDeclDims(arena, cdId);
      if (dd >= 0) ok = appendStaticDimsFromNode(arena, dd, outDims, ndimBox, maxDims);
      if (ok) {
        let ccDims: CstId = moFindChildRule(arena, ccBox[0], CST_R_ARRAY_SUBSCRIPTS);
        if (ccDims >= 0) ok = appendStaticDimsFromNode(arena, ccDims, outDims, ndimBox, maxDims);
      }
      if (ok && ndimBox[0] > 0) res = ndimBox[0];
    }
  }
  scratchReset(mark);
  return res;
}

function combineBinSemTy(opK: TokKind, lTy: i32, lCls: ClassId, rTy: i32, rCls: ClassId, outClsBox: ptr<ClassId>): i32 {
  if (opK == TOK_LT || opK == TOK_GT || opK == GLR_OP_LE || opK == GLR_OP_GE || opK == GLR_OP_EQEQ || opK == GLR_OP_NEQ || opK == TOK_KW_AND || opK == TOK_KW_OR) {
    if ((outClsBox as usize) != 0) outClsBox[0] = CLASS_NONE;
    return TY_BOOL;
  }
  if (lTy == TY_RECORD) {
    if ((outClsBox as usize) != 0) outClsBox[0] = lCls;
    return TY_RECORD;
  }
  if (rTy == TY_RECORD) {
    if ((outClsBox as usize) != 0) outClsBox[0] = rCls;
    return TY_RECORD;
  }
  if ((outClsBox as usize) != 0) outClsBox[0] = CLASS_NONE;
  if (opK == TOK_SLASH || opK == TOK_CARET) {
    if ((lTy == TY_REAL || lTy == TY_INT) && (rTy == TY_REAL || rTy == TY_INT)) return TY_REAL;
    return TY_UNKNOWN;
  }
  if (lTy == TY_REAL || rTy == TY_REAL) return TY_REAL;
  if (lTy == TY_INT && rTy == TY_INT) return TY_INT;
  if (lTy == TY_STRING && rTy == TY_STRING && opK == TOK_PLUS) return TY_STRING;
  return TY_UNKNOWN;
}

function inferBuiltinOrUserCallSemType(
  tbl: MoClassTable,
  scopeClsId: ClassId,
  cp: usize,
  cl: i32,
  firstArgExprId: CstId,
  secondArgExprId: CstId,
  loopScope: usize,
  outClsBox: ptr<ClassId>
): i32 {
  let arena: CstArena = tbl.arena;

  if (stdSliceEq(cp, cl, "sin" as usize, 3) || stdSliceEq(cp, cl, "cos" as usize, 3) ||
      stdSliceEq(cp, cl, "tan" as usize, 3) || stdSliceEq(cp, cl, "asin" as usize, 4) ||
      stdSliceEq(cp, cl, "acos" as usize, 4) || stdSliceEq(cp, cl, "atan" as usize, 4) ||
      stdSliceEq(cp, cl, "atan2" as usize, 5) || stdSliceEq(cp, cl, "sinh" as usize, 4) ||
      stdSliceEq(cp, cl, "cosh" as usize, 4) || stdSliceEq(cp, cl, "tanh" as usize, 4) ||
      stdSliceEq(cp, cl, "exp" as usize, 3) || stdSliceEq(cp, cl, "log" as usize, 3) ||
      stdSliceEq(cp, cl, "log10" as usize, 5) || stdSliceEq(cp, cl, "sqrt" as usize, 4) ||
      stdSliceEq(cp, cl, "der" as usize, 3) || stdSliceEq(cp, cl, "Real" as usize, 4) ||
      stdSliceEq(cp, cl, "linspace" as usize, 8) || stdSliceEq(cp, cl, "semiLinear" as usize, 10) ||
      stdSliceEq(cp, cl, "homotopy" as usize, 8)) {
    return TY_REAL;
  }
  if (stdSliceEq(cp, cl, "Integer" as usize, 7) || stdSliceEq(cp, cl, "integer" as usize, 7) ||
      stdSliceEq(cp, cl, "div" as usize, 3) || stdSliceEq(cp, cl, "ndims" as usize, 5) ||
      stdSliceEq(cp, cl, "size" as usize, 4) || stdSliceEq(cp, cl, "cardinality" as usize, 11) ||
      stdSliceEq(cp, cl, "zeros" as usize, 5) || stdSliceEq(cp, cl, "ones" as usize, 4) ||
      stdSliceEq(cp, cl, "identity" as usize, 8)) {
    return TY_INT;
  }
  if (stdSliceEq(cp, cl, "initial" as usize, 7) || stdSliceEq(cp, cl, "terminal" as usize, 8) ||
      stdSliceEq(cp, cl, "edge" as usize, 4) || stdSliceEq(cp, cl, "change" as usize, 6) ||
      stdSliceEq(cp, cl, "Connections.isRoot" as usize, 18) || stdSliceEq(cp, cl, "Boolean" as usize, 7)) {
    return TY_BOOL;
  }
  if (stdSliceEq(cp, cl, "String" as usize, 6)) return TY_STRING;
  if (stdSliceEq(cp, cl, "Clock" as usize, 5)) return TY_CLOCK;
  if (stdSliceEq(cp, cl, "abs" as usize, 3) || stdSliceEq(cp, cl, "sign" as usize, 4) ||
      stdSliceEq(cp, cl, "pre" as usize, 3) || stdSliceEq(cp, cl, "previous" as usize, 8) ||
      stdSliceEq(cp, cl, "hold" as usize, 4) || stdSliceEq(cp, cl, "noEvent" as usize, 7) ||
      stdSliceEq(cp, cl, "noClock" as usize, 7) ||
      stdSliceEq(cp, cl, "fill" as usize, 4) || stdSliceEq(cp, cl, "diagonal" as usize, 8) ||
      stdSliceEq(cp, cl, "transpose" as usize, 9) || stdSliceEq(cp, cl, "sum" as usize, 3) ||
      stdSliceEq(cp, cl, "product" as usize, 7) || stdSliceEq(cp, cl, "scalar" as usize, 6) ||
      stdSliceEq(cp, cl, "array" as usize, 5)) {
    return inferExprSemType(tbl, scopeClsId, firstArgExprId, loopScope, outClsBox);
  }
  if (stdSliceEq(cp, cl, "smooth" as usize, 6) || stdSliceEq(cp, cl, "cat" as usize, 3)) {
    return inferExprSemType(tbl, scopeClsId, secondArgExprId if secondArgExprId >= 0 else firstArgExprId, loopScope, outClsBox);
  }
  if (stdSliceEq(cp, cl, "min" as usize, 3) || stdSliceEq(cp, cl, "max" as usize, 3)) {
    let t0: i32 = inferExprSemType(tbl, scopeClsId, firstArgExprId, loopScope, outClsBox);
    if (secondArgExprId >= 0) {
      let t1: i32 = inferExprSemType(tbl, scopeClsId, secondArgExprId, loopScope, 0 as ptr<ClassId>);
      if (t0 == TY_REAL || t1 == TY_REAL) return TY_REAL;
    }
    return t0;
  }
  let fnCls: ClassId = moLookupClass(tbl, scopeClsId, cp, cl);
  if (fnCls < 0) {
    let mImp: usize = scratchMark();
    let impPBox: ptr<usize> = scratchAlloc(8) as ptr<usize>;
    let impLBox: ptr<i32> = scratchAlloc(4) as ptr<i32>;
    let hasImp: bool = moResolveImportAliasSlice(tbl, scopeClsId, cp, cl, impPBox, impLBox) && isBuiltinFnName(impPBox[0], impLBox[0]);
    let impP: usize = impPBox[0] if hasImp else 0;
    let impL: i32 = impLBox[0] if hasImp else 0;
    scratchReset(mImp);
    if (hasImp) {
      return inferBuiltinOrUserCallSemType(
        tbl, scopeClsId, impP, impL, firstArgExprId, secondArgExprId, loopScope, outClsBox
      );
    }
  }
  if (fnCls >= 0) {
    fnCls = findClassRedeclInExtends(tbl, scopeClsId, fnCls, 0);
    fnCls = moResolveClassAlias(tbl, fnCls);
    if (moIsRecordClass(tbl, fnCls)) {
      if ((outClsBox as usize) != 0) outClsBox[0] = fnCls;
      return TY_RECORD;
    }
    if (moIsEnumClass(tbl, fnCls)) {
      if ((outClsBox as usize) != 0) outClsBox[0] = fnCls;
      return TY_ENUM;
    }
    if (moIsFunctionClass(tbl, fnCls)) {
      let fce: MoClassEntry = moClassEntry(tbl, fnCls);
      if ((fce as usize) == 0) return TY_UNKNOWN;
      let mark: usize = scratchMark();
      defer scratchReset(mark);
      let sec: ClassSections = moCollectClassSections(arena, fce.cstNodeId, 64);
      let oBox: ptr<ClassId> = scratchAlloc(4) as ptr<ClassId>;
      let outCnt: i32 = 0;
      let firstOutTy: i32 = TY_UNKNOWN;
      let firstOutCls: ClassId = CLASS_NONE;
      for (let i: i32 = 0; i < sec.elCount; i += 1) {
        let elemId: CstId = cstFirstChild(arena, sec.elLists[i]);
        while (elemId >= 0) {
          if (moIsRule(arena, elemId, CST_R_ELEMENT)) {
            let ccId: CstId = moFindChildRule(arena, elemId, CST_R_COMPONENT_CLAUSE);
            if (ccId >= 0 && (moCompClauseFlags(arena, ccId, elemId, sec.elProt[i]) & MO_PFX_OUTPUT) != 0) {
              let cListId: CstId = moFindChildRule(arena, ccId, CST_R_COMPONENT_LIST);
              let tId: CstId = moCompClauseType(arena, ccId);
              if (cListId >= 0 && tId >= 0) {
                let cdId: CstId = cstFirstChild(arena, cListId);
                while (cdId >= 0) {
                  if (moIsRule(arena, cdId, CST_R_COMPONENT_DECLARATION)) {
                    outCnt += 1;
                    if (outCnt == 1) {
                      let tp: usize = cstTextPtr(arena, tId);
                      let tl: i32 = cstTextLen(arena, tId);
                      if (isBuiltinMoType(tp, tl)) {
                        firstOutTy = builtinNameToSemTy(tp, tl);
                      } else {
                        let oc: ClassId = moLookupClass(tbl, fnCls, tp, tl);
                        firstOutTy = classToSemTy(tbl, oc, oBox);
                        firstOutCls = oBox[0];
                      }
                    }
                  }
                  cdId = cstNextSibling(arena, cdId);
                }
              }
            }
          }
          elemId = cstNextSibling(arena, elemId);
        }
      }
      if (outCnt == 1) {
        if ((outClsBox as usize) != 0) outClsBox[0] = firstOutCls;
        return firstOutTy;
      }
    }
  }
  return TY_UNKNOWN;
}

function inferExprSemType(
  tbl: MoClassTable,
  scopeClsId: ClassId,
  rawExprId: CstId,
  loopScope: usize,
  outClsBox: ptr<ClassId>
): i32 {
  if ((outClsBox as usize) != 0) outClsBox[0] = CLASS_NONE;
  if (rawExprId < 0) return TY_UNKNOWN;
  let arena: CstArena = tbl.arena;
  let exprId: CstId = moUnwrapExpr(arena, rawExprId);
  if (exprId < 0) return TY_UNKNOWN;
  let n: CstNode = cstNode(arena, exprId);

  if (n.firstChild < 0) {
    if (n.end <= n.start) return TY_UNKNOWN;
    let tk: TokKind = n.kind;
    if (tk == LEX_INT || tk == TOK_KW_END) return TY_INT;
    if (tk == LEX_FLOAT || tk == TOK_KW_TIME) return TY_REAL;
    if (tk == LEX_STR) return TY_STRING;
    if (tk == TOK_KW_TRUE || tk == TOK_KW_FALSE) return TY_BOOL;
    return TY_UNKNOWN;
  }

  let mark: usize = scratchMark();
  defer scratchReset(mark);
  let k: RuleKind = n.kind;

  if (k == CST_R_TRAILING_DOT_FLOAT) return TY_REAL;

  if (k == CST_R_COMPONENT_REFERENCE) {
    let tyBox: ptr<i32> = scratchAlloc(4) as ptr<i32>;
    if (!compRefHasSubscripts(arena, exprId)) {
      resolveDottedVarInScope(tbl, scopeClsId, arena.srcPtr + (n.start as usize), n.end - n.start, loopScope, tyBox, outClsBox);
    } else {
      let dotted: StrSlice = buildCompRefDottedName(arena, exprId);
      resolveDottedVarInScope(tbl, scopeClsId, dotted.ptr, dotted.len, loopScope, tyBox, outClsBox);
    }
    return tyBox[0];
  }

  if (k == CST_R_POSTFIX_EXPR) {
    return inferExprSemType(tbl, scopeClsId, n.firstChild, loopScope, outClsBox);
  }

  if (k == CST_R_LOGICAL_FACTOR) {
    if (moHasChildTok(arena, exprId, TOK_KW_NOT)) {
      let relN: CstId = moFindChildRule(arena, exprId, CST_R_RELATION);
      let innerTy: i32 = inferExprSemType(tbl, scopeClsId, relN, loopScope, outClsBox) if relN >= 0 else TY_UNKNOWN;
      if (innerTy == TY_RECORD && (outClsBox as usize) != 0 && outClsBox[0] >= 0) {
        let notFn: ClassId = findClassMemberInHierarchy(tbl, outClsBox[0], "'not'" as usize, 5, 0);
        if (notFn >= 0) return TY_RECORD;
      }
      if ((outClsBox as usize) != 0) outClsBox[0] = CLASS_NONE;
      return TY_BOOL;
    }
    return inferExprSemType(tbl, scopeClsId, n.firstChild, loopScope, outClsBox);
  }

  if (k == CST_R_LOGICAL_EXPR || k == CST_R_LOGICAL_TERM || k == CST_R_RELATION) {
    return TY_BOOL;
  }

  if (k == CST_R_SIMPLE_EXPRESSION) {
    let firstLog: CstId = moFindChildRule(arena, exprId, CST_R_LOGICAL_EXPR);
    return inferExprSemType(tbl, scopeClsId, firstLog, loopScope, outClsBox);
  }

  if (k == CST_R_ARITHMETIC_EXPR) {
    let ch: CstId = n.firstChild;
    if (ch < 0) return TY_UNKNOWN;
    if (moIsRule(arena, ch, CST_R_ADD_OP)) {
      ch = cstNextSibling(arena, ch);
    }
    if (ch < 0) return TY_UNKNOWN;
    let lClsBox: ptr<ClassId> = scratchAlloc(4) as ptr<ClassId>;
    let rClsBox: ptr<ClassId> = scratchAlloc(4) as ptr<ClassId>;
    let curTy: i32 = inferExprSemType(tbl, scopeClsId, ch, loopScope, lClsBox);
    let curCls: ClassId = lClsBox[0];
    let opNode: CstId = cstNextSibling(arena, ch);
    while (opNode >= 0) {
      let rhsNode: CstId = cstNextSibling(arena, opNode);
      if (rhsNode < 0) break;
      let opK: TokKind = moFirstLeafKind(arena, opNode);
      let rTy: i32 = inferExprSemType(tbl, scopeClsId, rhsNode, loopScope, rClsBox);
      curTy = combineBinSemTy(opK, curTy, curCls, rTy, rClsBox[0], lClsBox);
      curCls = lClsBox[0];
      opNode = cstNextSibling(arena, rhsNode);
    }
    if ((outClsBox as usize) != 0) outClsBox[0] = curCls;
    return curTy;
  }

  if (k == CST_R_TERM || k == CST_R_FACTOR) {
    let ch: CstId = n.firstChild;
    if (ch < 0) return TY_UNKNOWN;
    let lClsBox: ptr<ClassId> = scratchAlloc(4) as ptr<ClassId>;
    let rClsBox: ptr<ClassId> = scratchAlloc(4) as ptr<ClassId>;
    let curTy: i32 = inferExprSemType(tbl, scopeClsId, ch, loopScope, lClsBox);
    let curCls: ClassId = lClsBox[0];
    let opNode: CstId = cstNextSibling(arena, ch);
    while (opNode >= 0) {
      let rhsNode: CstId = cstNextSibling(arena, opNode);
      if (rhsNode < 0) break;
      let opK: TokKind = moFirstLeafKind(arena, opNode);
      let rTy: i32 = inferExprSemType(tbl, scopeClsId, rhsNode, loopScope, rClsBox);
      curTy = combineBinSemTy(opK, curTy, curCls, rTy, rClsBox[0], lClsBox);
      curCls = lClsBox[0];
      opNode = cstNextSibling(arena, rhsNode);
    }
    if ((outClsBox as usize) != 0) outClsBox[0] = curCls;
    return curTy;
  }

  if (k == CST_R_IF_EXPRESSION) {
    let thenId: CstId = CST_NONE;
    let elseId: CstId = CST_NONE;
    let exprIdx: i32 = 0;
    let ch: CstId = n.firstChild;
    while (ch >= 0) {
      if (moIsRule(arena, ch, CST_R_EXPRESSION)) {
        if (exprIdx == 1) thenId = ch;
        else if (exprIdx >= 2) elseId = ch;
        exprIdx += 1;
      }
      ch = cstNextSibling(arena, ch);
    }
    let tClsBox: ptr<ClassId> = scratchAlloc(4) as ptr<ClassId>;
    let tTy: i32 = inferExprSemType(tbl, scopeClsId, thenId, loopScope, tClsBox);
    let eTy: i32 = inferExprSemType(tbl, scopeClsId, elseId, loopScope, 0 as ptr<ClassId>) if elseId >= 0 else TY_UNKNOWN;
    if (tTy == eTy) {
      if ((outClsBox as usize) != 0) outClsBox[0] = tClsBox[0];
      return tTy;
    }
    if ((tTy == TY_REAL && eTy == TY_INT) || (tTy == TY_INT && eTy == TY_REAL)) return TY_REAL;
    return TY_UNKNOWN;
  }

  if (k == CST_R_FUNCTION_PARTIAL_APPLICATION) {
    let ts: CstId = moFindChildRule(arena, exprId, CST_R_TYPE_SPECIFIER);
    if (ts >= 0) {
      let fCls: ClassId = moLookupClass(tbl, scopeClsId, cstTextPtr(arena, ts), cstTextLen(arena, ts));
      if ((outClsBox as usize) != 0) outClsBox[0] = fCls;
      return TY_CLASS if fCls >= 0 else TY_UNKNOWN;
    }
    return TY_UNKNOWN;
  }

  if (k == CST_R_FUNCTION_CALL || k == CST_R_PRIMARY) {
    let ci: CallInfo = moCallExtract(arena, exprId);
    if (ci.isCall) {
      if (moIsTok(arena, ci.callee, TOK_KW_DER)) return TY_REAL;
      if (moIsTok(arena, ci.callee, TOK_KW_INITIAL)) return TY_BOOL;
      let vals: ptr<CstId> = scratchAlloc(8) as ptr<CstId>;
      let names: ptr<CstId> = scratchAlloc(8) as ptr<CstId>;
      let cnt: i32 = moCollectCallArgs(arena, ci.argCont, vals, names, 2) if ci.argCont >= 0 else 0;
      let a0: CstId = vals[0] if cnt > 0 else CST_NONE;
      let a1: CstId = vals[1] if cnt > 1 else CST_NONE;
      if (moIsTok(arena, ci.callee, TOK_KW_PURE)) {
        return inferExprSemType(tbl, scopeClsId, a0, loopScope, outClsBox);
      }
      return inferBuiltinOrUserCallSemType(
        tbl, scopeClsId, cstTextPtr(arena, ci.callee), cstTextLen(arena, ci.callee),
        a0, a1, loopScope, outClsBox
      );
    }
  }

  if (k == CST_R_PRIMARY) {
    let fc: CstId = n.firstChild;
    if (fc < 0) return TY_UNKNOWN;
    if (moIsRule(arena, fc, CST_R_COMPONENT_REFERENCE)) {
      return inferExprSemType(tbl, scopeClsId, fc, loopScope, outClsBox);
    }
    if (moIsTok(arena, fc, TOK_LPAREN)) {
      let oelId: CstId = moFindChildRule(arena, exprId, CST_R_OUTPUT_EXPRESSION_LIST);
      if (oelId >= 0) {
        let optCnt: i32 = 0;
        let firstOpt: CstId = CST_NONE;
        let ch: CstId = cstFirstChild(arena, oelId);
        while (ch >= 0) {
          if (isOptExprNode(arena, ch)) {
            if (optCnt == 0) firstOpt = ch;
            optCnt += 1;
          }
          ch = cstNextSibling(arena, ch);
        }
        if (optCnt == 1 && firstOpt >= 0) {
          let innerExpr: CstId = moFindChildRule(arena, firstOpt, CST_R_EXPRESSION);
          let dotTok: CstId = moFindChildTok(arena, exprId, TOK_DOT);
          if (dotTok >= 0) {
            let memId: CstId = cstNextSibling(arena, dotTok);
            if (memId >= 0) {
              let bClsBox: ptr<ClassId> = scratchAlloc(4) as ptr<ClassId>;
              inferExprSemType(tbl, scopeClsId, innerExpr, loopScope, bClsBox);
              let bCls: ClassId = bClsBox[0];
              if (bCls >= 0) {
                let tBox: ptr<i32> = scratchAlloc(4) as ptr<i32>;
                let mCls: ClassId = findElementInClassHierarchy(tbl, bCls, cstTextPtr(arena, memId), cstTextLen(arena, memId), 0 as ptr<CompFlags>, tBox, 0);
                if ((outClsBox as usize) != 0) outClsBox[0] = mCls;
                return tBox[0];
              }
            }
            return TY_UNKNOWN;
          }
          return inferExprSemType(tbl, scopeClsId, innerExpr, loopScope, outClsBox);
        }
      }
      return TY_UNKNOWN;
    }
    if (moIsTok(arena, fc, TOK_LBRACE)) {
      let aaId: CstId = moFindChildRule(arena, exprId, CST_R_ARRAY_ARGUMENTS);
      if (aaId < 0) return TY_UNKNOWN;
      if (moFindChildRule(arena, aaId, CST_R_FOR_INDICES) >= 0) return TY_UNKNOWN;
      let firstTy: i32 = TY_UNKNOWN;
      let firstSet: bool = false;
      let ch: CstId = cstFirstChild(arena, aaId);
      while (ch >= 0) {
        if (moIsRule(arena, ch, CST_R_EXPRESSION)) {
          if (!firstSet) {
            firstTy = inferExprSemType(tbl, scopeClsId, ch, loopScope, outClsBox);
            firstSet = true;
          } else {
            let elemTy: i32 = inferExprSemType(tbl, scopeClsId, ch, loopScope, 0 as ptr<ClassId>);
            if (elemTy == TY_REAL && firstTy == TY_INT) firstTy = TY_REAL;
            else if (elemTy != firstTy && !(firstTy == TY_REAL && elemTy == TY_INT)) return TY_UNKNOWN;
          }
        }
        ch = cstNextSibling(arena, ch);
      }
      return firstTy;
    }
    if (moIsTok(arena, fc, TOK_LBRACK)) {
      let mrId: CstId = moFindChildRule(arena, exprId, CST_R_MATRIX_ROWS);
      if (mrId < 0) return TY_UNKNOWN;
      let firstTy: i32 = TY_UNKNOWN;
      let firstSet: bool = false;
      let rowId: CstId = cstFirstChild(arena, mrId);
      while (rowId >= 0) {
        if (moIsRule(arena, rowId, CST_R_EXPRESSION_LIST)) {
          let elId: CstId = cstFirstChild(arena, rowId);
          while (elId >= 0) {
            if (moIsRule(arena, elId, CST_R_EXPRESSION)) {
              if (!firstSet) {
                firstTy = inferExprSemType(tbl, scopeClsId, elId, loopScope, outClsBox);
                firstSet = true;
              } else {
                let elemTy: i32 = inferExprSemType(tbl, scopeClsId, elId, loopScope, 0 as ptr<ClassId>);
                if (elemTy == TY_REAL && firstTy == TY_INT) firstTy = TY_REAL;
                else if (elemTy != firstTy && !(firstTy == TY_REAL && elemTy == TY_INT)) return TY_UNKNOWN;
              }
            }
            elId = cstNextSibling(arena, elId);
          }
        }
        rowId = cstNextSibling(arena, rowId);
      }
      return firstTy;
    }
  }

  return TY_UNKNOWN;
}

function isBuiltinFnName(p: usize, len: i32): bool {
  return (
    stdSliceEq(p, len, "sin" as usize, 3) || stdSliceEq(p, len, "cos" as usize, 3) ||
    stdSliceEq(p, len, "tan" as usize, 3) || stdSliceEq(p, len, "asin" as usize, 4) ||
    stdSliceEq(p, len, "acos" as usize, 4) || stdSliceEq(p, len, "atan" as usize, 4) ||
    stdSliceEq(p, len, "atan2" as usize, 5) || stdSliceEq(p, len, "sinh" as usize, 4) ||
    stdSliceEq(p, len, "cosh" as usize, 4) || stdSliceEq(p, len, "tanh" as usize, 4) ||
    stdSliceEq(p, len, "exp" as usize, 3) || stdSliceEq(p, len, "log" as usize, 3) ||
    stdSliceEq(p, len, "log10" as usize, 5) || stdSliceEq(p, len, "sqrt" as usize, 4) ||
    stdSliceEq(p, len, "abs" as usize, 3) || stdSliceEq(p, len, "sign" as usize, 4) ||
    stdSliceEq(p, len, "floor" as usize, 5) || stdSliceEq(p, len, "ceil" as usize, 4) ||
    stdSliceEq(p, len, "mod" as usize, 3) || stdSliceEq(p, len, "rem" as usize, 3) ||
    stdSliceEq(p, len, "div" as usize, 3) || stdSliceEq(p, len, "min" as usize, 3) ||
    stdSliceEq(p, len, "max" as usize, 3) || stdSliceEq(p, len, "der" as usize, 3) ||
    stdSliceEq(p, len, "pre" as usize, 3) || stdSliceEq(p, len, "edge" as usize, 4) ||
    stdSliceEq(p, len, "change" as usize, 6) || stdSliceEq(p, len, "sample" as usize, 6) ||
    stdSliceEq(p, len, "reinit" as usize, 6) || stdSliceEq(p, len, "initial" as usize, 7) ||
    stdSliceEq(p, len, "terminal" as usize, 8) || stdSliceEq(p, len, "delay" as usize, 5) ||
    stdSliceEq(p, len, "homotopy" as usize, 8) || stdSliceEq(p, len, "semiLinear" as usize, 10) ||
    stdSliceEq(p, len, "smooth" as usize, 6) || stdSliceEq(p, len, "noEvent" as usize, 7) ||
    stdSliceEq(p, len, "assert" as usize, 6) || stdSliceEq(p, len, "terminate" as usize, 9) ||
    stdSliceEq(p, len, "inStream" as usize, 8) || stdSliceEq(p, len, "actualStream" as usize, 12) ||
    stdSliceEq(p, len, "cardinality" as usize, 11) || stdSliceEq(p, len, "Integer" as usize, 7) ||
    stdSliceEq(p, len, "integer" as usize, 7) || stdSliceEq(p, len, "Real" as usize, 4) ||
    stdSliceEq(p, len, "Boolean" as usize, 7) || stdSliceEq(p, len, "String" as usize, 6) ||
    stdSliceEq(p, len, "sum" as usize, 3) || stdSliceEq(p, len, "product" as usize, 7) ||
    stdSliceEq(p, len, "array" as usize, 5) || stdSliceEq(p, len, "scalar" as usize, 6) || stdSliceEq(p, len, "ndims" as usize, 5) ||
    stdSliceEq(p, len, "size" as usize, 4) || stdSliceEq(p, len, "zeros" as usize, 5) ||
    stdSliceEq(p, len, "ones" as usize, 4) || stdSliceEq(p, len, "fill" as usize, 4) ||
    stdSliceEq(p, len, "linspace" as usize, 8) || stdSliceEq(p, len, "identity" as usize, 8) ||
    stdSliceEq(p, len, "diagonal" as usize, 8) || stdSliceEq(p, len, "transpose" as usize, 9) ||
    stdSliceEq(p, len, "cross" as usize, 5) || stdSliceEq(p, len, "cat" as usize, 3) ||
    stdSliceEq(p, len, "Clock" as usize, 5) || stdSliceEq(p, len, "previous" as usize, 8) ||
    stdSliceEq(p, len, "interval" as usize, 8) || stdSliceEq(p, len, "hold" as usize, 4) ||
    stdSliceEq(p, len, "noClock" as usize, 7) || stdSliceEq(p, len, "firstTick" as usize, 9) ||
    stdSliceEq(p, len, "subSample" as usize, 9) || stdSliceEq(p, len, "superSample" as usize, 11) ||
    stdSliceEq(p, len, "shiftSample" as usize, 11) || stdSliceEq(p, len, "backSample" as usize, 10) ||
    stdSliceEq(p, len, "activeState" as usize, 11) || stdSliceEq(p, len, "Connections.root" as usize, 16) ||
    stdSliceEq(p, len, "Connections.potentialRoot" as usize, 25) || stdSliceEq(p, len, "Connections.branch" as usize, 18) ||
    stdSliceEq(p, len, "Connections.isRoot" as usize, 18) || stdSliceEq(p, len, "print" as usize, 5) ||
    stdSliceEq(p, len, ".print" as usize, 6) || stdSliceEq(p, len, "vector" as usize, 6) ||
    stdSliceEq(p, len, "matrix" as usize, 6) || stdSliceEq(p, len, "promote" as usize, 7) ||
    stdSliceEq(p, len, "symmetric" as usize, 9) || stdSliceEq(p, len, "skew" as usize, 4) ||
    stdSliceEq(p, len, "outerProduct" as usize, 12)
  );
}

function collectCallArgsEx(
  arena: CstArena,
  argContainerId: CstId,
  outVals: ptr<CstId>,
  outNames: ptr<CstId>,
  maxArgs: i32
): i32 {
  if (argContainerId < 0 || maxArgs <= 0) return 0;
  let arenaPtr: usize = arena as usize;
  let cnt: i32 = 0;
  let cn: CstNode = cstNode(arena, argContainerId);
  let ch: CstId = cn.firstChild;
  while (ch >= 0 && cnt < maxArgs) {
    let c: CstNode = cstNode(arena, ch);
    if (c.firstChild >= 0) {
      if (c.kind == CST_R_FUNCTION_ARGUMENT || c.kind == CST_R_EXPRESSION || c.kind == CST_R_FUNCTION_PARTIAL_APPLICATION) {
        outNames[cnt] = CST_NONE;
        outVals[cnt] = ch;
        cnt += 1;
      } else if (c.kind == CST_R_NAMED_ARGUMENT) {
        let nm: CstId = cstField_name(arenaPtr, ch);
        if (nm < 0) nm = moFindChildTok(arena, ch, LEX_IDENT);
        let val: CstId = cstField_value(arenaPtr, ch);
        if (val < 0) val = moFindChildRule(arena, ch, CST_R_FUNCTION_ARGUMENT);
        outNames[cnt] = nm;
        outVals[cnt] = val;
        cnt += 1;
      } else if (c.kind == CST_R_NAMED_ARGUMENTS) {
        let nc: CstId = c.firstChild;
        while (nc >= 0 && cnt < maxArgs) {
          if (moIsRule(arena, nc, CST_R_NAMED_ARGUMENT)) {
            let nm: CstId = cstField_name(arenaPtr, nc);
            if (nm < 0) nm = moFindChildTok(arena, nc, LEX_IDENT);
            let val: CstId = cstField_value(arenaPtr, nc);
            if (val < 0) val = moFindChildRule(arena, nc, CST_R_FUNCTION_ARGUMENT);
            outNames[cnt] = nm;
            outVals[cnt] = val;
            cnt += 1;
          }
          nc = cstNode(arena, nc).nextSibling;
        }
      }
    }
    ch = c.nextSibling;
  }
  return cnt;
}

function pushLoopScope(tbl: MoClassTable, loopScope: usize, idxNodeId: CstId): NameId {
  let arena: CstArena = tbl.arena;
  if (!moIsRule(arena, idxNodeId, CST_R_FOR_INDEX)) return NAME_NONE;
  let idNode: CstId = cstField_name(arena as usize, idxNodeId);
  if (idNode < 0) idNode = moFindChildTok(arena, idxNodeId, LEX_IDENT);
  if (idNode < 0) return NAME_NONE;
  let id: NameId = stringInternerIntern(tbl.internerPtr, cstTextPtr(arena, idNode), cstTextLen(arena, idNode));
  let prev: i64 = hashMapU64Get(loopScope, id as u64, 0i64);
  hashMapU64Set(loopScope, id as u64, prev + 1);
  return id;
}

function popLoopScope(loopScope: usize, id: NameId): void {
  if (id < 0) return;
  let prev: i64 = hashMapU64Get(loopScope, id as u64, 0i64);
  if (prev > 0) hashMapU64Set(loopScope, id as u64, prev - 1);
}

function lintCallArgsM3006(
  tbl: MoClassTable,
  scopeClsId: ClassId,
  cp: usize,
  cl: i32,
  argCont: CstId,
  loopScope: usize,
  diagBufPtr: usize
): i32 {
  let arena: CstArena = tbl.arena;
  if (argCont < 0) return 0;
  let mark: usize = scratchMark();
  defer scratchReset(mark);
  let errs: i32 = 0;

  let argVals: ptr<CstId> = scratchAlloc(64 * 4) as ptr<CstId>;
  let argNames: ptr<CstId> = scratchAlloc(64 * 4) as ptr<CstId>;
  let argCnt: i32 = collectCallArgsEx(arena, argCont, argVals, argNames, 64);
  if (argCnt <= 0) return 0;
  let a0Id: CstId = argVals[0];
  let a1Id: CstId = argVals[1] if argCnt > 1 else CST_NONE;
  if (a0Id < 0) return 0;

  // Builtin 1-arg / 2-arg numeric math functions
  let is1Num: bool =
    stdSliceEq(cp, cl, "sin" as usize, 3) || stdSliceEq(cp, cl, "cos" as usize, 3) ||
    stdSliceEq(cp, cl, "tan" as usize, 3) || stdSliceEq(cp, cl, "asin" as usize, 4) ||
    stdSliceEq(cp, cl, "acos" as usize, 4) || stdSliceEq(cp, cl, "atan" as usize, 4) ||
    stdSliceEq(cp, cl, "sinh" as usize, 4) || stdSliceEq(cp, cl, "cosh" as usize, 4) ||
    stdSliceEq(cp, cl, "tanh" as usize, 4) || stdSliceEq(cp, cl, "exp" as usize, 3) ||
    stdSliceEq(cp, cl, "log" as usize, 3) || stdSliceEq(cp, cl, "sqrt" as usize, 4) ||
    stdSliceEq(cp, cl, "abs" as usize, 3) || stdSliceEq(cp, cl, "sign" as usize, 4) ||
    stdSliceEq(cp, cl, "floor" as usize, 5) || stdSliceEq(cp, cl, "ceil" as usize, 4) ||
    stdSliceEq(cp, cl, "integer" as usize, 7);
  let is2Num: bool =
    stdSliceEq(cp, cl, "atan2" as usize, 5) || stdSliceEq(cp, cl, "mod" as usize, 3) ||
    stdSliceEq(cp, cl, "rem" as usize, 3) || stdSliceEq(cp, cl, "div" as usize, 3);

  if (stdSliceEq(cp, cl, "der" as usize, 3)) {
    let a0Ty: i32 = inferExprSemType(tbl, scopeClsId, a0Id, loopScope, 0 as ptr<ClassId>);
    if (a0Ty != TY_UNKNOWN && a0Ty != TY_REAL) {
      let a0n: CstNode = cstNode(arena, a0Id);
      diagBufEmit(diagBufPtr, 3006, a0n.start, a0n.end, "Argument to der has illegal type, must be a subtype of Real." as usize, 59);
      errs += 1;
    }
    scratchReset(mark);
    return errs;
  }

  if (stdSliceEq(cp, cl, "delay" as usize, 5)) {
    if (argCnt == 2 && a1Id >= 0) {
      if (!exprIsParamOrConst(tbl, scopeClsId, a1Id, loopScope)) {
        let a1n: CstNode = cstNode(arena, a1Id);
        diagBufEmit(diagBufPtr, 3006, a1n.start, a1n.end, "Function argument delayTime in call to delay has non-parameter variability." as usize, 76);
        errs += 1;
      }
    } else if (argCnt >= 3 && argVals[2] >= 0) {
      if (!exprIsParamOrConst(tbl, scopeClsId, argVals[2], loopScope)) {
        let a2n: CstNode = cstNode(arena, argVals[2]);
        diagBufEmit(diagBufPtr, 3006, a2n.start, a2n.end, "Function argument delayMax in call to delay has non-parameter variability." as usize, 75);
        errs += 1;
      }
    }
    scratchReset(mark);
    return errs;
  }

  if (stdSliceEq(cp, cl, "inStream" as usize, 8) || stdSliceEq(cp, cl, "actualStream" as usize, 12)) {
    let au: CstId = moUnwrapExpr(arena, a0Id);
    if (au >= 0 && (moIsRule(arena, au, CST_R_COMPONENT_REFERENCE) || moIsTok(arena, au, LEX_IDENT))) {
      let dotted: StrSlice = buildCompRefDottedName(arena, au) if compRefHasSubscripts(arena, au) else strSlice(cstTextPtr(arena, au), cstTextLen(arena, au));
      let flBox: ptr<CompFlags> = scratchAlloc(4) as ptr<CompFlags>;
      let resC: ClassId = resolveDottedVarInScopeFull(
        tbl, scopeClsId, dotted.ptr, dotted.len, loopScope,
        0 as ptr<i32>, 0 as ptr<ClassId>, 0 as ptr<i32>, 0 as ptr<ClassId>, flBox
      );
      if (resC != CLASS_NONE && resC != CLS_SKIP && (flBox[0] & MO_PFX_STREAM) == 0) {
        let a0n: CstNode = cstNode(arena, a0Id);
        diagBufEmit(diagBufPtr, 3006, a0n.start, a0n.end, "Operand to operator 'inStream' is not a stream variable." as usize, 54);
        errs += 1;
      } else if (compRefHasSubscripts(arena, au)) {
        let segCh: CstId = cstFirstChild(arena, au);
        while (segCh >= 0) {
          if (moIsRule(arena, segCh, CST_R_COMP_REF_SEG)) {
            let dimsId: CstId = moFindChildRule(arena, segCh, CST_R_ARRAY_SUBSCRIPTS);
            if (dimsId >= 0) {
              let subId: CstId = cstFirstChild(arena, dimsId);
              while (subId >= 0) {
                if (moIsRule(arena, subId, CST_R_SUBSCRIPT)) {
                  let subExpr: CstId = moFindChildRule(arena, subId, CST_R_EXPRESSION);
                  if (subExpr >= 0 && !exprIsParamOrConst(tbl, scopeClsId, subExpr, loopScope)) {
                    let a0n: CstNode = cstNode(arena, a0Id);
                    errs += emitDiagUniqueCstr(diagBufPtr, 3006, a0n.start, a0n.end, "Connector has non-parameter subscript." as ptr<u8>);
                  }
                }
                subId = cstNextSibling(arena, subId);
              }
            }
          }
          segCh = cstNextSibling(arena, segCh);
        }
      }
    } else if (a0Id >= 0) {
      let a0n: CstNode = cstNode(arena, a0Id);
      diagBufEmit(diagBufPtr, 3006, a0n.start, a0n.end, "Operand to operator 'actualStream' is not a stream variable." as usize, 58);
      errs += 1;
    }
    scratchReset(mark);
    return errs;
  }

  if (stdSliceEq(cp, cl, "size" as usize, 4)) {
    if (moFindChildRule(arena, argCont, CST_R_FOR_INDICES) < 0) {
      let isEnumArg: bool = false;
      let vu: CstId = moUnwrapExpr(arena, a0Id);
      if (vu >= 0 && moIsRule(arena, vu, CST_R_COMPONENT_REFERENCE) && !compRefHasSubscripts(arena, vu)) {
        let eCls: ClassId = moLookupClass(tbl, scopeClsId, cstTextPtr(arena, vu), cstTextLen(arena, vu));
        if (eCls >= 0 && moIsEnumClass(tbl, eCls)) isEnumArg = true;
      }
      if (!isEnumArg) {
        let r0: i32 = exprArrayRankHint(tbl, scopeClsId, a0Id);
        if (r0 == 0) {
          let a0n: CstNode = cstNode(arena, a0Id);
          diagBufEmit(diagBufPtr, 3006, a0n.start, a0n.end, "The first argument of size must be an array expression." as usize, 53);
          errs += 1;
        } else if (r0 > 0 && argCnt >= 2 && a1Id >= 0) {
          let au1: CstId = moUnwrapExpr(arena, a1Id);
          if (au1 >= 0) {
            let a1n: CstNode = cstNode(arena, au1);
            let idxVal: i32 = parseIntLit(arena.srcPtr, a1n.start, a1n.end);
            if (idxVal >= 0 && (idxVal < 1 || idxVal > r0)) {
              diagBufEmit(diagBufPtr, 3006, a1n.start, a1n.end, "Invalid index in call to size." as usize, 30);
              errs += 1;
            }
          }
        }
      }
    }
    scratchReset(mark);
    return errs;
  }

  if (stdSliceEq(cp, cl, "sum" as usize, 3) || stdSliceEq(cp, cl, "product" as usize, 7)) {
    if (moFindChildRule(arena, argCont, CST_R_FOR_INDICES) < 0 && argCnt == 1) {
      let r0: i32 = exprArrayRankHint(tbl, scopeClsId, a0Id);
      if (r0 == 0) {
        let a0n: CstNode = cstNode(arena, a0Id);
        diagBufEmit(diagBufPtr, 3006, a0n.start, a0n.end, "Argument is required to be of array type." as usize, 41);
        errs += 1;
      }
    }
    scratchReset(mark);
    return errs;
  }

  if (is1Num || is2Num) {
    let a0Ty: i32 = inferExprSemType(tbl, scopeClsId, a0Id, loopScope, 0 as ptr<ClassId>);
    if (a0Ty != TY_UNKNOWN && a0Ty != TY_REAL && a0Ty != TY_INT) {
      let a0n: CstNode = cstNode(arena, a0Id);
      diagBufEmit(diagBufPtr, 3006, a0n.start, a0n.end, "Function argument type mismatch." as usize, 32);
      errs += 1;
    }
    if (is2Num && a1Id >= 0) {
      let a1Ty: i32 = inferExprSemType(tbl, scopeClsId, a1Id, loopScope, 0 as ptr<ClassId>);
      if (a1Ty != TY_UNKNOWN && a1Ty != TY_REAL && a1Ty != TY_INT) {
        let a1n: CstNode = cstNode(arena, a1Id);
        diagBufEmit(diagBufPtr, 3006, a1n.start, a1n.end, "Function argument type mismatch." as usize, 32);
        errs += 1;
      }
    }
    return errs;
  }

  if (stdSliceEq(cp, cl, "assert" as usize, 6)) {
    let a0Ty: i32 = inferExprSemType(tbl, scopeClsId, a0Id, loopScope, 0 as ptr<ClassId>);
    if (a0Ty != TY_UNKNOWN && a0Ty != TY_BOOL) {
      let a0n: CstNode = cstNode(arena, a0Id);
      diagBufEmit(diagBufPtr, 3006, a0n.start, a0n.end, "Function argument type mismatch." as usize, 32);
      errs += 1;
    }
    if (a1Id >= 0) {
      let a1Ty: i32 = inferExprSemType(tbl, scopeClsId, a1Id, loopScope, 0 as ptr<ClassId>);
      if (a1Ty != TY_UNKNOWN && a1Ty != TY_STRING) {
        let a1n: CstNode = cstNode(arena, a1Id);
        diagBufEmit(diagBufPtr, 3006, a1n.start, a1n.end, "Function argument type mismatch." as usize, 32);
        errs += 1;
      }
    }
    return errs;
  }

  if (stdSliceEq(cp, cl, "terminate" as usize, 9)) {
    let a0Ty: i32 = inferExprSemType(tbl, scopeClsId, a0Id, loopScope, 0 as ptr<ClassId>);
    if (a0Ty != TY_UNKNOWN && a0Ty != TY_STRING) {
      let a0n: CstNode = cstNode(arena, a0Id);
      diagBufEmit(diagBufPtr, 3006, a0n.start, a0n.end, "Function argument type mismatch." as usize, 32);
      errs += 1;
    }
    return errs;
  }

  if (stdSliceEq(cp, cl, "fill" as usize, 4)) {
    for (let ai: i32 = 1; ai < argCnt; ai += 1) {
      if (argVals[ai] >= 0) {
        let aTy: i32 = inferExprSemType(tbl, scopeClsId, argVals[ai], loopScope, 0 as ptr<ClassId>);
        if (aTy != TY_UNKNOWN && aTy != TY_INT) {
          let an: CstNode = cstNode(arena, argVals[ai]);
          diagBufEmit(diagBufPtr, 3006, an.start, an.end, "Function argument type mismatch." as usize, 32);
          errs += 1;
        }
      }
    }
    return errs;
  }

  if (stdSliceEq(cp, cl, "zeros" as usize, 5) || stdSliceEq(cp, cl, "ones" as usize, 4) || stdSliceEq(cp, cl, "identity" as usize, 8)) {
    if (stdSliceEq(cp, cl, "identity" as usize, 8) && argCnt != 1) {
      let cn: CstNode = cstNode(arena, argCont);
      diagBufEmit(diagBufPtr, 3006, cn.start, cn.end, "Wrong number of arguments to identity." as usize, 38);
      errs += 1;
    }
    for (let ai: i32 = 0; ai < argCnt; ai += 1) {
      if (argVals[ai] >= 0) {
        let aTy: i32 = inferExprSemType(tbl, scopeClsId, argVals[ai], loopScope, 0 as ptr<ClassId>);
        if (aTy != TY_UNKNOWN && aTy != TY_INT) {
          let an: CstNode = cstNode(arena, argVals[ai]);
          diagBufEmit(diagBufPtr, 3006, an.start, an.end, "Function argument type mismatch." as usize, 32);
          errs += 1;
        }
      }
    }
    return errs;
  }

  if (isBuiltinFnName(cp, cl)) return 0;

  let fnCls: ClassId = moLookupClass(tbl, scopeClsId, cp, cl);
  if (fnCls < 0) return 0;
  fnCls = moResolveClassAlias(tbl, fnCls);
  if (!moIsFunctionClass(tbl, fnCls)) return 0;

  // Collect input parameters of user function
  let fce: MoClassEntry = moClassEntry(tbl, fnCls);
  if ((fce as usize) == 0) return 0;
  let sec: ClassSections = moCollectClassSections(arena, fce.cstNodeId, 64);
  let inTys: ptr<i32> = scratchAlloc(16 * 4) as ptr<i32>;
  let inClss: ptr<ClassId> = scratchAlloc(16 * 4) as ptr<ClassId>;
  let inFlags: ptr<CompFlags> = scratchAlloc(16 * 4) as ptr<CompFlags>;
  let inRanks: ptr<i32> = scratchAlloc(16 * 4) as ptr<i32>;
  let inNamePtrs: ptr<usize> = scratchAlloc(16 * 8) as ptr<usize>;
  let inNameLens: ptr<i32> = scratchAlloc(16 * 4) as ptr<i32>;
  let pBox: ptr<ClassId> = scratchAlloc(4) as ptr<ClassId>;
  let inCnt: i32 = 0;

  for (let si: i32 = 0; si < sec.elCount && inCnt < 16; si += 1) {
    let elemId: CstId = cstFirstChild(arena, sec.elLists[si]);
    while (elemId >= 0 && inCnt < 16) {
      if (moIsRule(arena, elemId, CST_R_ELEMENT)) {
        let ccId: CstId = moFindChildRule(arena, elemId, CST_R_COMPONENT_CLAUSE);
        let cFlags: CompFlags = moCompClauseFlags(arena, ccId, elemId, sec.elProt[si]) if ccId >= 0 else 0;
        if (ccId >= 0 && (cFlags & MO_PFX_INPUT) != 0) {
          let tId: CstId = moCompClauseType(arena, ccId);
          let cListId: CstId = moFindChildRule(arena, ccId, CST_R_COMPONENT_LIST);
          if (tId >= 0 && cListId >= 0) {
            let tp: usize = cstTextPtr(arena, tId);
            let tl: i32 = cstTextLen(arena, tId);
            let pTy: i32 = TY_UNKNOWN;
            let pCls: ClassId = CLASS_NONE;
            if (isBuiltinMoType(tp, tl)) {
              pTy = builtinNameToSemTy(tp, tl);
            } else {
              let pc: ClassId = moLookupClass(tbl, fnCls, tp, tl);
              pTy = classToSemTy(tbl, pc, pBox);
              pCls = pBox[0];
            }
            let cdId: CstId = cstFirstChild(arena, cListId);
            while (cdId >= 0 && inCnt < 16) {
              if (moIsRule(arena, cdId, CST_R_COMPONENT_DECLARATION)) {
                let nId: CstId = moDeclNameNode(arena, cdId);
                if (nId >= 0) {
                  inTys[inCnt] = pTy;
                  inClss[inCnt] = pCls;
                  inFlags[inCnt] = cFlags;
                  inRanks[inCnt] = countCompDimsTotal(arena, ccId, cdId);
                  inNamePtrs[inCnt] = cstTextPtr(arena, nId);
                  inNameLens[inCnt] = cstTextLen(arena, nId);
                  inCnt += 1;
                }
              }
              cdId = cstNextSibling(arena, cdId);
            }
          }
        }
      }
      elemId = cstNextSibling(arena, elemId);
    }
  }

  let aClsBox: ptr<ClassId> = scratchAlloc(4) as ptr<ClassId>;
  let posIdx: i32 = 0;
  for (let ai: i32 = 0; ai < argCnt; ai += 1) {
    let valId: CstId = argVals[ai];
    if (valId < 0) continue;
    let nameId: CstId = argNames[ai];
    let matchIdx: i32 = -1;
    if (nameId < 0) {
      matchIdx = posIdx;
      posIdx += 1;
    } else {
      let kp: usize = cstTextPtr(arena, nameId);
      let kl: i32 = cstTextLen(arena, nameId);
      for (let pi: i32 = 0; pi < inCnt; pi += 1) {
        if (stdSliceEq(kp, kl, inNamePtrs[pi], inNameLens[pi])) {
          matchIdx = pi;
          break;
        }
      }
    }
    if (matchIdx >= 0 && matchIdx < inCnt) {
      let aTy: i32 = inferExprSemType(tbl, scopeClsId, valId, loopScope, aClsBox);
      let compat: bool = typesAreCompatible(tbl, inTys[matchIdx], inClss[matchIdx], aTy, aClsBox[0], false);
      if (!compat && inTys[matchIdx] == aTy && (aTy == TY_RECORD || aTy == TY_CLASS) &&
          inClss[matchIdx] >= 0 && aClsBox[0] >= 0 && classIsSubtypeOf(tbl, aClsBox[0], inClss[matchIdx], 0)) {
        compat = true;
      }
      if (!compat) {
        let vn: CstNode = cstNode(arena, valId);
        diagBufEmit(diagBufPtr, 3006, vn.start, vn.end, "Function argument type mismatch." as usize, 32);
        errs += 1;
      }
      if ((inFlags[matchIdx] & MO_PFX_CONST) != 0 && !exprIsConst(tbl, scopeClsId, valId, loopScope)) {
        let vn: CstNode = cstNode(arena, valId);
        diagBufEmit(diagBufPtr, 3006, vn.start, vn.end, "Function argument has non-constant variability." as usize, 45);
        errs += 1;
      }
    }
  }
  return errs;
}

function parseIntLit(srcPtr: usize, start: i32, end: i32): i32 {
  if (end <= start) return -1;
  let v: i32 = 0;
  for (let i: i32 = start; i < end; i += 1) {
    let c: i32 = load<u8>(srcPtr + (i as usize)) as i32;
    if (c >= 48 && c <= 57) v = v * 10 + (c - 48);
    else return -1;
  }
  return v;
}

function countArrayArgExprs(arena: CstArena, aaId: CstId): i32 {
  if (aaId < 0) return 0;
  let cnt: i32 = 0;
  let ch: CstId = cstFirstChild(arena, aaId);
  while (ch >= 0) {
    if (moIsRule(arena, ch, CST_R_EXPRESSION)) cnt += 1;
    ch = cstNextSibling(arena, ch);
  }
  return cnt;
}

function checkArrayLiteralDims(arena: CstArena, ccId: CstId, cdId: CstId, rawExprId: CstId): bool {
  if (cdId < 0 || rawExprId < 0) return true;
  let exprId: CstId = moUnwrapExpr(arena, rawExprId);
  if (exprId < 0 || !moIsRule(arena, exprId, CST_R_PRIMARY)) return true;
  let fc: CstId = cstFirstChild(arena, exprId);
  let dimsId: CstId = findCompDimsNode(arena, ccId, cdId);
  if (dimsId < 0) return true;
  let declRank: i32 = countCompDimsTotal(arena, ccId, cdId);

  if (moIsTok(arena, fc, TOK_LBRACK)) {
    if (declRank >= 0 && declRank != 2) return false;
    let mrId: CstId = moFindChildRule(arena, exprId, CST_R_MATRIX_ROWS);
    if (mrId < 0) return true;
    let d0Sub: CstId = moFindChildRule(arena, dimsId, CST_R_SUBSCRIPT);
    if (d0Sub >= 0) {
      let d0Expr: CstId = moFindChildRule(arena, d0Sub, CST_R_EXPRESSION);
      if (d0Expr >= 0) {
        d0Expr = moUnwrapExpr(arena, d0Expr);
        if (moIsTok(arena, d0Expr, LEX_INT)) {
          let d0n: CstNode = cstNode(arena, d0Expr);
          let d0Val: i32 = parseIntLit(arena.srcPtr, d0n.start, d0n.end);
          let rowCnt: i32 = 0;
          let rCh: CstId = cstFirstChild(arena, mrId);
          while (rCh >= 0) {
            if (moIsRule(arena, rCh, CST_R_EXPRESSION_LIST)) rowCnt += 1;
            rCh = cstNextSibling(arena, rCh);
          }
          if (d0Val >= 0 && rowCnt != d0Val) return false;
        }
      }
    }
    return true;
  }

  if (!moIsTok(arena, fc, TOK_LBRACE)) return true;
  let aaId: CstId = moFindChildRule(arena, exprId, CST_R_ARRAY_ARGUMENTS);
  if (aaId < 0) return true;
  if (moFindChildRule(arena, aaId, CST_R_FOR_INDICES) >= 0) return true;

  let d0Sub: CstId = moFindChildRule(arena, dimsId, CST_R_SUBSCRIPT);
  if (d0Sub < 0) return true;
  let d0Expr: CstId = moFindChildRule(arena, d0Sub, CST_R_EXPRESSION);
  if (d0Expr < 0) return true;
  d0Expr = moUnwrapExpr(arena, d0Expr);
  if (!moIsTok(arena, d0Expr, LEX_INT)) return true;
  let d0n: CstNode = cstNode(arena, d0Expr);
  let d0Val: i32 = parseIntLit(arena.srcPtr, d0n.start, d0n.end);
  if (d0Val < 0) return true;

  let rowCnt: i32 = countArrayArgExprs(arena, aaId);
  if (rowCnt != d0Val) return false;

  let d1Sub: CstId = cstNextSibling(arena, d0Sub);
  while (d1Sub >= 0 && !moIsRule(arena, d1Sub, CST_R_SUBSCRIPT)) {
    d1Sub = cstNextSibling(arena, d1Sub);
  }
  if (d1Sub >= 0) {
    let d1Expr: CstId = moFindChildRule(arena, d1Sub, CST_R_EXPRESSION);
    if (d1Expr >= 0) {
      d1Expr = moUnwrapExpr(arena, d1Expr);
      if (moIsTok(arena, d1Expr, LEX_INT)) {
        let d1n: CstNode = cstNode(arena, d1Expr);
        let d1Val: i32 = parseIntLit(arena.srcPtr, d1n.start, d1n.end);
        if (d1Val >= 0) {
          let rCh: CstId = cstFirstChild(arena, aaId);
          while (rCh >= 0) {
            if (moIsRule(arena, rCh, CST_R_EXPRESSION)) {
              let ru: CstId = moUnwrapExpr(arena, rCh);
              if (moIsRule(arena, ru, CST_R_PRIMARY) && moIsTok(arena, cstFirstChild(arena, ru), TOK_LBRACE)) {
                let subAa: CstId = moFindChildRule(arena, ru, CST_R_ARRAY_ARGUMENTS);
                if (subAa >= 0 && countArrayArgExprs(arena, subAa) != d1Val) return false;
              }
            }
            rCh = cstNextSibling(arena, rCh);
          }
        }
      }
    }
  }
  return true;
}

function combineBinArrayRank(opK: TokKind, r0: i32, r1: i32): i32 {
  if (opK == TOK_LT || opK == TOK_GT || opK == GLR_OP_LE || opK == GLR_OP_GE || opK == GLR_OP_EQEQ || opK == GLR_OP_NEQ || opK == TOK_KW_AND || opK == TOK_KW_OR) {
    return -1;
  }
  if (r0 == 0 && r1 == 0) return 0;
  if (r0 > 0 && r1 == 0 && (opK == TOK_STAR || opK == TOK_SLASH)) return r0;
  if (r0 == 0 && r1 > 0 && opK == TOK_STAR) return r1;
  if (r0 > 0 && r1 == r0 && (opK == TOK_PLUS || opK == TOK_MINUS)) return r0;
  return -1;
}

function exprArrayRankHint(tbl: MoClassTable, scopeClsId: ClassId, rawExprId: CstId): i32 {
  if (rawExprId < 0) return -1;
  let arena: CstArena = tbl.arena;
  let exprId: CstId = moUnwrapExpr(arena, rawExprId);
  if (exprId < 0) return -1;
  let n: CstNode = cstNode(arena, exprId);

  if (n.firstChild < 0) {
    if (n.end <= n.start) return -1;
    let tk: TokKind = n.kind;
    if (tk == LEX_INT || tk == LEX_FLOAT || tk == LEX_STR || tk == TOK_KW_TRUE || tk == TOK_KW_FALSE || tk == TOK_KW_TIME || tk == TOK_KW_END) {
      return 0;
    }
    return -1;
  }

  let k: RuleKind = n.kind;

  if (k == CST_R_TRAILING_DOT_FLOAT) return 0;

  if (k == CST_R_COMPONENT_REFERENCE) {
    let p: usize = arena.srcPtr + (n.start as usize);
    let len: i32 = n.end - n.start;
    if (stdSliceEq(p, len, "time" as usize, 4) || stdSliceEq(p, len, "end" as usize, 3)) return 0;
    let mark: usize = scratchMark();
    defer scratchReset(mark);
    let dotted: StrSlice = buildCompRefDottedName(arena, exprId) if compRefHasSubscripts(arena, exprId) else strSlice(p, len);
    for (let i: i32 = 0; i < dotted.len; i += 1) {
      if ((load<u8>(dotted.ptr + (i as usize)) as i32) == 46) return -1;
    }
    let ccBox: ptr<CstId> = scratchAlloc(4) as ptr<CstId>;
    ccBox[0] = CST_NONE;
    let cdId: CstId = findCompDeclNodeInClass(tbl, scopeClsId, dotted.ptr, dotted.len, ccBox, 0);
    if (cdId < 0 || ccBox[0] < 0) return -1;
    let tId: CstId = moCompClauseType(arena, ccBox[0]);
    if (tId < 0) return -1;
    if (!isBuiltinMoType(cstTextPtr(arena, tId), cstTextLen(arena, tId))) return -1;
    let declRank: i32 = countCompDimsTotal(arena, ccBox[0], cdId);
    if (!compRefHasSubscripts(arena, exprId)) return declRank;
    // Subtract scalar subscripts from declRank; abort if any slice/vector subscript (`:`, `a:b`, `{...}`)
    let segCh: CstId = cstFirstChild(arena, exprId);
    let scalarSubs: i32 = 0;
    while (segCh >= 0) {
      if (moIsRule(arena, segCh, CST_R_COMP_REF_SEG)) {
        let dimsId: CstId = moFindChildRule(arena, segCh, CST_R_ARRAY_SUBSCRIPTS);
        if (dimsId >= 0) {
          let subId: CstId = cstFirstChild(arena, dimsId);
          while (subId >= 0) {
            if (moIsRule(arena, subId, CST_R_SUBSCRIPT)) {
              if (moHasChildTok(arena, subId, TOK_COLON)) return -1;
              let subExpr: CstId = moFindChildRule(arena, subId, CST_R_EXPRESSION);
              if (subExpr >= 0 && exprArrayRankHint(tbl, scopeClsId, subExpr) != 0) return -1;
              scalarSubs += 1;
            }
            subId = cstNextSibling(arena, subId);
          }
        }
      }
      segCh = cstNextSibling(arena, segCh);
    }
    let rem: i32 = declRank - scalarSubs;
    return rem if rem >= 0 else 0;
  }

  if (k == CST_R_SIMPLE_EXPRESSION) return 1; // Range a:b or a:b:c
  if (k == CST_R_POSTFIX_EXPR) return exprArrayRankHint(tbl, scopeClsId, n.firstChild);
  if (k == CST_R_LOGICAL_EXPR || k == CST_R_LOGICAL_TERM || k == CST_R_LOGICAL_FACTOR || k == CST_R_RELATION) return -1;

  if (k == CST_R_ARITHMETIC_EXPR) {
    let ch: CstId = n.firstChild;
    if (ch < 0) return -1;
    if (moIsRule(arena, ch, CST_R_ADD_OP)) {
      ch = cstNextSibling(arena, ch);
    }
    if (ch < 0) return -1;
    let curRank: i32 = exprArrayRankHint(tbl, scopeClsId, ch);
    let opNode: CstId = cstNextSibling(arena, ch);
    while (opNode >= 0) {
      let rhsNode: CstId = cstNextSibling(arena, opNode);
      if (rhsNode < 0) break;
      let opK: TokKind = moFirstLeafKind(arena, opNode);
      let rRank: i32 = exprArrayRankHint(tbl, scopeClsId, rhsNode);
      curRank = combineBinArrayRank(opK, curRank, rRank);
      opNode = cstNextSibling(arena, rhsNode);
    }
    return curRank;
  }

  if (k == CST_R_TERM || k == CST_R_FACTOR) {
    let ch: CstId = n.firstChild;
    if (ch < 0) return -1;
    let curRank: i32 = exprArrayRankHint(tbl, scopeClsId, ch);
    let opNode: CstId = cstNextSibling(arena, ch);
    while (opNode >= 0) {
      let rhsNode: CstId = cstNextSibling(arena, opNode);
      if (rhsNode < 0) break;
      let opK: TokKind = moFirstLeafKind(arena, opNode);
      let rRank: i32 = exprArrayRankHint(tbl, scopeClsId, rhsNode);
      curRank = combineBinArrayRank(opK, curRank, rRank);
      opNode = cstNextSibling(arena, rhsNode);
    }
    return curRank;
  }

  if (k == CST_R_PRIMARY) {
    let ci: CallInfo = moCallExtract(arena, exprId);
    if (ci.isCall && ci.callee >= 0 && ci.argCont >= 0) {
      let cp: usize = cstTextPtr(arena, ci.callee);
      let cl: i32 = cstTextLen(arena, ci.callee);
      let mark: usize = scratchMark();
      defer scratchReset(mark);
      let vals: ptr<CstId> = scratchAlloc(16 * 4) as ptr<CstId>;
      let names: ptr<CstId> = scratchAlloc(16 * 4) as ptr<CstId>;
      let cnt: i32 = collectCallArgsEx(arena, ci.argCont, vals, names, 16);
      if (stdSliceEq(cp, cl, "fill" as usize, 4) && cnt >= 2) {
        let baseR: i32 = exprArrayRankHint(tbl, scopeClsId, vals[0]);
        return (baseR if baseR >= 0 else 0) + (cnt - 1);
      }
      if ((stdSliceEq(cp, cl, "zeros" as usize, 5) || stdSliceEq(cp, cl, "ones" as usize, 4)) && cnt >= 1) {
        return cnt;
      }
      if (stdSliceEq(cp, cl, "identity" as usize, 8) && cnt >= 1) return 2;
      if (stdSliceEq(cp, cl, "diagonal" as usize, 8) && cnt >= 1) return 2;
      if (stdSliceEq(cp, cl, "vector" as usize, 6) && cnt >= 1) return 1;
      if (stdSliceEq(cp, cl, "matrix" as usize, 6) && cnt >= 1) return 2;
    }
    let fc: CstId = n.firstChild;
    if (moIsTok(arena, fc, TOK_LBRACE)) {
      let aaId: CstId = moFindChildRule(arena, exprId, CST_R_ARRAY_ARGUMENTS);
      if (aaId < 0) return 1;
      if (moFindChildRule(arena, aaId, CST_R_FOR_INDICES) >= 0) return 1;
      let firstElem: CstId = moFindChildRule(arena, aaId, CST_R_EXPRESSION);
      if (firstElem < 0) return 1;
      let subRank: i32 = exprArrayRankHint(tbl, scopeClsId, firstElem);
      return (subRank + 1) if subRank >= 0 else 1;
    }
    if (moIsTok(arena, fc, TOK_LBRACK)) return 2;
    if (moIsTok(arena, fc, TOK_LPAREN)) {
      if (moFindChildRule(arena, exprId, CST_R_ARRAY_SUBSCRIPTS) < 0 &&
          moFindChildTok(arena, exprId, TOK_DOT) < 0) {
        let oelId: CstId = moFindChildRule(arena, exprId, CST_R_OUTPUT_EXPRESSION_LIST);
        if (oelId >= 0) {
          let optCnt: i32 = 0;
          let firstOpt: CstId = CST_NONE;
          let ch: CstId = cstFirstChild(arena, oelId);
          while (ch >= 0) {
            if (isOptExprNode(arena, ch)) {
              if (optCnt == 0) firstOpt = ch;
              optCnt += 1;
            }
            ch = cstNextSibling(arena, ch);
          }
          if (optCnt == 1 && firstOpt >= 0) {
            let innerExpr: CstId = moFindChildRule(arena, firstOpt, CST_R_EXPRESSION);
            return exprArrayRankHint(tbl, scopeClsId, innerExpr);
          }
        }
      }
    }
  }
  return -1;
}

function checkPkgMemberBinding(tbl: MoClassTable, pkgCls: ClassId, p: usize, len: i32, diagBufPtr: usize): i32 {
  if (pkgCls < 0) return 0;
  let lastDot: i32 = -1;
  for (let i: i32 = 0; i < len; i += 1) {
    if ((load<u8>(p + (i as usize)) as i32) == 46) lastDot = i;
  }
  if (lastDot < 0 || lastDot + 1 >= len) return 0;
  let arena: CstArena = tbl.arena;
  let mark: usize = scratchMark();
  defer scratchReset(mark);
  let ccBox: ptr<CstId> = scratchAlloc(4) as ptr<CstId>;
  ccBox[0] = CST_NONE;
  let pce: MoClassEntry = moClassEntry(tbl, pkgCls);
  let isPkg: bool = (pce as usize) != 0 && ((pce.kindFlags & 255) == MO_CLS_PACKAGE);
  if (isPkg && gLintVisited != 0) {
    // Ensure referenced package is linted (catches equations/algorithms in package)
    let _pe: i32 = lintClassRec(tbl, pkgCls, diagBufPtr, gLintVisited);
  }
  let cdId: CstId = findCompDeclNodeInClass(tbl, pkgCls, p + ((lastDot + 1) as usize), len - lastDot - 1, ccBox, 0);
  if (cdId < 0 || ccBox[0] < 0) return 0;
  if (isPkg && (moCompClauseFlags(arena, ccBox[0], CST_NONE, 0) & MO_PFX_CONST) == 0) {
    let cdn: CstNode = cstNode(arena, cdId);
    return emitDiagUniqueCstr(diagBufPtr, 4017, cdn.start, cdn.end, "Variable in package is not constant." as ptr<u8>);
  }
  let modId: CstId = moDeclMod(arena, cdId);
  if (modId < 0) return 0;
  let bindExprId: CstId = moModBindingExpr(arena, modId);
  if (bindExprId < 0 || moIsTok(arena, bindExprId, TOK_KW_BREAK)) return 0;
  let tId: CstId = moCompClauseType(arena, ccBox[0]);
  if (tId < 0) return 0;
  let tp: usize = cstTextPtr(arena, tId);
  let tl: i32 = cstTextLen(arena, tId);
  let declSemTy: i32 = TY_UNKNOWN;
  let declCls: ClassId = CLASS_NONE;
  let dcBox: ptr<ClassId> = scratchAlloc(4) as ptr<ClassId>;
  if (isBuiltinMoType(tp, tl)) {
    declSemTy = builtinNameToSemTy(tp, tl);
  } else {
    let compClsId: ClassId = moLookupClass(tbl, pkgCls, tp, tl);
    if (compClsId >= 0) {
      declSemTy = classToSemTy(tbl, compClsId, dcBox);
      declCls = dcBox[0];
    }
  }
  let rClsBox: ptr<ClassId> = scratchAlloc(4) as ptr<ClassId>;
  let rTy: i32 = inferExprSemType(tbl, pkgCls, bindExprId, 0, rClsBox);
  if (!isEmptyArrayCtor(arena, moUnwrapExpr(arena, bindExprId)) &&
      !typesAreCompatible(tbl, declSemTy, declCls, rTy, rClsBox[0], false)) {
    let bN: CstNode = cstNode(arena, bindExprId);
    return emitDiagUnique(diagBufPtr, 3001, bN.start, bN.end, "Type mismatch in binding." as usize, 25);
  }
  return 0;
}

function lintCompRef(
  tbl: MoClassTable,
  scopeClsId: ClassId,
  crefId: CstId,
  loopScope: usize,
  diagBufPtr: usize
): i32 {
  let arena: CstArena = tbl.arena;
  let cn: CstNode = cstNode(arena, crefId);
  let errs: i32 = 0;

  let mark: usize = scratchMark();
  defer scratchReset(mark);
  let protBox: ptr<i32> = scratchAlloc(4) as ptr<i32>;
  let pkgBox: ptr<ClassId> = scratchAlloc(4) as ptr<ClassId>;

  if (!compRefHasSubscripts(arena, crefId)) {
    let p: usize = arena.srcPtr + (cn.start as usize);
    let len: i32 = cn.end - cn.start;
    if (resolveDottedVarInScopeEx(tbl, scopeClsId, p, len, loopScope, 0 as ptr<i32>, 0 as ptr<ClassId>, protBox, pkgBox) == CLASS_NONE) {
      errs += emitDiagUnique(diagBufPtr, 2002, cn.start, cn.end, "Variable not found in scope." as usize, 28);
    } else {
      if (protBox[0] != 0) {
        errs += emitDiagUnique(diagBufPtr, 4005, cn.start, cn.end, "Protected element modified from outside." as usize, 40);
      }
      if (pkgBox[0] >= 0) {
        errs += checkPkgMemberBinding(tbl, pkgBox[0], p, len, diagBufPtr);
      }
    }
    return errs;
  }

  // First lint all subscript expressions inside every segment
  let segCh: CstId = cn.firstChild;
  while (segCh >= 0) {
    if (moIsRule(arena, segCh, CST_R_COMP_REF_SEG)) {
      let dimsId: CstId = moFindChildRule(arena, segCh, CST_R_ARRAY_SUBSCRIPTS);
      if (dimsId >= 0) {
        let subId: CstId = cstFirstChild(arena, dimsId);
        while (subId >= 0) {
          if (moIsRule(arena, subId, CST_R_SUBSCRIPT)) {
            let subExpr: CstId = moFindChildRule(arena, subId, CST_R_EXPRESSION);
            if (subExpr >= 0) {
              errs += lintExprWalk(tbl, scopeClsId, subExpr, loopScope, diagBufPtr);
              let subTy: i32 = inferExprSemType(tbl, scopeClsId, subExpr, loopScope, 0 as ptr<ClassId>);
              if (subTy == TY_REAL || subTy == TY_STRING || subTy == TY_RECORD || subTy == TY_CLASS) {
                let sn: CstNode = cstNode(arena, subExpr);
                errs += emitDiagUniqueCstr(diagBufPtr, 3009, sn.start, sn.end, "Subscript is not a subtype of Integer, Boolean or enumeration." as ptr<u8>);
              }
            }
          }
          subId = cstNextSibling(arena, subId);
        }
      }
    }
    segCh = cstNextSibling(arena, segCh);
  }

  // Resolve dotted segments and validate subscript counts (M4008) & variable existence (M2002)
  let dotted: StrSlice = buildCompRefDottedName(arena, crefId);
  if (resolveDottedVarInScopeEx(tbl, scopeClsId, dotted.ptr, dotted.len, loopScope, 0 as ptr<i32>, 0 as ptr<ClassId>, protBox, pkgBox) == CLASS_NONE) {
    errs += emitDiagUnique(diagBufPtr, 2002, cn.start, cn.end, "Variable not found in scope." as usize, 28);
    return errs;
  }
  if (protBox[0] != 0) {
    errs += emitDiagUnique(diagBufPtr, 4005, cn.start, cn.end, "Protected element modified from outside." as usize, 40);
  }
  if (pkgBox[0] >= 0) {
    errs += checkPkgMemberBinding(tbl, pkgBox[0], dotted.ptr, dotted.len, diagBufPtr);
  }

  // Check subscript count on each subscripted segment
  let curCls: ClassId = scopeClsId;
  let prefixCap: i32 = (cn.end - cn.start) + 4;
  let prefixBuf: usize = scratchAlloc(prefixCap if prefixCap > 16 else 16);
  let prefixLen: i32 = 0;
  let segIdx: i32 = 0;
  let ccBox: ptr<CstId> = scratchAlloc(4) as ptr<CstId>;
  let tBox: ptr<i32> = scratchAlloc(4) as ptr<i32>;
  segCh = cn.firstChild;
  while (segCh >= 0 && curCls >= 0) {
    if (moIsRule(arena, segCh, CST_R_COMP_REF_SEG)) {
      let idNode: CstId = moFindChildRule(arena, segCh, CST_R_CLASS_IDENT);
      let dimsId: CstId = moFindChildRule(arena, segCh, CST_R_ARRAY_SUBSCRIPTS);
      if (idNode >= 0) {
        let sp: usize = cstTextPtr(arena, idNode);
        let sl: i32 = cstTextLen(arena, idNode);
        if (segIdx > 0) {
          store<u8>(prefixBuf + (prefixLen as usize), 46u8);
          prefixLen += 1;
        }
        copySlice(prefixBuf + (prefixLen as usize), sp, sl);
        prefixLen += sl;
        if (dimsId >= 0) {
          if (segIdx == 0 && stdSliceEq(sp, sl, "time" as usize, 4)) {
            errs += emitDiagUniqueCstr(diagBufPtr, 4008, cn.start, cn.end, "Wrong number of subscripts in time (0 dimensions)." as ptr<u8>);
          }
          let subCnt: i32 = countSubscripts(arena, dimsId);
          ccBox[0] = CST_NONE;
          let cdId: CstId = findCompDeclNodeInClass(tbl, curCls, sp, sl, ccBox, 0);
          if (cdId >= 0 && ccBox[0] >= 0) {
            let tId: CstId = moCompClauseType(arena, ccBox[0]);
            if (tId >= 0) {
              if (isBuiltinMoType(cstTextPtr(arena, tId), cstTextLen(arena, tId))) {
                let declCnt: i32 = countCompDimsTotal(arena, ccBox[0], cdId);
                if (subCnt > declCnt) {
                  errs += emitDiagUniqueCstr(diagBufPtr, 4008, cn.start, cn.end, "Wrong number of subscripts." as ptr<u8>);
                }
              }
            }
            // Compile-time array bounds check for static dimensions
            let declDims: ptr<i32> = scratchAlloc(16) as ptr<i32>;
            let ndimBox: ptr<i32> = scratchAlloc(4) as ptr<i32>;
            let okBox: ptr<i32> = scratchAlloc(4) as ptr<i32>;
            ndimBox[0] = 0;
            let dd: CstId = moDeclDims(arena, cdId);
            let okDims: bool = true;
            if (dd >= 0) {
              okDims = appendStaticDimsInScope(tbl, curCls, dd, declDims, ndimBox, 4) if (segIdx == 0) else appendStaticDimsFromNode(arena, dd, declDims, ndimBox, 4);
            }
            if (okDims) {
              let ccDims: CstId = moFindChildRule(arena, ccBox[0], CST_R_ARRAY_SUBSCRIPTS);
              if (ccDims >= 0) {
                okDims = appendStaticDimsInScope(tbl, curCls, ccDims, declDims, ndimBox, 4) if (segIdx == 0) else appendStaticDimsFromNode(arena, ccDims, declDims, ndimBox, 4);
              }
            }
            if (okDims && ndimBox[0] > 0) {
              let di: i32 = 0;
              let sch: CstId = cstFirstChild(arena, dimsId);
              while (sch >= 0 && di < ndimBox[0]) {
                if (moIsRule(arena, sch, CST_R_SUBSCRIPT)) {
                  let dSz: i32 = declDims[di];
                  if (dSz >= 0) {
                    let iv: i32 = evalStaticIntExpr(tbl, scopeClsId, sch, okBox, 0);
                    if (okBox[0] != 0 && (iv < 1 || iv > dSz)) {
                      errs += emitDiagUniqueCstr(diagBufPtr, 4008, cn.start, cn.end, "Subscript is out of bounds." as ptr<u8>);
                    }
                  }
                  di += 1;
                }
                sch = cstNextSibling(arena, sch);
              }
            }
          }
        }
        tBox[0] = TY_UNKNOWN;
        let nextCls: ClassId = findElementInClassHierarchy(tbl, curCls, sp, sl, 0 as ptr<CompFlags>, tBox, 0);
        if (nextCls == CLASS_NONE) {
          let pkgCls: ClassId = moLookupClass(tbl, scopeClsId, prefixBuf, prefixLen);
          if (pkgCls >= 0) curCls = pkgCls;
          else curCls = CLASS_NONE;
        } else {
          curCls = nextCls;
        }
        segIdx += 1;
      }
    }
    segCh = cstNextSibling(arena, segCh);
  }
  return errs;
}

function lintForIndicesAndPush(
  tbl: MoClassTable,
  scopeClsId: ClassId,
  forIndsId: CstId,
  loopScope: usize,
  diagBufPtr: usize,
  pushedIds: ptr<NameId>,
  maxPush: i32
): i32 {
  // Returns (errs << 16) | pushedCnt
  let arena: CstArena = tbl.arena;
  let errs: i32 = 0;
  let pushedCnt: i32 = 0;
  if (forIndsId < 0) return 0;
  let ch: CstId = cstFirstChild(arena, forIndsId);
  while (ch >= 0) {
    if (moIsRule(arena, ch, CST_R_FOR_INDEX)) {
      let rngExpr: CstId = moFindChildRule(arena, ch, CST_R_EXPRESSION);
      if (rngExpr >= 0) {
        let rngU: CstId = moUnwrapExpr(arena, rngExpr);
        let isEnumRange: bool = false;
        if (rngU >= 0 && moIsRule(arena, rngU, CST_R_COMPONENT_REFERENCE) && !compRefHasSubscripts(arena, rngU)) {
          let rngCls: ClassId = moLookupClass(tbl, scopeClsId, cstTextPtr(arena, rngU), cstTextLen(arena, rngU));
          if (rngCls >= 0 && moIsEnumClass(tbl, rngCls)) isEnumRange = true;
        }
        if (!isEnumRange) {
          errs += lintExprWalk(tbl, scopeClsId, rngExpr, loopScope, diagBufPtr);
          if (exprArrayRankHint(tbl, scopeClsId, rngExpr) > 1) {
            let rn: CstNode = cstNode(arena, rngExpr);
            errs += emitDiagUniqueCstr(diagBufPtr, 4003, rn.start, rn.end, "Iterator range must be a 1D array expression." as ptr<u8>);
          }
        }
      }
      if (pushedCnt < maxPush) {
        pushedIds[pushedCnt] = pushLoopScope(tbl, loopScope, ch);
        pushedCnt += 1;
      }
    }
    ch = cstNextSibling(arena, ch);
  }
  return (errs << 16) | (pushedCnt & 0xffff);
}

function lintCallArgsWalk(
  tbl: MoClassTable,
  scopeClsId: ClassId,
  callNodeId: CstId,
  cp: usize,
  cl: i32,
  argCont: CstId,
  loopScope: usize,
  diagBufPtr: usize
): i32 {
  let arena: CstArena = tbl.arena;
  let errs: i32 = 0;
  if (argCont < 0) return 0;
  let callN: CstNode = cstNode(arena, callNodeId);
  let fnCls: ClassId = CLASS_NONE;
  let effCp: usize = cp;
  let effCl: i32 = cl;
  if (!isBuiltinFnName(effCp, effCl) && moLookupClass(tbl, scopeClsId, effCp, effCl) < 0) {
    let mImp: usize = scratchMark();
    let impPBox: ptr<usize> = scratchAlloc(8) as ptr<usize>;
    let impLBox: ptr<i32> = scratchAlloc(4) as ptr<i32>;
    if (moResolveImportAliasSlice(tbl, scopeClsId, effCp, effCl, impPBox, impLBox) && isBuiltinFnName(impPBox[0], impLBox[0])) {
      effCp = impPBox[0];
      effCl = impLBox[0];
    }
    scratchReset(mImp);
  }
  if (!isBuiltinFnName(effCp, effCl)) {
    fnCls = moLookupClass(tbl, scopeClsId, effCp, effCl);
    if (fnCls < 0) {
      let resolvedCompOrMember: bool = findElementInClassHierarchy(tbl, scopeClsId, cp, cl, 0 as ptr<CompFlags>, 0 as ptr<i32>, 0) != CLASS_NONE;
      if (!resolvedCompOrMember) {
        let lastDot: i32 = -1;
        for (let di: i32 = 0; di < cl; di += 1) {
          if (load<u8>(cp + (di as usize)) == (46u8)) lastDot = di;
        }
        if (lastDot > 0) {
          let curC: ClassId = scopeClsId;
          let pos: i32 = 1 if (load<u8>(cp) == (46u8)) else 0;
          while (pos < lastDot && curC >= 0) {
            let s0: i32 = pos;
            while (pos < lastDot && load<u8>(cp + (pos as usize)) != (46u8)) pos += 1;
            let sL: i32 = pos - s0;
            if (sL > 0) {
              let nxtC: ClassId = findCompTypeInClassHierarchy(tbl, curC, cp + (s0 as usize), sL, 0 as ptr<CompFlags>, 0);
              if (nxtC == CLASS_NONE) {
                nxtC = moLookupClass(tbl, scopeClsId, cp + (s0 as usize), sL) if curC == scopeClsId else findClassMemberInHierarchy(tbl, curC, cp + (s0 as usize), sL, 0);
              }
              if (nxtC >= 0) {
                curC = moResolveClassAlias(tbl, findClassRedeclInExtends(tbl, scopeClsId, nxtC, 0));
              } else {
                curC = CLASS_NONE;
              }
            }
            if (pos < lastDot && load<u8>(cp + (pos as usize)) == (46u8)) pos += 1;
          }
          if (curC >= 0 && lastDot + 1 < cl) {
            let fp: usize = cp + ((lastDot + 1) as usize);
            let fl: i32 = cl - lastDot - 1;
            let memCls: ClassId = findClassMemberInHierarchy(tbl, curC, fp, fl, 0);
            if (memCls >= 0) {
              fnCls = memCls;
              resolvedCompOrMember = true;
            } else if (findElementInClassHierarchy(tbl, curC, fp, fl, 0 as ptr<CompFlags>, 0 as ptr<i32>, 0) != CLASS_NONE) {
              resolvedCompOrMember = true;
            }
          }
        }
      }
      if (!resolvedCompOrMember) {
        errs += emitDiagUnique(diagBufPtr, 2003, callN.start, callN.end, "Class not found in scope." as usize, 25);
      }
    }
    if (fnCls >= 0) {
      let rFn: ClassId = moResolveClassAlias(tbl, fnCls);
      if (rFn >= 0 && rFn != scopeClsId && gLintVisited != 0) {
        errs += lintClassRec(tbl, rFn, diagBufPtr, gLintVisited);
      }
    }
  }
  errs += lintCallArgsM3006(tbl, scopeClsId, effCp, effCl, argCont, loopScope, diagBufPtr);

  let mark: usize = scratchMark();
  defer scratchReset(mark);

  let forIndsId: CstId = moFindChildRule(arena, argCont, CST_R_FOR_INDICES);
  if (forIndsId >= 0) {
    let pushedIds: ptr<NameId> = scratchAlloc(16 * 4) as ptr<NameId>;
    let packed: i32 = lintForIndicesAndPush(tbl, scopeClsId, forIndsId, loopScope, diagBufPtr, pushedIds, 16);
    errs += packed >> 16;
    let pushedCnt: i32 = packed & 0xffff;
    let bodyExpr: CstId = moFindChildRule(arena, argCont, CST_R_EXPRESSION);
    if (bodyExpr >= 0) errs += lintExprWalk(tbl, scopeClsId, bodyExpr, loopScope, diagBufPtr);
    for (let pi: i32 = 0; pi < pushedCnt; pi += 1) popLoopScope(loopScope, pushedIds[pi]);
    return errs;
  }

  let isArrayFn: bool = stdSliceEq(cp, cl, "array" as usize, 5);
  let allowsEnumTypeArg: bool =
    stdSliceEq(cp, cl, "size" as usize, 4) || stdSliceEq(cp, cl, "min" as usize, 3) ||
    stdSliceEq(cp, cl, "max" as usize, 3) || stdSliceEq(cp, cl, "Integer" as usize, 7);
  let firstArrLen: i32 = -1;
  let allArrArgs: bool = isArrayFn;
  let hasPosArg: bool = false;

  let argVals: ptr<CstId> = scratchAlloc(64 * 4) as ptr<CstId>;
  let argNames: ptr<CstId> = scratchAlloc(64 * 4) as ptr<CstId>;
  let argCnt: i32 = collectCallArgsEx(arena, argCont, argVals, argNames, 64);

  for (let ai: i32 = 0; ai < argCnt; ai += 1) {
    let valId: CstId = argVals[ai];
    if (valId < 0) continue;
    if (allowsEnumTypeArg && ai == 0) {
      let vu: CstId = moUnwrapExpr(arena, valId);
      if (vu >= 0 && moIsRule(arena, vu, CST_R_COMPONENT_REFERENCE) && !compRefHasSubscripts(arena, vu)) {
        let eCls: ClassId = moLookupClass(tbl, scopeClsId, cstTextPtr(arena, vu), cstTextLen(arena, vu));
        if (eCls >= 0 && moIsEnumClass(tbl, eCls)) continue;
      }
    }
    if (argNames[ai] < 0) {
      hasPosArg = true;
      if (isArrayFn) {
        let au: CstId = moUnwrapExpr(arena, valId);
        if (au >= 0 && moIsRule(arena, au, CST_R_PRIMARY) &&
            moIsTok(arena, cstFirstChild(arena, au), TOK_LBRACE)) {
          let subAa: CstId = moFindChildRule(arena, au, CST_R_ARRAY_ARGUMENTS);
          let ac: i32 = countArrayArgExprs(arena, subAa) if subAa >= 0 else 0;
          if (firstArrLen < 0) firstArrLen = ac;
          else if (ac != firstArrLen && allArrArgs) {
            errs += emitDiagUnique(diagBufPtr, 4003, callN.start, callN.end, "Different dimension sizes in arguments to array." as usize, 48);
          }
        } else {
          allArrArgs = false;
        }
      }
    }
    errs += lintExprWalk(tbl, scopeClsId, valId, loopScope, diagBufPtr);
  }
  if (isArrayFn && !hasPosArg) allArrArgs = false;
  let _keep: bool = allArrArgs;
  return errs;
}

function staticSubscriptSize(arena: CstArena, subId: CstId, declaredDim: i32): i32 {
  if (subId < 0) return -1;
  let u: CstId = moUnwrapExpr(arena, subId);
  if (u < 0) return -1;
  if (moIsTok(arena, u, TOK_COLON)) return declaredDim;
  if (moIsRule(arena, u, CST_R_SIMPLE_EXPRESSION) && moHasChildTok(arena, u, TOK_COLON)) {
    let firstExp: CstId = CST_NONE;
    let lastExp: CstId = CST_NONE;
    let rc: CstId = cstFirstChild(arena, u);
    let colCnt: i32 = 0;
    while (rc >= 0) {
      if (moIsTok(arena, rc, TOK_COLON)) colCnt += 1;
      else {
        if (firstExp < 0) firstExp = rc;
        lastExp = rc;
      }
      rc = cstNextSibling(arena, rc);
    }
    if (colCnt == 1 && firstExp >= 0 && lastExp >= 0) {
      let mark: usize = scratchMark();
      defer scratchReset(mark);
      let okBox: ptr<i32> = scratchAlloc(4) as ptr<i32>;
      let aV: i32 = parseStaticSignedIntExpr(arena, firstExp, okBox);
      if (okBox[0] == 0) return -1;
      let bV: i32 = parseStaticSignedIntExpr(arena, lastExp, okBox);
      if (okBox[0] == 0) return -1;
      return (bV - aV + 1) if bV >= aV else 0;
    }
  }
  return -1;
}

function staticFirstDimIfKnown(tbl: MoClassTable, scopeClsId: ClassId, rawExprId: CstId): i32 {
  let arena: CstArena = tbl.arena;
  let u: CstId = moUnwrapExpr(arena, rawExprId);
  if (u < 0) return -1;
  if (moIsRule(arena, u, CST_R_ARITHMETIC_EXPR)) {
    let ch0: CstId = cstFirstChild(arena, u);
    if (ch0 >= 0 && moIsRule(arena, ch0, CST_R_ADD_OP)) {
      let ch1: CstId = cstNextSibling(arena, ch0);
      if (ch1 >= 0 && cstNextSibling(arena, ch1) < 0) return staticFirstDimIfKnown(tbl, scopeClsId, ch1);
    }
    return -1;
  }
  if (!moIsRule(arena, u, CST_R_COMPONENT_REFERENCE)) return -1;
  let mark: usize = scratchMark();
  defer scratchReset(mark);
  let dims: ptr<i32> = scratchAlloc(16) as ptr<i32>;
  if (!compRefHasSubscripts(arena, u)) {
    let nd: i32 = collectCompStaticDims(tbl, scopeClsId, u, dims, 4);
    return dims[0] if nd > 0 else -1;
  }
  let seg: CstId = cstFirstChild(arena, u);
  let subsId: CstId = CST_NONE;
  while (seg >= 0) {
    if (moIsRule(arena, seg, CST_R_COMP_REF_SEG)) {
      let s: CstId = moFindChildRule(arena, seg, CST_R_ARRAY_SUBSCRIPTS);
      if (s >= 0) subsId = s;
    }
    seg = cstNextSibling(arena, seg);
  }
  if (subsId < 0) return -1;
  let sch: CstId = cstFirstChild(arena, subsId);
  while (sch >= 0) {
    if (moIsRule(arena, sch, CST_R_SUBSCRIPT)) {
      let sz: i32 = staticSubscriptSize(arena, sch, -1);
      if (sz > 0) return sz;
    }
    sch = cstNextSibling(arena, sch);
  }
  return -1;
}

function lintExprWalk(
  tbl: MoClassTable,
  scopeClsId: ClassId,
  rawNodeId: CstId,
  loopScope: usize,
  diagBufPtr: usize
): i32 {
  if (rawNodeId < 0) return 0;
  let arena: CstArena = tbl.arena;
  let nodeId: CstId = moUnwrapExpr(arena, rawNodeId);
  if (nodeId < 0) return 0;
  let n: CstNode = cstNode(arena, nodeId);
  let k: RuleKind = n.kind;
  let errs: i32 = 0;

  if (n.kind == TOK_KW_TIME) {
    let ce: MoClassEntry = moClassEntry(tbl, scopeClsId);
    if ((ce as usize) != 0) {
      let sp: ClassFlags = ce.kindFlags & 255;
      if (sp == MO_CLS_FUNCTION || sp == MO_CLS_RECORD || sp == MO_CLS_PACKAGE || sp == MO_CLS_TYPE) {
        return emitDiagUniqueCstr(diagBufPtr, 4017, n.start, n.end, "Built-in variable 'time' may only be used in a model or block." as ptr<u8>);
      }
    }
    return 0;
  }
  if (n.firstChild < 0) return 0;
  if (k == CST_R_ANNOTATION_CLAUSE) return 0;

  if (k == CST_R_COMPONENT_REFERENCE) {
    return lintCompRef(tbl, scopeClsId, nodeId, loopScope, diagBufPtr);
  }

  if (k == CST_R_ARITHMETIC_EXPR) {
    let ch: CstId = n.firstChild;
    if (ch < 0) return 0;
    if (moIsRule(arena, ch, CST_R_ADD_OP)) ch = cstNextSibling(arena, ch);
    if (ch < 0) return 0;
    errs += lintExprWalk(tbl, scopeClsId, ch, loopScope, diagBufPtr);
    let curRank: i32 = exprArrayRankHint(tbl, scopeClsId, ch);
    let curLen: i32 = -1;
    let cu: CstId = moUnwrapExpr(arena, ch);
    if (cu >= 0 && moIsRule(arena, cu, CST_R_PRIMARY) && moIsTok(arena, cstFirstChild(arena, cu), TOK_LBRACE)) {
      let aa: CstId = moFindChildRule(arena, cu, CST_R_ARRAY_ARGUMENTS);
      if (aa >= 0 && moFindChildRule(arena, aa, CST_R_FOR_INDICES) < 0) curLen = countArrayArgExprs(arena, aa);
    }
    let opNode: CstId = cstNextSibling(arena, ch);
    while (opNode >= 0) {
      let rhsNode: CstId = cstNextSibling(arena, opNode);
      if (rhsNode < 0) break;
      errs += lintExprWalk(tbl, scopeClsId, rhsNode, loopScope, diagBufPtr);
      let opK: TokKind = moFirstLeafKind(arena, opNode);
      if (opK == TOK_PLUS || opK == TOK_MINUS) {
        let rRank: i32 = exprArrayRankHint(tbl, scopeClsId, rhsNode);
        if ((curRank == 0 && rRank > 0) || (curRank > 0 && rRank == 0) || (curRank > 0 && rRank > 0 && curRank != rRank)) {
          errs += emitDiagUnique(diagBufPtr, 4003, n.start, n.end, "Cannot resolve type of expression due to dimension mismatch." as usize, 59);
        } else if (curRank == 1 && rRank == 1 && curLen >= 0) {
          let ru: CstId = moUnwrapExpr(arena, rhsNode);
          if (ru >= 0 && moIsRule(arena, ru, CST_R_PRIMARY) && moIsTok(arena, cstFirstChild(arena, ru), TOK_LBRACE)) {
            let raa: CstId = moFindChildRule(arena, ru, CST_R_ARRAY_ARGUMENTS);
            if (raa >= 0 && moFindChildRule(arena, raa, CST_R_FOR_INDICES) < 0) {
              let rLen: i32 = countArrayArgExprs(arena, raa);
              if (rLen != curLen) {
                errs += emitDiagUnique(diagBufPtr, 4003, n.start, n.end, "Cannot resolve type of expression due to dimension mismatch." as usize, 59);
              }
            }
          }
        }
        if (rRank >= 0) curRank = rRank;
      }
      opNode = cstNextSibling(arena, rhsNode);
    }
    return errs;
  }

  if (k == CST_R_TERM) {
    let ch: CstId = n.firstChild;
    if (ch < 0) return 0;
    errs += lintExprWalk(tbl, scopeClsId, ch, loopScope, diagBufPtr);
    let opNode: CstId = cstNextSibling(arena, ch);
    while (opNode >= 0) {
      let rhsNode: CstId = cstNextSibling(arena, opNode);
      if (rhsNode < 0) break;
      errs += lintExprWalk(tbl, scopeClsId, rhsNode, loopScope, diagBufPtr);
      let opK: TokKind = moFirstLeafKind(arena, opNode);
      if (opK == TOK_SLASH) {
        let rRank: i32 = exprArrayRankHint(tbl, scopeClsId, rhsNode);
        if (rRank > 0) {
          errs += emitDiagUnique(diagBufPtr, 5001, n.start, n.end, "Type mismatch in equation." as usize, 26);
        }
      }
      opNode = cstNextSibling(arena, rhsNode);
    }
    return errs;
  }

  let mark: usize = scratchMark();
  defer scratchReset(mark);

  if (k == CST_R_FUNCTION_PARTIAL_APPLICATION) {
    let ts: CstId = moFindChildRule(arena, nodeId, CST_R_TYPE_SPECIFIER);
    if (ts >= 0) {
      let fCls: ClassId = moLookupClass(tbl, scopeClsId, cstTextPtr(arena, ts), cstTextLen(arena, ts));
      if (fCls < 0) {
        let tsn: CstNode = cstNode(arena, ts);
        errs += emitDiagUnique(diagBufPtr, 2003, tsn.start, tsn.end, "Class not found in scope." as usize, 25);
      }
    }
    let naList: CstId = moFindChildRule(arena, nodeId, CST_R_NAMED_ARGUMENTS);
    if (naList >= 0) {
      let argVals: ptr<CstId> = scratchAlloc(64 * 4) as ptr<CstId>;
      let argNames: ptr<CstId> = scratchAlloc(64 * 4) as ptr<CstId>;
      let argCnt: i32 = collectCallArgsEx(arena, naList, argVals, argNames, 64);
      for (let ai: i32 = 0; ai < argCnt; ai += 1) {
        if (argVals[ai] >= 0) errs += lintExprWalk(tbl, scopeClsId, argVals[ai], loopScope, diagBufPtr);
      }
    }
    return errs;
  }

  if (k == CST_R_FUNCTION_CALL || k == CST_R_PRIMARY) {
    let ci: CallInfo = moCallExtract(arena, nodeId);
    if (ci.isCall) {
      if (moIsTok(arena, ci.callee, TOK_KW_DER)) {
        if (ci.argCont >= 0) {
          let argVals: ptr<CstId> = scratchAlloc(32 * 4) as ptr<CstId>;
          let argNames: ptr<CstId> = scratchAlloc(32 * 4) as ptr<CstId>;
          let argCnt: i32 = moCollectCallArgs(arena, ci.argCont, argVals, argNames, 32);
          if (argCnt > 0 && argVals[0] >= 0) {
            let a0Ty: i32 = inferExprSemType(tbl, scopeClsId, argVals[0], loopScope, 0 as ptr<ClassId>);
            if (a0Ty != TY_UNKNOWN && a0Ty != TY_REAL) {
              let a0n: CstNode = cstNode(arena, argVals[0]);
              diagBufEmit(diagBufPtr, 3006, a0n.start, a0n.end, "Function argument type mismatch." as usize, 32);
              errs += 1;
            }
          }
          for (let ai: i32 = 0; ai < argCnt; ai += 1) {
            if (argVals[ai] >= 0) errs += lintExprWalk(tbl, scopeClsId, argVals[ai], loopScope, diagBufPtr);
          }
        }
        return errs;
      }
      if (moIsTok(arena, ci.callee, TOK_KW_INITIAL)) return 0;
      if (moIsTok(arena, ci.callee, TOK_KW_PURE)) {
        if (ci.argCont >= 0) errs += lintExprWalk(tbl, scopeClsId, ci.argCont, loopScope, diagBufPtr);
        return errs;
      }
      if (ci.argCont >= 0) {
        return lintCallArgsWalk(
          tbl, scopeClsId, nodeId, cstTextPtr(arena, ci.callee), cstTextLen(arena, ci.callee),
          ci.argCont, loopScope, diagBufPtr
        );
      }
      return 0;
    }
  }

  if (k == CST_R_PRIMARY) {
    let fc: CstId = n.firstChild;
    if (moIsTok(arena, fc, TOK_KW_TIME) && moFindChildRule(arena, nodeId, CST_R_ARRAY_SUBSCRIPTS) >= 0) {
      errs += emitDiagUniqueCstr(diagBufPtr, 4008, n.start, n.end, "Wrong number of subscripts in time (0 dimensions)." as ptr<u8>);
    }
    if (moIsRule(arena, fc, CST_R_COMPONENT_REFERENCE)) {
      return lintCompRef(tbl, scopeClsId, fc, loopScope, diagBufPtr);
    }
    if (moIsTok(arena, fc, TOK_LPAREN)) {
      let oelId: CstId = moFindChildRule(arena, nodeId, CST_R_OUTPUT_EXPRESSION_LIST);
      let firstInnerExpr: CstId = CST_NONE;
      let optCnt: i32 = 0;
      if (oelId >= 0) {
        let och: CstId = cstFirstChild(arena, oelId);
        while (och >= 0) {
          if (isOptExprNode(arena, och)) {
            let ex: CstId = moFindChildRule(arena, och, CST_R_EXPRESSION);
            if (optCnt == 0) firstInnerExpr = ex;
            optCnt += 1;
            if (ex >= 0) errs += lintExprWalk(tbl, scopeClsId, ex, loopScope, diagBufPtr);
          }
          och = cstNextSibling(arena, och);
        }
      }
      if (optCnt > 1) {
        errs += emitDiagUniqueCstr(diagBufPtr, 5040, n.start, n.end, "Tuple expressions may only occur on the left side of an assignment or equation with a single function call on the right side." as ptr<u8>);
      }
      let dotTok: CstId = moFindChildTok(arena, nodeId, TOK_DOT);
      if (dotTok >= 0 && optCnt == 1 && firstInnerExpr >= 0) {
        let memId: CstId = cstNextSibling(arena, dotTok);
        if (memId >= 0) {
          let bClsBox: ptr<ClassId> = scratchAlloc(4) as ptr<ClassId>;
          inferExprSemType(tbl, scopeClsId, firstInnerExpr, loopScope, bClsBox);
          let bCls: ClassId = bClsBox[0];
          if (bCls >= 0 && !moIsExpandableConnector(tbl, bCls)) {
            let mn: CstNode = cstNode(arena, memId);
            if (findElementInClassHierarchy(tbl, bCls, arena.srcPtr + (mn.start as usize), mn.end - mn.start, 0 as ptr<CompFlags>, 0 as ptr<i32>, 0) == CLASS_NONE) {
              errs += emitDiagUnique(diagBufPtr, 2002, mn.start, mn.end, "Variable not found in scope." as usize, 28);
            }
          }
        }
      }
      let dimsId: CstId = moFindChildRule(arena, nodeId, CST_R_ARRAY_SUBSCRIPTS);
      if (dimsId >= 0) {
        let subId: CstId = cstFirstChild(arena, dimsId);
        while (subId >= 0) {
          if (moIsRule(arena, subId, CST_R_SUBSCRIPT)) {
            let subExpr: CstId = moFindChildRule(arena, subId, CST_R_EXPRESSION);
            if (subExpr >= 0) {
              errs += lintExprWalk(tbl, scopeClsId, subExpr, loopScope, diagBufPtr);
              let subTy: i32 = inferExprSemType(tbl, scopeClsId, subExpr, loopScope, 0 as ptr<ClassId>);
              if (subTy == TY_REAL || subTy == TY_STRING || subTy == TY_RECORD || subTy == TY_CLASS) {
                let sn: CstNode = cstNode(arena, subExpr);
                errs += emitDiagUniqueCstr(diagBufPtr, 3009, sn.start, sn.end, "Subscript is not a subtype of Integer, Boolean or enumeration." as ptr<u8>);
              }
            }
          }
          subId = cstNextSibling(arena, subId);
        }
      }
      return errs;
    }
    if (moIsTok(arena, fc, TOK_LBRACE)) {
      let aaId: CstId = moFindChildRule(arena, nodeId, CST_R_ARRAY_ARGUMENTS);
      if (aaId < 0) return 0;
      let forIndsId: CstId = moFindChildRule(arena, aaId, CST_R_FOR_INDICES);
      if (forIndsId >= 0) {
        let pushedIds: ptr<NameId> = scratchAlloc(16 * 4) as ptr<NameId>;
        let packed: i32 = lintForIndicesAndPush(tbl, scopeClsId, forIndsId, loopScope, diagBufPtr, pushedIds, 16);
        errs += packed >> 16;
        let pushedCnt: i32 = packed & 0xffff;
        let bodyExpr: CstId = moFindChildRule(arena, aaId, CST_R_EXPRESSION);
        if (bodyExpr >= 0) errs += lintExprWalk(tbl, scopeClsId, bodyExpr, loopScope, diagBufPtr);
        for (let pi: i32 = 0; pi < pushedCnt; pi += 1) popLoopScope(loopScope, pushedIds[pi]);
        return errs;
      }
      let firstRowLen: i32 = -1;
      let hasElems: bool = false;
      let allSubArrays: bool = true;
      let ch: CstId = cstFirstChild(arena, aaId);
      while (ch >= 0) {
        if (moIsRule(arena, ch, CST_R_EXPRESSION)) {
          hasElems = true;
          let cu: CstId = moUnwrapExpr(arena, ch);
          if (cu >= 0 && moIsRule(arena, cu, CST_R_PRIMARY) &&
              moIsTok(arena, cstFirstChild(arena, cu), TOK_LBRACE)) {
            let subAa: CstId = moFindChildRule(arena, cu, CST_R_ARRAY_ARGUMENTS);
            let rc: i32 = countArrayArgExprs(arena, subAa) if subAa >= 0 else 0;
            if (firstRowLen < 0) firstRowLen = rc;
            else if (rc != firstRowLen && allSubArrays) {
              errs += emitDiagUnique(diagBufPtr, 4003, n.start, n.end, "Array dimension mismatch." as usize, 25);
            }
          } else {
            allSubArrays = false;
          }
          errs += lintExprWalk(tbl, scopeClsId, ch, loopScope, diagBufPtr);
        }
        ch = cstNextSibling(arena, ch);
      }
      let _h: bool = hasElems;
      return errs;
    }
    if (moIsTok(arena, fc, TOK_LBRACK)) {
      let mrId: CstId = moFindChildRule(arena, nodeId, CST_R_MATRIX_ROWS);
      if (mrId < 0) return 0;
      let rowId: CstId = cstFirstChild(arena, mrId);
      while (rowId >= 0) {
        if (moIsRule(arena, rowId, CST_R_EXPRESSION_LIST)) {
          let elId: CstId = cstFirstChild(arena, rowId);
          let firstRowDim: i32 = -1;
          let colIdx: i32 = 0;
          while (elId >= 0) {
            if (moIsRule(arena, elId, CST_R_EXPRESSION)) {
              errs += lintExprWalk(tbl, scopeClsId, elId, loopScope, diagBufPtr);
              let d0: i32 = staticFirstDimIfKnown(tbl, scopeClsId, elId);
              if (colIdx == 0) firstRowDim = d0;
              else if (firstRowDim > 0 && d0 > 0 && d0 != firstRowDim) {
                errs += emitDiagUniqueCstr(diagBufPtr, 4003, n.start, n.end, "Arguments of concatenation comma operator have different sizes for the first dimension." as ptr<u8>);
              }
              colIdx += 1;
            }
            elId = cstNextSibling(arena, elId);
          }
        }
        rowId = cstNextSibling(arena, rowId);
      }
      return errs;
    }
  }

  if (k == CST_R_FUNCTION_PARTIAL_APPLICATION) {
    let naList: CstId = moFindChildRule(arena, nodeId, CST_R_NAMED_ARGUMENTS);
    if (naList >= 0) {
      let argVals: ptr<CstId> = scratchAlloc(64 * 4) as ptr<CstId>;
      let argNames: ptr<CstId> = scratchAlloc(64 * 4) as ptr<CstId>;
      let argCnt: i32 = moCollectCallArgs(arena, naList, argVals, argNames, 64);
      for (let ai: i32 = 0; ai < argCnt; ai += 1) {
        if (argVals[ai] >= 0) errs += lintExprWalk(tbl, scopeClsId, argVals[ai], loopScope, diagBufPtr);
      }
    }
    return errs;
  }

  let ch: CstId = n.firstChild;
  while (ch >= 0) {
    let cn: CstNode = cstNode(arena, ch);
    if (cn.firstChild >= 0 && cn.kind != CST_R_ADD_OP && cn.kind != CST_R_MUL_OP &&
        cn.kind != CST_R_REL_OP && cn.kind != CST_R_POW_OP) {
      errs += lintExprWalk(tbl, scopeClsId, ch, loopScope, diagBufPtr);
    }
    ch = cn.nextSibling;
  }
  return errs;
}

function eqTreeHasConnectPair(arena: CstArena, nodeId: CstId, aPtr: usize, aLen: i32, bPtr: usize, bLen: i32): bool {
  if (nodeId < 0) return false;
  let n: CstNode = cstNode(arena, nodeId);
  if (n.firstChild >= 0 && n.kind == CST_R_CONNECT_EQUATION) {
    let c0: CstId = moFindChildRule(arena, nodeId, CST_R_COMPONENT_REFERENCE);
    let c1: CstId = CST_NONE;
    if (c0 >= 0) {
      let nxt: CstId = cstNextSibling(arena, c0);
      while (nxt >= 0) {
        if (moIsRule(arena, nxt, CST_R_COMPONENT_REFERENCE)) { c1 = nxt; break; }
        nxt = cstNextSibling(arena, nxt);
      }
    }
    if (c0 >= 0 && c1 >= 0) {
      let p0: usize = cstTextPtr(arena, c0);
      let l0: i32 = cstTextLen(arena, c0);
      let p1: usize = cstTextPtr(arena, c1);
      let l1: i32 = cstTextLen(arena, c1);
      if ((stdSliceEq(p0, l0, aPtr, aLen) && stdSliceEq(p1, l1, bPtr, bLen)) ||
          (stdSliceEq(p0, l0, bPtr, bLen) && stdSliceEq(p1, l1, aPtr, aLen))) {
        return true;
      }
    }
    return false;
  }
  let ch: CstId = n.firstChild;
  while (ch >= 0) {
    if (eqTreeHasConnectPair(arena, ch, aPtr, aLen, bPtr, bLen)) return true;
    ch = cstNextSibling(arena, ch);
  }
  return false;
}

function classHasConnectPair(tbl: MoClassTable, clsId: ClassId, aPtr: usize, aLen: i32, bPtr: usize, bLen: i32, depth: i32): bool {
  if (depth > 8 || clsId < 0) return false;
  let arena: CstArena = tbl.arena;
  let ce: MoClassEntry = moClassEntry(tbl, clsId);
  if ((ce as usize) == 0) return false;
  let mark: usize = scratchMark();
  defer scratchReset(mark);
  let sec: ClassSections = moCollectClassSections(arena, ce.cstNodeId, 32);
  for (let i: i32 = 0; i < sec.eqCount; i += 1) {
    if (eqTreeHasConnectPair(arena, sec.eqSecs[i], aPtr, aLen, bPtr, bLen)) return true;
  }
  for (let i: i32 = 0; i < sec.elCount; i += 1) {
    let ch: CstId = cstFirstChild(arena, sec.elLists[i]);
    while (ch >= 0) {
      if (moIsRule(arena, ch, CST_R_ELEMENT)) {
        let ext: CstId = moFindChildRule(arena, ch, CST_R_EXTENDS_CLAUSE);
        if (ext >= 0) {
          let ts: CstId = cstField_type(arena as usize, ext);
          if (ts < 0) ts = moFindChildRule(arena, ext, CST_R_TYPE_SPECIFIER);
          if (ts >= 0) {
            let bCls: ClassId = moLookupClass(tbl, clsId, cstTextPtr(arena, ts), cstTextLen(arena, ts));
            if (bCls >= 0 && classHasConnectPair(tbl, bCls, aPtr, aLen, bPtr, bLen, depth + 1)) return true;
          }
        }
      }
      ch = cstNextSibling(arena, ch);
    }
  }
  return false;
}

function countClassArrayDims(tbl: MoClassTable, classId: ClassId, depth: i32): i32 {
  if (depth > 8 || classId < 0) return 0;
  let arena: CstArena = tbl.arena;
  let ce: MoClassEntry = moClassEntry(tbl, classId);
  if ((ce as usize) == 0) return 0;
  let spec: CstId = moClassSpec(arena, ce.cstNodeId);
  if (spec < 0 || !moIsRule(arena, spec, CST_R_SHORT_CLASS_SPECIFIER)) return 0;
  if (moHasChildTok(arena, spec, TOK_KW_ENUMERATION)) return 0;
  let dims: CstId = moFindChildRule(arena, spec, CST_R_ARRAY_SUBSCRIPTS);
  let own: i32 = countSubscripts(arena, dims) if dims >= 0 else 0;
  let ts: CstId = moFindChildRule(arena, spec, CST_R_TYPE_SPECIFIER);
  if (ts >= 0 && !isBuiltinMoType(cstTextPtr(arena, ts), cstTextLen(arena, ts))) {
    let bCls: ClassId = moLookupClass(tbl, classId, cstTextPtr(arena, ts), cstTextLen(arena, ts));
    if (bCls >= 0 && bCls != classId) own += countClassArrayDims(tbl, bCls, depth + 1);
  }
  return own;
}

function checkRedeclEnumInNode(
  tbl: MoClassTable,
  nodeId: CstId,
  enumNameP: usize,
  enumNameL: i32,
  newEnumSpec: CstId,
  diagBufPtr: usize
): i32 {
  if (nodeId < 0) return 0;
  let arena: CstArena = tbl.arena;
  let n: CstNode = cstNode(arena, nodeId);
  let errs: i32 = 0;
  if (n.firstChild >= 0 && n.kind == CST_R_COMPONENT_REFERENCE) {
    let dotted: StrSlice = buildCompRefDottedName(arena, nodeId) if compRefHasSubscripts(arena, nodeId) else strSlice(arena.srcPtr + (n.start as usize), n.end - n.start);
    if (dotted.len > enumNameL + 1 && stdSliceEq(dotted.ptr, enumNameL, enumNameP, enumNameL) &&
        load<u8>(dotted.ptr + (enumNameL as usize)) == (46u8)) {
      let litP: usize = dotted.ptr + ((enumNameL + 1) as usize);
      let litL: i32 = dotted.len - enumNameL - 1;
      let hasDot: bool = false;
      for (let i: i32 = 0; i < litL; i += 1) {
        if (load<u8>(litP + (i as usize)) == (46u8)) { hasDot = true; break; }
      }
      if (!hasDot && !enumSpecContainsLiteral(arena, newEnumSpec, litP, litL)) {
        errs += emitDiagUnique(diagBufPtr, 2002, n.start, n.end, "Variable not found in scope." as usize, 28);
      }
    }
  }
  let ch: CstId = n.firstChild;
  while (ch >= 0) {
    errs += checkRedeclEnumInNode(tbl, ch, enumNameP, enumNameL, newEnumSpec, diagBufPtr);
    ch = cstNextSibling(arena, ch);
  }
  return errs;
}

function lintModificationNodeRec(
  tbl: MoClassTable,
  scopeClsId: ClassId,
  targetClsId: ClassId,
  targetBuiltinSemTy: i32,
  targetCompCcId: CstId,
  targetCompCdId: CstId,
  modNodeId: CstId,
  loopScope: usize,
  diagBufPtr: usize,
  seenLeafMods: usize,
  prefixPtr: usize,
  prefixLen: i32,
  allowProtected: bool,
  redeclMap: usize
): i32 {
  if (modNodeId < 0) return 0;
  let arena: CstArena = tbl.arena;
  let errs: i32 = 0;

  let argList: CstId = moFindChildRule(arena, modNodeId, CST_R_ARGUMENT_LIST);
  if (argList < 0) argList = moFindChildRule(arena, modNodeId, CST_R_ARG_OR_INH_LIST);
  if (argList < 0) return 0;

  let mark: usize = scratchMark();
  defer scratchReset(mark);
  let fBox: ptr<CompFlags> = scratchAlloc(4) as ptr<CompFlags>;
  let tyBox: ptr<i32> = scratchAlloc(4) as ptr<i32>;
  let ccBox: ptr<CstId> = scratchAlloc(4) as ptr<CstId>;
  let valClsBox: ptr<ClassId> = scratchAlloc(4) as ptr<ClassId>;

  let effBuiltinTy: i32 = targetBuiltinSemTy if (targetBuiltinSemTy != TY_CLASS && targetBuiltinSemTy != TY_RECORD) else TY_UNKNOWN;
  if (effBuiltinTy == TY_UNKNOWN && targetClsId >= 0) {
    effBuiltinTy = resolveShortBuiltinSemTy(tbl, targetClsId, 0 as ptr<ClassId>, 0);
  }
  let isExpTarget: bool = targetClsId >= 0 && moIsExpandableConnector(tbl, targetClsId);

  // Pre-scan for `break <comp>` and `redeclare` mappings so order-independent modifications work.
  let brokenSet: usize = hashMapU64New(0, 8);
  let scanArg: CstId = cstFirstChild(arena, argList);
  while (scanArg >= 0) {
    if (moIsRule(arena, scanArg, CST_R_ARGUMENT) || moIsRule(arena, scanArg, CST_R_ARG_OR_INH)) {
      let sua: UnpackedArg = moUnpackArgument(arena, scanArg);
      if (sua.valid && sua.targetName >= 0) {
        if (sua.isBreak) {
          let bid: NameId = stringInternerIntern(tbl.internerPtr, cstTextPtr(arena, sua.targetName), cstTextLen(arena, sua.targetName));
          hashMapU64Set(brokenSet, bid as u64, 1i64);
        } else if ((sua.modFlags & MO_MOD_REDECLARE) != 0 && redeclMap != 0) {
          let tyN: CstId = sua.redeclType if sua.redeclType >= 0 else sua.valCst;
          if (tyN >= 0 && !moIsTok(arena, tyN, TOK_KW_BREAK)) {
            let rCls: ClassId = moLookupClass(tbl, scopeClsId, cstTextPtr(arena, tyN), cstTextLen(arena, tyN));
            if (rCls >= 0) {
              let tid: NameId = stringInternerIntern(tbl.internerPtr, cstTextPtr(arena, sua.targetName), cstTextLen(arena, sua.targetName));
              hashMapU64Set(redeclMap, tid as u64, rCls as i64);
            }
          }
        }
      }
    }
    scanArg = cstNextSibling(arena, scanArg);
  }

  let mArgId: CstId = cstFirstChild(arena, argList);
  while (mArgId >= 0) {
    if (moIsRule(arena, mArgId, CST_R_ARGUMENT) || moIsRule(arena, mArgId, CST_R_ARG_OR_INH)) {
      if (moIsRule(arena, mArgId, CST_R_ARG_OR_INH)) {
        let inh: CstId = moFindChildRule(arena, mArgId, CST_R_INHERITANCE_MODIFICATION);
        if (inh >= 0) {
          let ceq: CstId = moFindChildRule(arena, inh, CST_R_CONNECT_EQUATION);
          if (ceq >= 0) {
            let c0: CstId = moFindChildRule(arena, ceq, CST_R_COMPONENT_REFERENCE);
            let c1: CstId = CST_NONE;
            if (c0 >= 0) {
              let nxt: CstId = cstNextSibling(arena, c0);
              while (nxt >= 0) {
                if (moIsRule(arena, nxt, CST_R_COMPONENT_REFERENCE)) { c1 = nxt; break; }
                nxt = cstNextSibling(arena, nxt);
              }
            }
            if (c0 >= 0 && c1 >= 0 && targetClsId >= 0) {
              let p0: usize = cstTextPtr(arena, c0);
              let l0: i32 = cstTextLen(arena, c0);
              let p1: usize = cstTextPtr(arena, c1);
              let l1: i32 = cstTextLen(arena, c1);
              let d0: i32 = 0;
              while (d0 < l0 && load<u8>(p0 + (d0 as usize)) != (46u8)) d0 += 1;
              let d1: i32 = 0;
              while (d1 < l1 && load<u8>(p1 + (d1 as usize)) != (46u8)) d1 += 1;
              let id0: NameId = stringInternerIntern(tbl.internerPtr, p0, d0);
              let id1: NameId = stringInternerIntern(tbl.internerPtr, p1, d1);
              let anyBroken: bool = hashMapU64Get(brokenSet, id0 as u64, 0i64) != 0 || hashMapU64Get(brokenSet, id1 as u64, 0i64) != 0;
              if (anyBroken || !classHasConnectPair(tbl, targetClsId, p0, l0, p1, l1, 0)) {
                let inhn: CstNode = cstNode(arena, inh);
                errs += emitDiagUnique(diagBufPtr, 2004, inhn.start, inhn.end, "No matching element found for break connect." as usize, 42);
              }
            }
            mArgId = cstNextSibling(arena, mArgId);
            continue;
          }
        }
      }

      let ua: UnpackedArg = moUnpackArgument(arena, mArgId);
      if (ua.valid && ua.targetName >= 0) {
        let modFlags: ModFlags = ua.modFlags;
        let redeclTypeNode: CstId = ua.redeclType;
        let targetNameNode: CstId = ua.targetName;
        let subModId: CstId = ua.subMod;
        let valCstId: CstId = ua.valCst;

        let tn: CstNode = cstNode(arena, targetNameNode);
        let mNamePtr: usize = arena.srcPtr + (tn.start as usize);
        let mNameLen: i32 = tn.end - tn.start;

        if (ua.isBreak) {
          if (effBuiltinTy != TY_UNKNOWN) {
            errs += emitDiagUnique(diagBufPtr, 2004, tn.start, tn.end, "Invalid use of break on non-component." as usize, 38);
          }
          mArgId = cstNextSibling(arena, mArgId);
          continue;
        }

        let valIsBreakTok: bool = valCstId >= 0 && moIsTok(arena, valCstId, TOK_KW_BREAK);

        let pathLen: i32 = (prefixLen + 1 + mNameLen) if prefixLen > 0 else mNameLen;
        let pathPtr: usize = scratchAlloc(pathLen if pathLen > 0 else 1);
        let pOff: i32 = 0;
        if (prefixLen > 0) {
          copySlice(pathPtr, prefixPtr, prefixLen);
          store<u8>(pathPtr + (prefixLen as usize), 46u8);
          pOff = prefixLen + 1;
        }
        copySlice(pathPtr + (pOff as usize), mNamePtr, mNameLen);
        let fullMid: NameId = stringInternerIntern(tbl.internerPtr, pathPtr, pathLen);
        if (valCstId >= 0 || subModId < 0) {
          if (hashMapU64Get(seenLeafMods, fullMid as u64, 0i64) != 0) {
            errs += emitDiagUnique(diagBufPtr, 4002, tn.start, tn.end, "Duplicate modification of element." as usize, 34);
          } else {
            hashMapU64Set(seenLeafMods, fullMid as u64, 1i64);
          }
        }

        let elemCls: ClassId = CLASS_NONE;
        let elemSemTy: i32 = TY_UNKNOWN;
        let elemBuiltinTy: i32 = TY_UNKNOWN;
        let elemCompCcId: CstId = CST_NONE;
        let elemCompCdId: CstId = CST_NONE;
        let targetFlags: CompFlags = 0;

        if (effBuiltinTy != TY_UNKNOWN) {
          if (!isBuiltinAttrForType(effBuiltinTy, mNamePtr, mNameLen)) {
            errs += emitDiagUnique(diagBufPtr, 2004, tn.start, tn.end, "Modifier target not found in class or component." as usize, 47);
          } else {
            elemSemTy = builtinAttrSemTy(effBuiltinTy, mNamePtr, mNameLen);
            if (effBuiltinTy == TY_ENUM && targetClsId >= 0) {
              let resolvedEnumCls: ClassId = moResolveClassAlias(tbl, targetClsId);
              if (moIsEnumClass(tbl, resolvedEnumCls)) elemCls = resolvedEnumCls;
            }
            if (stdSliceEq(mNamePtr, mNameLen, "start" as usize, 5) && targetCompCdId >= 0 &&
                valCstId >= 0 && !valIsBreakTok && (modFlags & MO_MOD_EACH) == 0) {
              if (!checkArrayLiteralDims(arena, targetCompCcId, targetCompCdId, valCstId)) {
                let vn: CstNode = cstNode(arena, valCstId);
                errs += emitDiagUnique(diagBufPtr, 4003, vn.start, vn.end, "Array dimension mismatch." as usize, 25);
              }
            }
            let arrDimCnt: i32 = (countCompDimsTotal(arena, targetCompCcId, targetCompCdId) if targetCompCdId >= 0 else (countSubscripts(arena, moFindChildRule(arena, targetCompCcId, CST_R_ARRAY_SUBSCRIPTS)) if targetCompCcId >= 0 else 0)) +
              (countClassArrayDims(tbl, targetClsId, 0) if targetClsId >= 0 else 0);
            if (arrDimCnt > 0 && valCstId >= 0 && !valIsBreakTok && (modFlags & MO_MOD_EACH) == 0) {
              let vRank: i32 = exprArrayRankHint(tbl, scopeClsId, valCstId);
              if (vRank == 0 || (vRank > 0 && vRank != arrDimCnt)) {
                let vn: CstNode = cstNode(arena, valCstId);
                errs += emitDiagUnique(diagBufPtr, 4003, vn.start, vn.end, "Non-array modification for array component, possibly due to missing 'each'." as usize, 75);
              }
            }
          }
        } else if (targetClsId >= 0 && !isExpTarget) {
          // Walk dotted modifier target (e.g. `p.v = 1.0`)
          let curTgtCls: ClassId = targetClsId;
          let pos: i32 = 0;
          let found: bool = true;
          let lastWasBuiltinAttr: bool = false;
          while (pos < mNameLen) {
            let sStart: i32 = pos;
            while (pos < mNameLen && (load<u8>(mNamePtr + (pos as usize)) as i32) != 46) pos += 1;
            let sLen: i32 = pos - sStart;
            if (curTgtCls < 0) {
              if (elemBuiltinTy != TY_UNKNOWN && isBuiltinAttrForType(elemBuiltinTy, mNamePtr + (sStart as usize), sLen)) {
                elemSemTy = builtinAttrSemTy(elemBuiltinTy, mNamePtr + (sStart as usize), sLen);
                elemBuiltinTy = elemSemTy;
                lastWasBuiltinAttr = true;
                if (stdSliceEq(mNamePtr + (sStart as usize), sLen, "start" as usize, 5) && elemCompCdId >= 0 &&
                    valCstId >= 0 && !valIsBreakTok && (modFlags & MO_MOD_EACH) == 0) {
                  if (!checkArrayLiteralDims(arena, elemCompCcId, elemCompCdId, valCstId)) {
                    let vn: CstNode = cstNode(arena, valCstId);
                    errs += emitDiagUnique(diagBufPtr, 4003, vn.start, vn.end, "Array dimension mismatch." as usize, 25);
                  }
                }
              } else {
                found = false;
                break;
              }
            } else {
              fBox[0] = 0;
              tyBox[0] = TY_UNKNOWN;
              let hit: ClassId = findElementInClassHierarchy(tbl, curTgtCls, mNamePtr + (sStart as usize), sLen, fBox, tyBox, 0);
              if (hit == CLASS_NONE) {
                found = false;
                break;
              }
              targetFlags = fBox[0];
              ccBox[0] = CST_NONE;
              elemCompCdId = findCompDeclNodeInClass(tbl, curTgtCls, mNamePtr + (sStart as usize), sLen, ccBox, 0);
              elemCompCcId = ccBox[0];
              if (!allowProtected && (fBox[0] & MO_PFX_PROTECTED) != 0) {
                errs += emitDiagUnique(diagBufPtr, 4005, tn.start, tn.end, "Protected element modified from outside." as usize, 40);
              }
              if ((fBox[0] & MO_PFX_FINAL) != 0) {
                errs += emitDiagUnique(diagBufPtr, 4006, tn.start, tn.end, "Trying to override final element." as usize, 33);
              }
              if (hit == CLS_BUILTIN) {
                curTgtCls = CLASS_NONE;
                elemBuiltinTy = tyBox[0];
                elemSemTy = tyBox[0];
              } else {
                if (redeclMap != 0) {
                  let hce: MoClassEntry = moClassEntry(tbl, hit);
                  if ((hce as usize) != 0) {
                    let hcName: CstId = moClassNameNode(arena, hce.cstNodeId);
                    if (hcName >= 0) {
                      let hnid: NameId = stringInternerIntern(tbl.internerPtr, cstTextPtr(arena, hcName), cstTextLen(arena, hcName));
                      let mappedCls: i64 = hashMapU64Get(redeclMap, hnid as u64, -1i64);
                      if (mappedCls >= 0) hit = mappedCls as ClassId;
                    }
                  }
                }
                curTgtCls = hit;
                elemSemTy = tyBox[0];
                let sb: i32 = resolveShortBuiltinSemTy(tbl, hit, 0 as ptr<ClassId>, 0);
                if (sb != TY_UNKNOWN) {
                  elemBuiltinTy = sb;
                  elemSemTy = sb;
                }
              }
            }
            if (pos < mNameLen && (load<u8>(mNamePtr + (pos as usize)) as i32) == 46) pos += 1;
          }
          if (!found) {
            errs += emitDiagUnique(diagBufPtr, 2004, tn.start, tn.end, "Modifier target not found in class or component." as usize, 47);
          } else if (!lastWasBuiltinAttr && curTgtCls >= 0) {
            elemCls = curTgtCls;
          }
        }

        // If `redeclare NewType comp(...)` or `redeclare model Foo = myFoo(...)`, sub-modifications apply to `NewType`/`myFoo`
        if ((modFlags & (MO_MOD_REDECLARE | MO_MOD_REPLACEABLE)) != 0) {
          let rNode: CstId = redeclTypeNode if redeclTypeNode >= 0 else (valCstId if !valIsBreakTok else CST_NONE);
          let rc: ClassId = CLASS_NONE;
          if (rNode >= 0) {
            rc = moLookupClass(tbl, scopeClsId, cstTextPtr(arena, rNode), cstTextLen(arena, rNode));
            if (rc >= 0) {
              elemCls = rc;
              elemBuiltinTy = TY_UNKNOWN;
              if (rc != scopeClsId && gLintVisited != 0) errs += lintClassRec(tbl, rc, diagBufPtr, gLintVisited);
            }
          }
          if (targetClsId >= 0) {
            if ((targetFlags & MO_PFX_CONST) != 0) {
              errs += emitDiagUniqueCstr(diagBufPtr, 4017, tn.start, tn.end, "Redeclaration of constant component is not allowed." as ptr<u8>);
            }
            if (elemCompCdId >= 0 && (targetFlags & MO_PFX_REPLACEABLE) == 0) {
              errs += emitDiagUniqueCstr(diagBufPtr, 4017, tn.start, tn.end, "Redeclaration with a new type requires element to be replaceable." as ptr<u8>);
            }
          }
          // Check `redeclare` rules in `targetClsId`:
          // 1) `redeclare type E = enumeration(...)`
          // 2) `redeclare Real R = ...` removing `parameter` from non-replaceable component
          // 3) `redeclare function f = Cos` with mismatched input parameter names
          if (targetClsId >= 0) {
            let erdArg: CstId = moFindChildRule(arena, mArgId, CST_R_ARGUMENT) if moIsRule(arena, mArgId, CST_R_ARG_OR_INH) else mArgId;
            let erd: CstId = moFindChildRule(arena, erdArg, CST_R_ELEMENT_REDECLARATION) if erdArg >= 0 else CST_NONE;
            if (erd >= 0) {
              let erpl: CstId = moFindChildRule(arena, erd, CST_R_ELEMENT_REPLACEABLE);
              let cont: CstId = erpl if erpl >= 0 else erd;
              let cc1: CstId = moFindChildRule(arena, cont, CST_R_COMPONENT_CLAUSE1);
              if (cc1 >= 0 && (targetFlags & MO_PFX_PARAM) != 0 && (targetFlags & MO_PFX_REPLACEABLE) == 0) {
                let newF: CompFlags = moCompClauseFlags(arena, cc1, erd, 0);
                if ((newF & (MO_PFX_PARAM | MO_PFX_CONST)) == 0) {
                  errs += emitDiagUniqueCstr(diagBufPtr, 4017, tn.start, tn.end, "Component variability cannot be changed by redeclare without replaceable." as ptr<u8>);
                }
              }
              let cDef: CstId = moFindChildRule(arena, cont, CST_R_CLASS_DEFINITION);
              let cSpec: CstId = moClassSpec(arena, cDef) if cDef >= 0 else CST_NONE;
              if (cSpec >= 0 && moIsRule(arena, cSpec, CST_R_SHORT_CLASS_SPECIFIER)) {
                if (moHasChildTok(arena, cSpec, TOK_KW_ENUMERATION)) {
                  let tce: MoClassEntry = moClassEntry(tbl, targetClsId);
                  if ((tce as usize) != 0) {
                    errs += checkRedeclEnumInNode(tbl, tce.cstNodeId, mNamePtr, mNameLen, cSpec, diagBufPtr);
                  }
                } else if (rc >= 0) {
                  let newFn: ClassId = moResolveClassAlias(tbl, rc);
                  let origFnRaw: ClassId = findClassMemberInHierarchy(tbl, targetClsId, mNamePtr, mNameLen, 0);
                  if (origFnRaw >= 0) {
                    let origFn: ClassId = moResolveClassAlias(tbl, origFnRaw);
                    if (moIsFunctionClass(tbl, origFn) && moIsFunctionClass(tbl, newFn) && !functionParamNamesMatch(tbl, origFn, newFn)) {
                      errs += emitDiagUniqueCstr(diagBufPtr, 3006, tn.start, tn.end, "Function arguments must match replaceable function signature." as ptr<u8>);
                    }
                  }
                }
              }
            }
          }
        }

        if (subModId >= 0) {
          errs += lintModificationNodeRec(
            tbl, scopeClsId, elemCls, elemBuiltinTy, elemCompCcId, elemCompCdId, subModId, loopScope, diagBufPtr,
            seenLeafMods, pathPtr, pathLen, false, redeclMap
          );
        }

        if (valCstId >= 0 && !valIsBreakTok && (modFlags & (MO_MOD_REDECLARE | MO_MOD_REPLACEABLE)) == 0) {
          let matchedEnumLit: bool = false;
          if (elemSemTy == TY_ENUM && elemCls >= 0) {
            let vu: CstId = moUnwrapExpr(arena, valCstId);
            if (vu >= 0 && moIsRule(arena, vu, CST_R_COMPONENT_REFERENCE) && !compRefHasSubscripts(arena, vu)) {
              let rElemCls: ClassId = moResolveClassAlias(tbl, elemCls);
              let ece: MoClassEntry = moClassEntry(tbl, rElemCls);
              let eSpec: CstId = moClassSpec(arena, ece.cstNodeId) if (ece as usize) != 0 else CST_NONE;
              if (eSpec >= 0 && enumSpecContainsLiteral(arena, eSpec, cstTextPtr(arena, vu), cstTextLen(arena, vu))) {
                matchedEnumLit = true;
              }
            }
          }
          if (!matchedEnumLit) {
            errs += lintExprWalk(tbl, scopeClsId, valCstId, loopScope, diagBufPtr);
          }
          let valTy: i32 = TY_ENUM if matchedEnumLit else inferExprSemType(tbl, scopeClsId, valCstId, loopScope, valClsBox);
          let valCls: ClassId = elemCls if matchedEnumLit else valClsBox[0];
          let valN: CstNode = cstNode(arena, valCstId);
          if (!isEmptyArrayCtor(arena, moUnwrapExpr(arena, valCstId)) &&
              !typesAreCompatible(tbl, elemSemTy, elemCls, valTy, valCls, false)) {
            errs += emitDiagUnique(diagBufPtr, 3002, valN.start, valN.end, "Type mismatch in modifier." as usize, 25);
          }
          if ((targetFlags & MO_PFX_CONST) != 0 && !exprIsConst(tbl, scopeClsId, valCstId, loopScope)) {
            errs += emitDiagUnique(diagBufPtr, 4017, valN.start, valN.end, "Component of variability CONST has binding of higher variability." as usize, 63);
          } else if ((targetFlags & MO_PFX_PARAM) != 0 && !exprIsParamOrConst(tbl, scopeClsId, valCstId, loopScope)) {
            errs += emitDiagUnique(diagBufPtr, 4017, valN.start, valN.end, "Component of variability PARAM has binding of higher variability." as usize, 63);
          }
          if (elemCompCdId >= 0 && (modFlags & MO_MOD_EACH) == 0 && !checkArrayLiteralDims(arena, elemCompCcId, elemCompCdId, valCstId)) {
            errs += emitDiagUnique(diagBufPtr, 4003, valN.start, valN.end, "Array dimension mismatch." as usize, 25);
          }
        }
      }
    }
    mArgId = cstNextSibling(arena, mArgId);
  }
  return errs;
}

function lintModificationNode(
  tbl: MoClassTable,
  scopeClsId: ClassId,
  targetClsId: ClassId,
  targetBuiltinSemTy: i32,
  targetCompCcId: CstId,
  targetCompCdId: CstId,
  modNodeId: CstId,
  loopScope: usize,
  diagBufPtr: usize,
  allowProtected: bool
): i32 {
  let seenLeafMods: usize = hashMapU64New(0, 16);
  let redeclMap: usize = hashMapU64New(0, 8);
  return lintModificationNodeRec(
    tbl, scopeClsId, targetClsId, targetBuiltinSemTy, targetCompCcId, targetCompCdId, modNodeId, loopScope, diagBufPtr,
    seenLeafMods, 0, 0, allowProtected, redeclMap
  );
}

function collectConnectorLeafItemsFromElList(
  tbl: MoClassTable,
  clsId: ClassId,
  elListId: CstId,
  isProtected: CompFlags,
  outNameIds: ptr<NameId>,
  outFlags: ptr<CompFlags>,
  outTys: ptr<i32>,
  outSubCls: ptr<ClassId>,
  maxItems: i32,
  cntBox: ptr<i32>
): void {
  if (elListId < 0) return;
  let arena: CstArena = tbl.arena;
  let elemId: CstId = cstFirstChild(arena, elListId);
  while (elemId >= 0 && cntBox[0] < maxItems) {
    if (moIsRule(arena, elemId, CST_R_ELEMENT)) {
      let ccId: CstId = moFindChildRule(arena, elemId, CST_R_COMPONENT_CLAUSE);
      if (ccId >= 0) {
        let flags: CompFlags = moCompClauseFlags(arena, ccId, elemId, isProtected);
        if ((flags & (MO_PFX_PROTECTED | MO_PFX_PARAM | MO_PFX_CONST)) == 0) {
          let tId: CstId = moCompClauseType(arena, ccId);
          let cListId: CstId = moFindChildRule(arena, ccId, CST_R_COMPONENT_LIST);
          if (tId >= 0 && cListId >= 0) {
            let tp: usize = cstTextPtr(arena, tId);
            let tl: i32 = cstTextLen(arena, tId);
            let ty: i32 = TY_UNKNOWN;
            let sc: ClassId = CLASS_NONE;
            if (isBuiltinMoType(tp, tl)) {
              ty = builtinNameToSemTy(tp, tl);
            } else {
              sc = moLookupClass(tbl, clsId, tp, tl);
              ty = classToSemTy(tbl, sc, 0 as ptr<ClassId>);
            }
            let cdId: CstId = cstFirstChild(arena, cListId);
            while (cdId >= 0 && cntBox[0] < maxItems) {
              if (moIsRule(arena, cdId, CST_R_COMPONENT_DECLARATION)) {
                let nId: CstId = moDeclNameNode(arena, cdId);
                if (nId >= 0) {
                  let idx: i32 = cntBox[0];
                  outNameIds[idx] = stringInternerIntern(tbl.internerPtr, cstTextPtr(arena, nId), cstTextLen(arena, nId));
                  outFlags[idx] = flags & (MO_PFX_FLOW | MO_PFX_STREAM);
                  outTys[idx] = ty;
                  outSubCls[idx] = sc;
                  cntBox[0] = idx + 1;
                }
              }
              cdId = cstNextSibling(arena, cdId);
            }
          }
        }
      }
    }
    elemId = cstNextSibling(arena, elemId);
  }
}

function collectConnectorLeafItems(
  tbl: MoClassTable,
  clsId: ClassId,
  outNameIds: ptr<NameId>,
  outFlags: ptr<CompFlags>,
  outTys: ptr<i32>,
  outSubCls: ptr<ClassId>,
  maxItems: i32,
  cntBox: ptr<i32>,
  depth: i32
): void {
  if (depth > 8 || clsId < 0 || cntBox[0] >= maxItems) return;
  let arena: CstArena = tbl.arena;
  let ce: MoClassEntry = moClassEntry(tbl, clsId);
  if ((ce as usize) == 0) return;

  let mark: usize = scratchMark();
  defer scratchReset(mark);
  let sec: ClassSections = moCollectClassSections(arena, ce.cstNodeId, 64);

  for (let i: i32 = 0; i < sec.elCount; i += 1) {
    let elemId: CstId = cstFirstChild(arena, sec.elLists[i]);
    while (elemId >= 0) {
      if (moIsRule(arena, elemId, CST_R_ELEMENT)) {
        let ext: CstId = moFindChildRule(arena, elemId, CST_R_EXTENDS_CLAUSE);
        if (ext >= 0) {
          let ts: CstId = cstField_type(arena as usize, ext);
          if (ts < 0) ts = moFindChildRule(arena, ext, CST_R_TYPE_SPECIFIER);
          if (ts >= 0) {
            let bCls: ClassId = moLookupClass(tbl, clsId, cstTextPtr(arena, ts), cstTextLen(arena, ts));
            if (bCls >= 0) {
              collectConnectorLeafItems(tbl, bCls, outNameIds, outFlags, outTys, outSubCls, maxItems, cntBox, depth + 1);
            }
          }
        }
      }
      elemId = cstNextSibling(arena, elemId);
    }
  }

  for (let i: i32 = 0; i < sec.elCount && cntBox[0] < maxItems; i += 1) {
    if (sec.elProt[i] == 0) {
      collectConnectorLeafItemsFromElList(tbl, clsId, sec.elLists[i], 0, outNameIds, outFlags, outTys, outSubCls, maxItems, cntBox);
    }
  }
}

function connectorsArePlugCompatible(tbl: MoClassTable, clsA: ClassId, clsB: ClassId, depth: i32): bool {
  if (depth > 6) return true;
  let rA: ClassId = moResolveClassAlias(tbl, clsA);
  let rB: ClassId = moResolveClassAlias(tbl, clsB);
  if (rA == rB) return true;

  let mark: usize = scratchMark();
  defer scratchReset(mark);
  let namesA: ptr<NameId> = scratchAlloc(64 * 4) as ptr<NameId>;
  let flagsA: ptr<CompFlags> = scratchAlloc(64 * 4) as ptr<CompFlags>;
  let tysA: ptr<i32> = scratchAlloc(64 * 4) as ptr<i32>;
  let subA: ptr<ClassId> = scratchAlloc(64 * 4) as ptr<ClassId>;
  let cntA: ptr<i32> = scratchAlloc(4) as ptr<i32>;
  cntA[0] = 0;

  let namesB: ptr<NameId> = scratchAlloc(64 * 4) as ptr<NameId>;
  let flagsB: ptr<CompFlags> = scratchAlloc(64 * 4) as ptr<CompFlags>;
  let tysB: ptr<i32> = scratchAlloc(64 * 4) as ptr<i32>;
  let subB: ptr<ClassId> = scratchAlloc(64 * 4) as ptr<ClassId>;
  let cntB: ptr<i32> = scratchAlloc(4) as ptr<i32>;
  cntB[0] = 0;

  collectConnectorLeafItems(tbl, rA, namesA, flagsA, tysA, subA, 64, cntA, 0);
  collectConnectorLeafItems(tbl, rB, namesB, flagsB, tysB, subB, 64, cntB, 0);
  if (cntA[0] != cntB[0]) return false;

  for (let i: i32 = 0; i < cntA[0]; i += 1) {
    let matched: i32 = -1;
    for (let j: i32 = 0; j < cntB[0]; j += 1) {
      if (namesA[i] == namesB[j]) { matched = j; break; }
    }
    if (matched < 0) return false;
    if (flagsA[i] != flagsB[matched]) return false;
    if (subA[i] >= 0 && subB[matched] >= 0 && moIsConnectorClass(tbl, subA[i]) && moIsConnectorClass(tbl, subB[matched])) {
      if (!connectorsArePlugCompatible(tbl, subA[i], subB[matched], depth + 1)) return false;
    } else if (!typesAreCompatible(tbl, tysA[i], subA[i], tysB[matched], subB[matched], true)) {
      return false;
    }
  }
  return true;
}

function resolveConnectOperandClass(tbl: MoClassTable, scopeClsId: ClassId, opCstId: CstId, outInsideConnectorBox: ptr<i32>): ClassId {
  if ((outInsideConnectorBox as usize) != 0) outInsideConnectorBox[0] = 0;
  let arena: CstArena = tbl.arena;
  if (!moIsRule(arena, opCstId, CST_R_COMPONENT_REFERENCE)) return CLS_SKIP;
  if (compRefHasSubscripts(arena, opCstId)) return CLS_SKIP; // Skip subscripted/complex refs from simple static check
  let mark: usize = scratchMark();
  defer scratchReset(mark);
  let curCls: ClassId = scopeClsId;
  let fBox: ptr<CompFlags> = scratchAlloc(4) as ptr<CompFlags>;
  let ch: CstId = cstFirstChild(arena, opCstId);
  while (ch >= 0) {
    if (moIsRule(arena, ch, CST_R_COMP_REF_SEG)) {
      let idNode: CstId = moFindChildRule(arena, ch, CST_R_CLASS_IDENT);
      if (idNode >= 0) {
        if (curCls < 0) return CLASS_NONE;
        if (moIsExpandableConnector(tbl, curCls)) return curCls;
        if (curCls != scopeClsId && moIsConnectorClass(tbl, curCls) && (outInsideConnectorBox as usize) != 0) {
          outInsideConnectorBox[0] = 1;
        }
        fBox[0] = 0;
        curCls = findCompTypeInClassHierarchy(tbl, curCls, cstTextPtr(arena, idNode), cstTextLen(arena, idNode), fBox, 0);
        if (curCls >= 0) curCls = findClassRedeclInExtends(tbl, scopeClsId, curCls, 0);
        if ((fBox[0] & (MO_PFX_INPUT | MO_PFX_OUTPUT)) != 0 && (outInsideConnectorBox as usize) != 0) {
          if (curCls == CLS_BUILTIN || (curCls >= 0 && resolveShortBuiltinSemTy(tbl, curCls, 0 as ptr<ClassId>, 0) != TY_UNKNOWN)) {
            outInsideConnectorBox[0] = 1;
          }
        }
      }
    }
    ch = cstNextSibling(arena, ch);
  }
  return curCls;
}

function isEmptyArrayCtor(arena: CstArena, id: CstId): bool {
  if (id < 0 || !moIsRule(arena, id, CST_R_PRIMARY)) return false;
  let fc: CstId = cstFirstChild(arena, id);
  if (moIsTok(arena, fc, TOK_LBRACE)) {
    return moFindChildRule(arena, id, CST_R_ARRAY_ARGUMENTS) < 0;
  }
  if (moIsTok(arena, fc, TOK_LBRACK)) {
    return moFindChildRule(arena, id, CST_R_MATRIX_ROWS) < 0;
  }
  return false;
}

function lintEmptyArraysWalk(tbl: MoClassTable, nodeCstId: CstId, diagBufPtr: usize): i32 {
  if (nodeCstId < 0) return 0;
  let arena: CstArena = tbl.arena;
  let n: CstNode = cstNode(arena, nodeCstId);
  let errs: i32 = 0;
  if (n.firstChild >= 0 && n.kind == CST_R_PRIMARY) {
    if (isEmptyArrayCtor(arena, nodeCstId)) {
      errs += emitDiagUnique(diagBufPtr, 1003, n.start, n.end, "Empty array constructor is not valid in Modelica." as usize, 49);
    }
  }
  let ch: CstId = n.firstChild;
  while (ch >= 0) {
    errs += lintEmptyArraysWalk(tbl, ch, diagBufPtr);
    ch = cstNextSibling(arena, ch);
  }
  return errs;
}

function isValidLhsTarget(arena: CstArena, rawNodeId: CstId): bool {
  if (rawNodeId < 0) return false;
  let nodeId: CstId = moUnwrapExpr(arena, rawNodeId);
  if (nodeId < 0) return false;
  if (moIsRule(arena, nodeId, CST_R_COMPONENT_REFERENCE)) return true;
  if (moIsRule(arena, nodeId, CST_R_PRIMARY) && moIsTok(arena, cstFirstChild(arena, nodeId), TOK_LPAREN)) {
    let oelId: CstId = moFindChildRule(arena, nodeId, CST_R_OUTPUT_EXPRESSION_LIST);
    if (oelId < 0) return false;
    let optCnt: i32 = 0;
    let ch: CstId = cstFirstChild(arena, oelId);
    while (ch >= 0) {
      if (isOptExprNode(arena, ch)) {
        optCnt += 1;
        let inner: CstId = moFindChildRule(arena, ch, CST_R_EXPRESSION);
        if (inner >= 0 && !isValidLhsTarget(arena, inner)) return false;
      }
      ch = cstNextSibling(arena, ch);
    }
    return optCnt > 0;
  }
  return false;
}

function isTuplePrimary(arena: CstArena, id: CstId): bool {
  if (id < 0 || !moIsRule(arena, id, CST_R_PRIMARY)) return false;
  if (!moIsTok(arena, cstFirstChild(arena, id), TOK_LPAREN)) return false;
  let oelId: CstId = moFindChildRule(arena, id, CST_R_OUTPUT_EXPRESSION_LIST);
  if (oelId < 0) return false;
  let optCnt: i32 = 0;
  let ch: CstId = cstFirstChild(arena, oelId);
  while (ch >= 0) {
    if (isOptExprNode(arena, ch)) optCnt += 1;
    ch = cstNextSibling(arena, ch);
  }
  return optCnt > 1;
}

function exprIsConst(tbl: MoClassTable, scopeClsId: ClassId, rawExprId: CstId, loopScope: usize): bool {
  if (rawExprId < 0) return true;
  let arena: CstArena = tbl.arena;
  let exprId: CstId = moUnwrapExpr(arena, rawExprId);
  if (exprId < 0) return true;
  let n: CstNode = cstNode(arena, exprId);

  if (n.firstChild < 0) {
    if (n.end > n.start && n.kind == TOK_KW_TIME) return false;
    return true;
  }

  let k: RuleKind = n.kind;
  let mark: usize = scratchMark();
  defer scratchReset(mark);

  if (k == CST_R_COMPONENT_REFERENCE) {
    if (!compRefHasSubscripts(arena, exprId)) {
      let p: usize = arena.srcPtr + (n.start as usize);
      let l: i32 = n.end - n.start;
      if (stdSliceEq(p, l, "time" as usize, 4)) return false;
      let fid: NameId = stringInternerIntern(tbl.internerPtr, p, l);
      if (loopScope != 0 && hashMapU64Get(loopScope, fid as u64, 0i64) > 0) return true;
      let fBox: ptr<CompFlags> = scratchAlloc(4) as ptr<CompFlags>;
      fBox[0] = 0;
      let hit: ClassId = findElementInClassHierarchy(tbl, scopeClsId, p, l, fBox, 0 as ptr<i32>, 0);
      if (hit == CLASS_NONE) {
        let dotHit: ClassId = resolveDottedVarInScopeFull(
          tbl, scopeClsId, p, l, loopScope, 0 as ptr<i32>, 0 as ptr<ClassId>, 0 as ptr<i32>, 0 as ptr<ClassId>, fBox
        );
        if (dotHit == CLASS_NONE || dotHit == CLS_SKIP) { scratchReset(mark); return true; }
        let resC: bool = (fBox[0] & MO_PFX_CONST) != 0;
        scratchReset(mark);
        return resC;
      }
      let resC: bool = (fBox[0] & MO_PFX_CONST) != 0;
      scratchReset(mark);
      return resC;
    }
    let dotted: StrSlice = buildCompRefDottedName(arena, exprId);
    let fBox: ptr<CompFlags> = scratchAlloc(4) as ptr<CompFlags>;
    fBox[0] = 0;
    let hit: ClassId = findElementInClassHierarchy(tbl, scopeClsId, dotted.ptr, dotted.len, fBox, 0 as ptr<i32>, 0);
    if (hit != CLASS_NONE && (fBox[0] & MO_PFX_CONST) == 0) return false;
    let segCh: CstId = n.firstChild;
    while (segCh >= 0) {
      if (moIsRule(arena, segCh, CST_R_COMP_REF_SEG)) {
        let dimsId: CstId = moFindChildRule(arena, segCh, CST_R_ARRAY_SUBSCRIPTS);
        if (dimsId >= 0 && !exprIsConst(tbl, scopeClsId, dimsId, loopScope)) return false;
      }
      segCh = cstNextSibling(arena, segCh);
    }
    return true;
  }

  if (k == CST_R_PRIMARY) {
    let fc: CstId = n.firstChild;
    if (moIsTok(arena, fc, TOK_KW_DER) || moIsTok(arena, fc, TOK_KW_INITIAL)) return false;
    if (moIsRule(arena, fc, CST_R_COMPONENT_REFERENCE)) {
      let callArgsId: CstId = moFindChildRule(arena, exprId, CST_R_FUNCTION_CALL_ARGS);
      if (callArgsId >= 0) {
        let cp: usize = cstTextPtr(arena, fc);
        let cl: i32 = cstTextLen(arena, fc);
        if (stdSliceEq(cp, cl, "initial" as usize, 7) || stdSliceEq(cp, cl, "terminal" as usize, 8) ||
            stdSliceEq(cp, cl, "sample" as usize, 6) || stdSliceEq(cp, cl, "edge" as usize, 4) ||
            stdSliceEq(cp, cl, "change" as usize, 6) || stdSliceEq(cp, cl, "der" as usize, 3) ||
            stdSliceEq(cp, cl, "pre" as usize, 3)) {
          return false;
        }
        return exprIsConst(tbl, scopeClsId, callArgsId, loopScope);
      }
      return exprIsConst(tbl, scopeClsId, fc, loopScope);
    }
  }

  let ch: CstId = n.firstChild;
  while (ch >= 0) {
    if (!exprIsConst(tbl, scopeClsId, ch, loopScope)) return false;
    ch = cstNextSibling(arena, ch);
  }
  return true;
}

function exprIsParamOrConst(tbl: MoClassTable, scopeClsId: ClassId, rawExprId: CstId, loopScope: usize): bool {
  if (rawExprId < 0) return true;
  let arena: CstArena = tbl.arena;
  let exprId: CstId = moUnwrapExpr(arena, rawExprId);
  if (exprId < 0) return true;
  let n: CstNode = cstNode(arena, exprId);

  if (n.firstChild < 0) {
    if (n.end > n.start && n.kind == TOK_KW_TIME) return false;
    return true;
  }

  let k: RuleKind = n.kind;
  let mark: usize = scratchMark();
  defer scratchReset(mark);

  if (k == CST_R_COMPONENT_REFERENCE) {
    if (!compRefHasSubscripts(arena, exprId)) {
      let p: usize = arena.srcPtr + (n.start as usize);
      let l: i32 = n.end - n.start;
      if (stdSliceEq(p, l, "time" as usize, 4)) return false;
      let fid: NameId = stringInternerIntern(tbl.internerPtr, p, l);
      if (loopScope != 0 && hashMapU64Get(loopScope, fid as u64, 0i64) > 0) return true;
      let fBox: ptr<CompFlags> = scratchAlloc(4) as ptr<CompFlags>;
      fBox[0] = 0;
      let hit: ClassId = findElementInClassHierarchy(tbl, scopeClsId, p, l, fBox, 0 as ptr<i32>, 0);
      if (hit == CLASS_NONE) return true; // unknown symbol handled elsewhere
      return (fBox[0] & (MO_PFX_PARAM | MO_PFX_CONST)) != 0;
    }
    // Check base identifier and subscript expressions
    let dotted: StrSlice = buildCompRefDottedName(arena, exprId);
    let fBox: ptr<CompFlags> = scratchAlloc(4) as ptr<CompFlags>;
    fBox[0] = 0;
    let hit: ClassId = findElementInClassHierarchy(tbl, scopeClsId, dotted.ptr, dotted.len, fBox, 0 as ptr<i32>, 0);
    if (hit != CLASS_NONE && (fBox[0] & (MO_PFX_PARAM | MO_PFX_CONST)) == 0) return false;
    let segCh: CstId = n.firstChild;
    while (segCh >= 0) {
      if (moIsRule(arena, segCh, CST_R_COMP_REF_SEG)) {
        let dimsId: CstId = moFindChildRule(arena, segCh, CST_R_ARRAY_SUBSCRIPTS);
        if (dimsId >= 0 && !exprIsParamOrConst(tbl, scopeClsId, dimsId, loopScope)) return false;
      }
      segCh = cstNextSibling(arena, segCh);
    }
    return true;
  }

  if (k == CST_R_PRIMARY) {
    let fc: CstId = n.firstChild;
    if (moIsTok(arena, fc, TOK_KW_DER) || moIsTok(arena, fc, TOK_KW_INITIAL)) return false;
    if (moIsRule(arena, fc, CST_R_COMPONENT_REFERENCE)) {
      let callArgsId: CstId = moFindChildRule(arena, exprId, CST_R_FUNCTION_CALL_ARGS);
      if (callArgsId >= 0) {
        let cp: usize = cstTextPtr(arena, fc);
        let cl: i32 = cstTextLen(arena, fc);
        if (stdSliceEq(cp, cl, "initial" as usize, 7) || stdSliceEq(cp, cl, "terminal" as usize, 8) ||
            stdSliceEq(cp, cl, "sample" as usize, 6) || stdSliceEq(cp, cl, "edge" as usize, 4) ||
            stdSliceEq(cp, cl, "change" as usize, 6) || stdSliceEq(cp, cl, "der" as usize, 3) ||
            stdSliceEq(cp, cl, "pre" as usize, 3)) {
          return false;
        }
        return exprIsParamOrConst(tbl, scopeClsId, callArgsId, loopScope);
      }
      return exprIsParamOrConst(tbl, scopeClsId, fc, loopScope);
    }
  }

  let ch: CstId = n.firstChild;
  while (ch >= 0) {
    if (!exprIsParamOrConst(tbl, scopeClsId, ch, loopScope)) return false;
    ch = cstNextSibling(arena, ch);
  }
  return true;
}

function lintIfBranchCond(
  tbl: MoClassTable,
  scopeClsId: ClassId,
  condId: CstId,
  isWhenNode: bool,
  inNonParamIf: bool,
  loopScope: usize,
  diagBufPtr: usize,
  outNonParamBox: ptr<i32>
): i32 {
  let errs: i32 = lintExprWalk(tbl, scopeClsId, condId, loopScope, diagBufPtr);
  let condNonParam: bool = !isWhenNode && !exprIsParamOrConst(tbl, scopeClsId, condId, loopScope);
  if ((outNonParamBox as usize) != 0) outNonParamBox[0] = 1 if (inNonParamIf || condNonParam) else 0;
  return errs;
}

function evalStaticIntExpr(tbl: MoClassTable, scopeClsId: ClassId, nodeId: CstId, okBox: ptr<i32>, depth: i32): i32 {
  okBox[0] = 0;
  if (nodeId < 0 || depth > 8) return 0;
  let arena: CstArena = tbl.arena;
  let u: CstId = moUnwrapExpr(arena, nodeId);
  if (u < 0) return 0;
  let litV: i32 = parseStaticSignedIntExpr(arena, u, okBox);
  if (okBox[0] != 0) return litV;

  if (moIsRule(arena, u, CST_R_PRIMARY) && moIsTok(arena, cstFirstChild(arena, u), TOK_LPAREN)) {
    let oel: CstId = moFindChildRule(arena, u, CST_R_OUTPUT_EXPRESSION_LIST);
    if (oel >= 0) {
      let ex: CstId = moFindChildRule(arena, oel, CST_R_EXPRESSION);
      if (ex >= 0) return evalStaticIntExpr(tbl, scopeClsId, ex, okBox, depth + 1);
    }
    return 0;
  }

  if (moIsRule(arena, u, CST_R_ARITHMETIC_EXPR)) {
    let ch: CstId = cstFirstChild(arena, u);
    let sign: i32 = 1;
    if (ch >= 0 && moIsRule(arena, ch, CST_R_ADD_OP) && cstTextLen(arena, ch) == 1) {
      let opC: i32 = load<u8>(cstTextPtr(arena, ch)) as i32;
      if (opC == 45) sign = -1;
      ch = cstNextSibling(arena, ch);
    }
    if (ch < 0) return 0;
    let acc: i32 = evalStaticIntExpr(tbl, scopeClsId, ch, okBox, depth + 1);
    if (okBox[0] == 0) return 0;
    acc = acc * sign;
    let opN: CstId = cstNextSibling(arena, ch);
    while (opN >= 0) {
      let rhs: CstId = cstNextSibling(arena, opN);
      if (rhs < 0) break;
      let opK: TokKind = moFirstLeafKind(arena, opN);
      let rv: i32 = evalStaticIntExpr(tbl, scopeClsId, rhs, okBox, depth + 1);
      if (okBox[0] == 0) return 0;
      if (opK == TOK_PLUS) acc += rv;
      else if (opK == TOK_MINUS) acc -= rv;
      else { okBox[0] = 0; return 0; }
      opN = cstNextSibling(arena, rhs);
    }
    okBox[0] = 1;
    return acc;
  }

  if (moIsRule(arena, u, CST_R_TERM)) {
    let ch: CstId = cstFirstChild(arena, u);
    if (ch < 0) return 0;
    let acc: i32 = evalStaticIntExpr(tbl, scopeClsId, ch, okBox, depth + 1);
    if (okBox[0] == 0) return 0;
    let opN: CstId = cstNextSibling(arena, ch);
    while (opN >= 0) {
      let rhs: CstId = cstNextSibling(arena, opN);
      if (rhs < 0) break;
      let opK: TokKind = moFirstLeafKind(arena, opN);
      let rv: i32 = evalStaticIntExpr(tbl, scopeClsId, rhs, okBox, depth + 1);
      if (okBox[0] == 0) return 0;
      if (opK == TOK_STAR) acc *= rv;
      else if (opK == TOK_SLASH && rv != 0) acc /= rv;
      else { okBox[0] = 0; return 0; }
      opN = cstNextSibling(arena, rhs);
    }
    okBox[0] = 1;
    return acc;
  }

  if (moIsRule(arena, u, CST_R_COMPONENT_REFERENCE) && !compRefHasSubscripts(arena, u)) {
    let p: usize = cstTextPtr(arena, u);
    let len: i32 = cstTextLen(arena, u);
    for (let i: i32 = 0; i < len; i += 1) {
      if ((load<u8>(p + (i as usize)) as i32) == 46) return 0;
    }
    let mark: usize = scratchMark();
    defer scratchReset(mark);
    let ccBox: ptr<CstId> = scratchAlloc(4) as ptr<CstId>;
    ccBox[0] = CST_NONE;
    let cdId: CstId = findCompDeclNodeInClass(tbl, scopeClsId, p, len, ccBox, 0);
    if (cdId >= 0 && ccBox[0] >= 0) {
      let fl: CompFlags = moCompClauseFlags(arena, ccBox[0], CST_NONE, 0);
      if ((fl & (MO_PFX_PARAM | MO_PFX_CONST)) != 0) {
        let mId: CstId = moDeclMod(arena, cdId);
        let bId: CstId = moModBindingExpr(arena, mId) if mId >= 0 else CST_NONE;
        if (bId >= 0) return evalStaticIntExpr(tbl, scopeClsId, bId, okBox, depth + 1);
      }
    }
  }
  okBox[0] = 0;
  return 0;
}

function appendStaticDimsInScope(
  tbl: MoClassTable,
  scopeClsId: ClassId,
  subsId: CstId,
  outDims: ptr<i32>,
  ndimBox: ptr<i32>,
  maxDims: i32
): bool {
  if (subsId < 0) return true;
  let arena: CstArena = tbl.arena;
  let mark: usize = scratchMark();
  defer scratchReset(mark);
  let okBox: ptr<i32> = scratchAlloc(4) as ptr<i32>;
  let ch: CstId = cstFirstChild(arena, subsId);
  while (ch >= 0) {
    if (moIsRule(arena, ch, CST_R_SUBSCRIPT)) {
      if (ndimBox[0] >= maxDims) return false;
      if (moHasChildTok(arena, ch, TOK_COLON)) {
        outDims[ndimBox[0]] = -1;
        ndimBox[0] += 1;
      } else {
        let iv: i32 = evalStaticIntExpr(tbl, scopeClsId, ch, okBox, 0);
        outDims[ndimBox[0]] = iv if (okBox[0] != 0 && iv >= 0) else -1;
        ndimBox[0] += 1;
      }
    }
    ch = cstNextSibling(arena, ch);
  }
  return true;
}

function exprContainsTime(arena: CstArena, nodeId: CstId): bool {
  if (nodeId < 0) return false;
  let n: CstNode = cstNode(arena, nodeId);
  if (n.kind == TOK_KW_TIME) return true;
  let ch: CstId = n.firstChild;
  while (ch >= 0) {
    if (exprContainsTime(arena, ch)) return true;
    ch = cstNextSibling(arena, ch);
  }
  return false;
}

function parseStaticSignedIntExpr(arena: CstArena, nodeId: CstId, okBox: ptr<i32>): i32 {
  okBox[0] = 0;
  let u: CstId = moUnwrapExpr(arena, nodeId);
  if (u < 0) return 0;
  if (moIsTok(arena, u, LEX_INT)) {
    let p: usize = cstTextPtr(arena, u);
    let len: i32 = cstTextLen(arena, u);
    if (len <= 0) return 0;
    let v: i32 = 0;
    for (let i: i32 = 0; i < len; i += 1) {
      let c: i32 = load<u8>(p + (i as usize)) as i32;
      if (c < 48 || c > 57) return 0;
      v = v * 10 + (c - 48);
    }
    okBox[0] = 1;
    return v;
  }
  if (moIsRule(arena, u, CST_R_ARITHMETIC_EXPR)) {
    let ch0: CstId = cstFirstChild(arena, u);
    if (ch0 >= 0 && moIsRule(arena, ch0, CST_R_ADD_OP) && cstTextLen(arena, ch0) == 1) {
      let opCh: i32 = load<u8>(cstTextPtr(arena, ch0)) as i32;
      let ch1: CstId = cstNextSibling(arena, ch0);
      if (ch1 >= 0 && cstNextSibling(arena, ch1) < 0 && (opCh == 45 || opCh == 43)) {
        let subV: i32 = parseStaticSignedIntExpr(arena, ch1, okBox);
        if (okBox[0] != 0) return -subV if opCh == 45 else subV;
      }
    }
  }
  return 0;
}

function checkConnectSubscripts(
  tbl: MoClassTable,
  scopeClsId: ClassId,
  opCstId: CstId,
  spanStart: i32,
  spanEnd: i32,
  diagBufPtr: usize
): i32 {
  let arena: CstArena = tbl.arena;
  let errs: i32 = 0;
  let mark: usize = scratchMark();
  defer scratchReset(mark);
  let ccBox: ptr<CstId> = scratchAlloc(4) as ptr<CstId>;
  let dims: ptr<i32> = scratchAlloc(16) as ptr<i32>;
  let ndimBox: ptr<i32> = scratchAlloc(4) as ptr<i32>;
  let okBox: ptr<i32> = scratchAlloc(4) as ptr<i32>;

  let curCls: ClassId = scopeClsId;
  let ch: CstId = cstFirstChild(arena, opCstId);
  while (ch >= 0 && curCls >= 0) {
    if (moIsRule(arena, ch, CST_R_COMP_REF_SEG)) {
      let idNode: CstId = moFindChildRule(arena, ch, CST_R_CLASS_IDENT);
      let subsId: CstId = moFindChildRule(arena, ch, CST_R_ARRAY_SUBSCRIPTS);
      if (idNode >= 0) {
        let idP: usize = cstTextPtr(arena, idNode);
        let idL: i32 = cstTextLen(arena, idNode);
        ccBox[0] = CST_NONE;
        let cdId: CstId = findCompDeclNodeInClass(tbl, curCls, idP, idL, ccBox, 0);
        if (subsId >= 0 && cdId >= 0 && ccBox[0] >= 0) {
          let totalDims: i32 = countCompDimsTotal(arena, ccBox[0], cdId);
          ndimBox[0] = 0;
          let dd: CstId = moDeclDims(arena, cdId);
          let okDims: bool = appendStaticDimsFromNode(arena, dd, dims, ndimBox, 4) if dd >= 0 else true;
          if (okDims) {
            let ccDims: CstId = moFindChildRule(arena, ccBox[0], CST_R_ARRAY_SUBSCRIPTS);
            if (ccDims >= 0) okDims = appendStaticDimsFromNode(arena, ccDims, dims, ndimBox, 4);
          }
          if (okDims && ndimBox[0] > 0 && ndimBox[0] == totalDims) {
            let di: i32 = 0;
            let sch: CstId = cstFirstChild(arena, subsId);
            while (sch >= 0 && di < ndimBox[0]) {
              if (moIsRule(arena, sch, CST_R_SUBSCRIPT)) {
                let dSz: i32 = dims[di];
                let u: CstId = moUnwrapExpr(arena, sch);
                let iv: i32 = parseStaticSignedIntExpr(arena, u, okBox);
                if (okBox[0] != 0) {
                  if (iv < 1 || iv > dSz) {
                    errs += emitDiagUniqueCstr(diagBufPtr, 4008, spanStart, spanEnd, "Subscript out of bounds in connect." as ptr<u8>);
                  }
                } else if (u >= 0 && moIsRule(arena, u, CST_R_SIMPLE_EXPRESSION)) {
                  let hasColon: bool = moHasChildTok(arena, u, TOK_COLON);
                  if (hasColon) {
                    let firstExp: CstId = CST_NONE;
                    let lastExp: CstId = CST_NONE;
                    let rc: CstId = cstFirstChild(arena, u);
                    while (rc >= 0) {
                      if (!moIsTok(arena, rc, TOK_COLON)) {
                        if (firstExp < 0) firstExp = rc;
                        lastExp = rc;
                      }
                      rc = cstNextSibling(arena, rc);
                    }
                    let aV: i32 = parseStaticSignedIntExpr(arena, firstExp, okBox) if firstExp >= 0 else 0;
                    let aOk: bool = okBox[0] != 0;
                    let bV: i32 = parseStaticSignedIntExpr(arena, lastExp, okBox) if lastExp >= 0 else 0;
                    let bOk: bool = okBox[0] != 0;
                    if (aOk && bOk && aV <= bV && (aV < 1 || bV > dSz)) {
                      errs += emitDiagUniqueCstr(diagBufPtr, 4008, spanStart, spanEnd, "Subscript out of bounds in connect." as ptr<u8>);
                    }
                  }
                } else if (u >= 0 && moIsRule(arena, u, CST_R_PRIMARY) && moIsTok(arena, cstFirstChild(arena, u), TOK_LBRACE)) {
                  let aaId: CstId = moFindChildRule(arena, u, CST_R_ARRAY_ARGUMENTS);
                  if (aaId >= 0) {
                    let ach: CstId = cstFirstChild(arena, aaId);
                    while (ach >= 0) {
                      if (moIsRule(arena, ach, CST_R_EXPRESSION)) {
                        let ev: i32 = parseStaticSignedIntExpr(arena, ach, okBox);
                        if (okBox[0] != 0 && (ev < 1 || ev > dSz)) {
                          errs += emitDiagUniqueCstr(diagBufPtr, 4008, spanStart, spanEnd, "Subscript out of bounds in connect." as ptr<u8>);
                          break;
                        }
                      }
                      ach = cstNextSibling(arena, ach);
                    }
                  }
                }
                di += 1;
              }
              sch = cstNextSibling(arena, sch);
            }
          }
        }
        curCls = findCompTypeInClassHierarchy(tbl, curCls, idP, idL, 0 as ptr<CompFlags>, 0);
        if (curCls >= 0) curCls = findClassRedeclInExtends(tbl, scopeClsId, curCls, 0);
      }
    }
    ch = cstNextSibling(arena, ch);
  }
  return errs;
}

function countFunctionOutputs(tbl: MoClassTable, fnClsId: ClassId, depth: i32): i32 {
  if (fnClsId < 0 || depth > 8) return 0;
  let resolved: ClassId = moResolveClassAlias(tbl, fnClsId);
  let ce: MoClassEntry = moClassEntry(tbl, resolved);
  if ((ce as usize) == 0) return 0;
  let arena: CstArena = tbl.arena;
  let spec: CstId = moClassSpec(arena, ce.cstNodeId);
  if (spec < 0 || !moIsRule(arena, spec, CST_R_LONG_CLASS_SPECIFIER)) return 0;
  let mark: usize = scratchMark();
  defer scratchReset(mark);
  let sec: ClassSections = moCollectClassSections(arena, ce.cstNodeId, 64);
  let cnt: i32 = 0;
  for (let i: i32 = 0; i < sec.elCount; i += 1) {
    let elemId: CstId = cstFirstChild(arena, sec.elLists[i]);
    while (elemId >= 0) {
      if (moIsRule(arena, elemId, CST_R_ELEMENT)) {
        let ccId: CstId = moFindChildRule(arena, elemId, CST_R_COMPONENT_CLAUSE);
        if (ccId >= 0) {
          let fl: CompFlags = moCompClauseFlags(arena, ccId, elemId, sec.elProt[i]);
          if ((fl & MO_PFX_OUTPUT) != 0) {
            let cListId: CstId = moFindChildRule(arena, ccId, CST_R_COMPONENT_LIST);
            let cdId: CstId = cstFirstChild(arena, cListId) if cListId >= 0 else CST_NONE;
            while (cdId >= 0) {
              if (moIsRule(arena, cdId, CST_R_COMPONENT_DECLARATION)) cnt += 1;
              cdId = cstNextSibling(arena, cdId);
            }
          }
        } else {
          let ext: CstId = moFindChildRule(arena, elemId, CST_R_EXTENDS_CLAUSE);
          if (ext >= 0) {
            let ts: CstId = cstField_type(arena as usize, ext);
            if (ts < 0) ts = moFindChildRule(arena, ext, CST_R_TYPE_SPECIFIER);
            if (ts >= 0) {
              let bCls: ClassId = moLookupClass(tbl, resolved, cstTextPtr(arena, ts), cstTextLen(arena, ts));
              if (bCls >= 0) cnt += countFunctionOutputs(tbl, bCls, depth + 1);
            }
          }
        }
      }
      elemId = cstNextSibling(arena, elemId);
    }
  }
  return cnt;
}

function compRefFirstSegFlags(tbl: MoClassTable, scopeClsId: ClassId, crefId: CstId): CompFlags {
  let arena: CstArena = tbl.arena;
  let seg: CstId = moFindChildRule(arena, crefId, CST_R_COMP_REF_SEG);
  if (seg < 0) return 0;
  let idNode: CstId = moFindChildRule(arena, seg, CST_R_CLASS_IDENT);
  if (idNode < 0) return 0;
  let mark: usize = scratchMark();
  defer scratchReset(mark);
  let fBox: ptr<CompFlags> = scratchAlloc(4) as ptr<CompFlags>;
  fBox[0] = 0;
  let hit: ClassId = findElementInClassHierarchy(tbl, scopeClsId, cstTextPtr(arena, idNode), cstTextLen(arena, idNode), fBox, 0 as ptr<i32>, 0);
  return fBox[0] if hit != CLASS_NONE else 0;
}

function applyConnRedeclOverrides(
  tbl: MoClassTable,
  scopeClsId: ClassId,
  crefId: CstId,
  outNameIds: ptr<NameId>,
  outFlags: ptr<CompFlags>,
  cnt: i32
): void {
  if (crefId < 0 || cnt <= 0) return;
  let arena: CstArena = tbl.arena;
  let seg: CstId = moFindChildRule(arena, crefId, CST_R_COMP_REF_SEG);
  if (seg < 0) return;
  let idNode: CstId = moFindChildRule(arena, seg, CST_R_CLASS_IDENT);
  if (idNode < 0 || cstNextSibling(arena, seg) >= 0) return;
  let mark: usize = scratchMark();
  let cdId: CstId = findCompDeclNodeInClass(tbl, scopeClsId, cstTextPtr(arena, idNode), cstTextLen(arena, idNode), 0 as ptr<CstId>, 0);
  if (cdId >= 0) {
    let modId: CstId = moDeclMod(arena, cdId);
    let cmod: CstId = moModClassMod(arena, modId) if modId >= 0 else CST_NONE;
    let argList: CstId = moFindChildRule(arena, cmod, CST_R_ARGUMENT_LIST) if cmod >= 0 else CST_NONE;
    let argId: CstId = cstFirstChild(arena, argList) if argList >= 0 else CST_NONE;
    while (argId >= 0) {
      if (moIsRule(arena, argId, CST_R_ARGUMENT)) {
        let ua: UnpackedArg = moUnpackArgument(arena, argId);
        let erd: CstId = moFindChildRule(arena, argId, CST_R_ELEMENT_REDECLARATION);
        if (ua.valid && (ua.modFlags & MO_MOD_REDECLARE) != 0 && ua.targetName >= 0 && erd >= 0) {
          let erpl: CstId = moFindChildRule(arena, erd, CST_R_ELEMENT_REPLACEABLE);
          let cont: CstId = erpl if erpl >= 0 else erd;
          let cc1: CstId = moFindChildRule(arena, cont, CST_R_COMPONENT_CLAUSE1);
          if (cc1 >= 0) {
            let nid: NameId = stringInternerIntern(tbl.internerPtr, cstTextPtr(arena, ua.targetName), cstTextLen(arena, ua.targetName));
            let newFl: CompFlags = moCompClauseFlags(arena, cc1, erd, 0) & (MO_PFX_FLOW | MO_PFX_STREAM);
            for (let i: i32 = 0; i < cnt; i += 1) {
              if (outNameIds[i] == nid) outFlags[i] = newFl;
            }
          }
        }
      }
      argId = cstNextSibling(arena, argId);
    }
  }
  scratchReset(mark);
}

function hasRedeclFlowMismatchOnConnect(
  tbl: MoClassTable,
  scopeClsId: ClassId,
  c0: CstId,
  cls0: ClassId,
  c1: CstId,
  cls1: ClassId
): bool {
  let mark: usize = scratchMark();
  let namesA: ptr<NameId> = scratchAlloc(64 * 4) as ptr<NameId>;
  let flagsA: ptr<CompFlags> = scratchAlloc(64 * 4) as ptr<CompFlags>;
  let tysA: ptr<i32> = scratchAlloc(64 * 4) as ptr<i32>;
  let subA: ptr<ClassId> = scratchAlloc(64 * 4) as ptr<ClassId>;
  let cntA: ptr<i32> = scratchAlloc(4) as ptr<i32>;
  let namesB: ptr<NameId> = scratchAlloc(64 * 4) as ptr<NameId>;
  let flagsB: ptr<CompFlags> = scratchAlloc(64 * 4) as ptr<CompFlags>;
  let tysB: ptr<i32> = scratchAlloc(64 * 4) as ptr<i32>;
  let subB: ptr<ClassId> = scratchAlloc(64 * 4) as ptr<ClassId>;
  let cntB: ptr<i32> = scratchAlloc(4) as ptr<i32>;
  cntA[0] = 0;
  cntB[0] = 0;
  collectConnectorLeafItems(tbl, moResolveClassAlias(tbl, cls0), namesA, flagsA, tysA, subA, 64, cntA, 0);
  collectConnectorLeafItems(tbl, moResolveClassAlias(tbl, cls1), namesB, flagsB, tysB, subB, 64, cntB, 0);
  applyConnRedeclOverrides(tbl, scopeClsId, c0, namesA, flagsA, cntA[0]);
  applyConnRedeclOverrides(tbl, scopeClsId, c1, namesB, flagsB, cntB[0]);
  let mismatch: bool = false;
  if (cntA[0] == cntB[0]) {
    for (let i: i32 = 0; i < cntA[0]; i += 1) {
      for (let j: i32 = 0; j < cntB[0]; j += 1) {
        if (namesA[i] == namesB[j] && flagsA[i] != flagsB[j]) {
          mismatch = true;
          break;
        }
      }
      if (mismatch) break;
    }
  }
  scratchReset(mark);
  return mismatch;
}

function lintEqOrAlgItem(
  tbl: MoClassTable,
  scopeClsId: ClassId,
  itemId: CstId,
  isAlg: bool,
  inWhen: bool,
  inInitial: bool,
  inNonParamIf: bool,
  loopScope: usize,
  diagBufPtr: usize
): i32 {
  if (itemId < 0) return 0;
  let arena: CstArena = tbl.arena;
  let eqn: CstNode = cstNode(arena, itemId);
  if (eqn.firstChild < 0) return 0;
  let k: RuleKind = eqn.kind;
  let errs: i32 = 0;

  let mark: usize = scratchMark();
  defer scratchReset(mark);

  if (k == CST_R_SOME_EQUATION) {
    let fc: CstId = eqn.firstChild;
    let fcn: CstNode = cstNode(arena, fc);
    if (fcn.firstChild >= 0 && fcn.kind == CST_R_CONNECT_EQUATION) {
      if (inInitial) {
        errs += emitDiagUniqueCstr(diagBufPtr, 4024, fcn.start, fcn.end, "Connect equations are not allowed in initial equation sections." as ptr<u8>);
      }
      if (inWhen) {
        errs += emitDiagUniqueCstr(diagBufPtr, 4023, fcn.start, fcn.end, "connect may not be used inside when-equations." as ptr<u8>);
      }
      if (inNonParamIf) {
        errs += emitDiagUniqueCstr(diagBufPtr, 4025, fcn.start, fcn.end, "connect may not be used inside if-equations with non-parametric conditions." as ptr<u8>);
      }
      let c0: CstId = moFindChildRule(arena, fc, CST_R_COMPONENT_REFERENCE);
      let c1: CstId = CST_NONE;
      if (c0 >= 0) {
        let nxt: CstId = cstNextSibling(arena, c0);
        while (nxt >= 0) {
          if (moIsRule(arena, nxt, CST_R_COMPONENT_REFERENCE)) { c1 = nxt; break; }
          nxt = cstNextSibling(arena, nxt);
        }
      }
      let inConnBox0: ptr<i32> = scratchAlloc(4) as ptr<i32>;
      let cls0: ClassId = resolveConnectOperandClass(tbl, scopeClsId, c0, inConnBox0) if c0 >= 0 else CLS_SKIP;
      if (cls0 == CLASS_NONE) {
        let c0n: CstNode = cstNode(arena, c0);
        errs += emitDiagUnique(diagBufPtr, 2002, c0n.start, c0n.end, "Variable not found in scope." as usize, 28);
      } else if ((cls0 == CLS_BUILTIN && inConnBox0[0] == 0) || (cls0 >= 0 && !moIsConnectorClass(tbl, cls0) && !moIsExpandableConnector(tbl, cls0))) {
        let c0n: CstNode = cstNode(arena, c0);
        errs += emitDiagUnique(diagBufPtr, 3004, c0n.start, c0n.end, "Element in connect() is not a connector." as usize, 40);
      }
      let cls1: ClassId = CLS_SKIP;
      let inConnBox1: ptr<i32> = scratchAlloc(4) as ptr<i32>;
      if (c1 >= 0) {
        cls1 = resolveConnectOperandClass(tbl, scopeClsId, c1, inConnBox1);
        if (cls1 == CLASS_NONE) {
          let c1n: CstNode = cstNode(arena, c1);
          errs += emitDiagUnique(diagBufPtr, 2002, c1n.start, c1n.end, "Variable not found in scope." as usize, 28);
        } else if ((cls1 == CLS_BUILTIN && inConnBox1[0] == 0) || (cls1 >= 0 && !moIsConnectorClass(tbl, cls1) && !moIsExpandableConnector(tbl, cls1))) {
          let c1n: CstNode = cstNode(arena, c1);
          errs += emitDiagUnique(diagBufPtr, 3004, c1n.start, c1n.end, "Element in connect() is not a connector." as usize, 40);
        }
      }
      if (c0 >= 0 && compRefHasSubscripts(arena, c0)) {
        errs += checkConnectSubscripts(tbl, scopeClsId, c0, fcn.start, fcn.end, diagBufPtr);
      }
      if (c1 >= 0 && compRefHasSubscripts(arena, c1)) {
        errs += checkConnectSubscripts(tbl, scopeClsId, c1, fcn.start, fcn.end, diagBufPtr);
      }
      if (cls0 >= 0 && cls1 >= 0 &&
          moIsConnectorClass(tbl, cls0) && moIsConnectorClass(tbl, cls1) &&
          !moIsExpandableConnector(tbl, cls0) && !moIsExpandableConnector(tbl, cls1)) {
        let plugOk: bool = connectorsArePlugCompatible(tbl, cls0, cls1, 0);
        if (plugOk && hasRedeclFlowMismatchOnConnect(tbl, scopeClsId, c0, cls0, c1, cls1)) {
          plugOk = false;
        }
        if (!plugOk) {
          errs += emitDiagUnique(diagBufPtr, 3003, fcn.start, fcn.end, "Connectors in connect() are not plug-compatible." as usize, 46);
        }
      }
      return errs;
    }

    if (fcn.firstChild >= 0 && fcn.kind == CST_R_EXPRESSION) {
      let c0: CstId = fc;
      let c1: CstId = CST_NONE;
      let nxt: CstId = fcn.nextSibling;
      while (nxt >= 0) {
        if (moIsRule(arena, nxt, CST_R_EXPRESSION)) { c1 = nxt; break; }
        nxt = cstNextSibling(arena, nxt);
      }
      if (c1 >= 0) {
        let u0: CstId = moUnwrapExpr(arena, c0);
        if (inWhen && !isAlg) {
          if (!isValidLhsTarget(arena, u0)) {
            errs += emitDiagUnique(diagBufPtr, 5039, fcn.start, fcn.end, "Invalid left-hand side of when-equation." as usize, 40);
          }
        }
        if (isTuplePrimary(arena, u0)) {
          if (!isValidLhsTarget(arena, u0)) {
            errs += emitDiagUniqueCstr(diagBufPtr, 5040, eqn.start, eqn.end, "Tuple assignment only allowed for tuple of component references in lhs." as ptr<u8>);
          }
          let oel0: CstId = moFindChildRule(arena, u0, CST_R_OUTPUT_EXPRESSION_LIST);
          if (oel0 >= 0) {
            let och0: CstId = cstFirstChild(arena, oel0);
            while (och0 >= 0) {
              if (isOptExprNode(arena, och0)) {
                let ex0: CstId = moFindChildRule(arena, och0, CST_R_EXPRESSION);
                if (ex0 >= 0) errs += lintExprWalk(tbl, scopeClsId, ex0, loopScope, diagBufPtr);
              }
              och0 = cstNextSibling(arena, och0);
            }
          }
        } else {
          errs += lintExprWalk(tbl, scopeClsId, c0, loopScope, diagBufPtr);
        }
        errs += lintExprWalk(tbl, scopeClsId, c1, loopScope, diagBufPtr);
        let lClsBox: ptr<ClassId> = scratchAlloc(4) as ptr<ClassId>;
        let rClsBox: ptr<ClassId> = scratchAlloc(4) as ptr<ClassId>;
        let lTy: i32 = inferExprSemType(tbl, scopeClsId, c0, loopScope, lClsBox);
        let rTy: i32 = inferExprSemType(tbl, scopeClsId, c1, loopScope, rClsBox);
        if (!typesAreCompatible(tbl, lTy, lClsBox[0], rTy, rClsBox[0], !isAlg)) {
          errs += emitDiagUniqueCstr(diagBufPtr, 5001, eqn.start, eqn.end, "Type mismatch in equation." as ptr<u8>);
        } else {
          let lRank: i32 = exprArrayRankHint(tbl, scopeClsId, c0);
          let rRank: i32 = exprArrayRankHint(tbl, scopeClsId, c1);
          if ((lRank == 0 && rRank > 0) || (lRank > 0 && rRank == 0) || (lRank > 0 && rRank > 0 && lRank != rRank)) {
            errs += emitDiagUnique(diagBufPtr, 5001, eqn.start, eqn.end, "Type mismatch in equation." as usize, 26);
          } else if (lRank > 0 && rRank > 0) {
            let lDims: ptr<i32> = scratchAlloc(16) as ptr<i32>;
            let rDims: ptr<i32> = scratchAlloc(16) as ptr<i32>;
            let lNd: i32 = collectCompStaticDims(tbl, scopeClsId, c0, lDims, 4);
            let rNd: i32 = collectCompStaticDims(tbl, scopeClsId, c1, rDims, 4);
            if (lNd > 0 && rNd > 0) {
              let dimMismatch: bool = lNd != rNd;
              for (let di: i32 = 0; di < lNd && !dimMismatch; di += 1) {
                if (lDims[di] != rDims[di]) dimMismatch = true;
              }
              if (dimMismatch) {
                errs += emitDiagUnique(diagBufPtr, 5001, eqn.start, eqn.end, "Type mismatch in equation." as usize, 26);
              }
            }
          }
        }
        return errs;
      }
      return lintExprWalk(tbl, scopeClsId, c0, loopScope, diagBufPtr);
    }

    if (fcn.firstChild >= 0 && fcn.kind == CST_R_FOR_EQUATION) {
      let forIndsId: CstId = moFindChildRule(arena, fc, CST_R_FOR_INDICES);
      let fiCh: CstId = cstFirstChild(arena, forIndsId) if forIndsId >= 0 else CST_NONE;
      while (fiCh >= 0) {
        if (moIsRule(arena, fiCh, CST_R_FOR_INDEX)) {
          let rngExpr: CstId = moFindChildRule(arena, fiCh, CST_R_EXPRESSION);
          if (rngExpr >= 0) {
            let rngU: CstId = moUnwrapExpr(arena, rngExpr);
            let isEnumRange: bool = false;
            if (rngU >= 0 && moIsRule(arena, rngU, CST_R_COMPONENT_REFERENCE) && !compRefHasSubscripts(arena, rngU)) {
              let rngCls: ClassId = moLookupClass(tbl, scopeClsId, cstTextPtr(arena, rngU), cstTextLen(arena, rngU));
              if (rngCls >= 0 && moIsEnumClass(tbl, rngCls)) isEnumRange = true;
            }
            if (!isEnumRange && !exprIsParamOrConst(tbl, scopeClsId, rngExpr, loopScope)) {
              errs += emitDiagUniqueCstr(diagBufPtr, 5001, fcn.start, fcn.end, "The iteration range is not a constant or parameter expression." as ptr<u8>);
            }
          }
        }
        fiCh = cstNextSibling(arena, fiCh);
      }
      let pushedIds: ptr<NameId> = scratchAlloc(16 * 4) as ptr<NameId>;
      let packed: i32 = lintForIndicesAndPush(tbl, scopeClsId, forIndsId, loopScope, diagBufPtr, pushedIds, 16);
      errs += packed >> 16;
      let pushedCnt: i32 = packed & 0xffff;
      let cur: CstId = fcn.firstChild;
      while (cur >= 0) {
        if (moIsRule(arena, cur, CST_R_SOME_EQUATION)) {
          errs += lintEqOrAlgItem(tbl, scopeClsId, cur, isAlg, inWhen, inInitial, inNonParamIf, loopScope, diagBufPtr);
        }
        cur = cstNextSibling(arena, cur);
      }
      for (let pi: i32 = 0; pi < pushedCnt; pi += 1) popLoopScope(loopScope, pushedIds[pi]);
      return errs;
    }

    if (fcn.firstChild >= 0 && (fcn.kind == CST_R_IF_EQUATION || fcn.kind == CST_R_WHEN_EQUATION)) {
      let isWhenNode: bool = fcn.kind == CST_R_WHEN_EQUATION;
      if (isWhenNode) {
        if (inInitial) {
          errs += emitDiagUniqueCstr(diagBufPtr, 5038, fcn.start, fcn.end, "when-clause is not allowed in initial section." as ptr<u8>);
        }
        if (inWhen) {
          errs += emitDiagUniqueCstr(diagBufPtr, 4071, fcn.start, fcn.end, "Nested when statements are not allowed." as ptr<u8>);
        }
      }
      let cond0: CstId = moFindChildRule(arena, fc, CST_R_EXPRESSION);
      let nonParamBox: ptr<i32> = scratchAlloc(4) as ptr<i32>;
      nonParamBox[0] = 1 if inNonParamIf else 0;
      let firstBranchNonParam: bool = false;
      if (cond0 >= 0) {
        errs += lintIfBranchCond(tbl, scopeClsId, cond0, isWhenNode, inNonParamIf, loopScope, diagBufPtr, nonParamBox);
        firstBranchNonParam = nonParamBox[0] != 0;
      }
      let curNonParam: bool = nonParamBox[0] != 0;
      let inElse: bool = false;
      let cur: CstId = fcn.firstChild;
      while (cur >= 0) {
        let cn: CstNode = cstNode(arena, cur);
        if (moIsTok(arena, cur, TOK_KW_ELSE)) {
          inElse = true;
          curNonParam = inNonParamIf || firstBranchNonParam;
        } else if (cn.firstChild >= 0 && cn.kind == CST_R_SOME_EQUATION) {
          let _e: bool = inElse;
          errs += lintEqOrAlgItem(tbl, scopeClsId, cur, isAlg, inWhen || isWhenNode, inInitial, curNonParam, loopScope, diagBufPtr);
        } else if (cn.firstChild >= 0 && (cn.kind == CST_R_ELSEIF_EQ_BRANCH || cn.kind == CST_R_ELSEWHEN_EQ_BRANCH)) {
          let bCond: CstId = moFindChildRule(arena, cur, CST_R_EXPRESSION);
          let bNonParam: bool = inNonParamIf;
          if (bCond >= 0) {
            errs += lintIfBranchCond(tbl, scopeClsId, bCond, isWhenNode, inNonParamIf, loopScope, diagBufPtr, nonParamBox);
            bNonParam = nonParamBox[0] != 0;
          }
          let sub: CstId = cn.firstChild;
          while (sub >= 0) {
            if (moIsRule(arena, sub, CST_R_SOME_EQUATION)) {
              errs += lintEqOrAlgItem(tbl, scopeClsId, sub, isAlg, inWhen || isWhenNode, inInitial, bNonParam, loopScope, diagBufPtr);
            }
            sub = cstNextSibling(arena, sub);
          }
        }
        cur = cn.nextSibling;
      }
      return errs;
    }
    return lintExprWalk(tbl, scopeClsId, fc, loopScope, diagBufPtr);
  }

  if (k == CST_R_STATEMENT) {
    let fc: CstId = eqn.firstChild;
    if (fc < 0) return 0;
    if (moIsTok(arena, fc, TOK_KW_BREAK) || moIsTok(arena, fc, TOK_KW_RETURN)) return 0;

    if (moIsTok(arena, fc, TOK_KW_DER)) {
      let crefId: CstId = moFindChildRule(arena, itemId, CST_R_COMPONENT_REFERENCE);
      let rhsId: CstId = moFindChildRule(arena, itemId, CST_R_EXPRESSION);
      if (crefId >= 0) errs += lintCompRef(tbl, scopeClsId, crefId, loopScope, diagBufPtr);
      if (rhsId >= 0) errs += lintExprWalk(tbl, scopeClsId, rhsId, loopScope, diagBufPtr);
      return errs;
    }

    if (moIsTok(arena, fc, TOK_LPAREN)) {
      let oelId: CstId = moFindChildRule(arena, itemId, CST_R_OUTPUT_EXPRESSION_LIST);
      let lhsCnt: i32 = 0;
      if (oelId >= 0) {
        let validTuple: bool = true;
        let och: CstId = cstFirstChild(arena, oelId);
        while (och >= 0) {
          if (isOptExprNode(arena, och)) {
            lhsCnt += 1;
            let ex: CstId = moFindChildRule(arena, och, CST_R_EXPRESSION);
            if (ex >= 0) {
              if (!isValidLhsTarget(arena, ex)) validTuple = false;
              errs += lintExprWalk(tbl, scopeClsId, ex, loopScope, diagBufPtr);
            }
          }
          och = cstNextSibling(arena, och);
        }
        if (!validTuple) {
          errs += emitDiagUniqueCstr(diagBufPtr, 5040, eqn.start, eqn.end, "Tuple assignment only allowed for tuple of component references in lhs." as ptr<u8>);
        }
      }
      let fcallId: CstId = moFindChildRule(arena, itemId, CST_R_FUNCTION_CALL);
      if (fcallId >= 0) {
        errs += lintExprWalk(tbl, scopeClsId, fcallId, loopScope, diagBufPtr);
        if (lhsCnt > 0) {
          let fci: CallInfo = moCallExtract(arena, fcallId);
          if (fci.isCall && fci.callee >= 0) {
            let fnCls: ClassId = moLookupClass(tbl, scopeClsId, cstTextPtr(arena, fci.callee), cstTextLen(arena, fci.callee));
            if (fnCls >= 0) {
              let outCnt: i32 = countFunctionOutputs(tbl, fnCls, 0);
              if (outCnt > 0 && lhsCnt > outCnt) {
                errs += emitDiagUniqueCstr(diagBufPtr, 5001, eqn.start, eqn.end, "Type mismatch in tuple assignment." as ptr<u8>);
              }
            }
          }
        }
      }
      return errs;
    }

    if (moIsRule(arena, fc, CST_R_COMPONENT_REFERENCE)) {
      let ci: CallInfo = moCallExtract(arena, itemId);
      if (ci.isCall) {
        if (ci.argCont >= 0) {
          return lintCallArgsWalk(
            tbl, scopeClsId, itemId, cstTextPtr(arena, ci.callee), cstTextLen(arena, ci.callee),
            ci.argCont, loopScope, diagBufPtr
          );
        }
        return 0;
      }
      let rhsId: CstId = moFindChildRule(arena, itemId, CST_R_EXPRESSION);
      errs += lintCompRef(tbl, scopeClsId, fc, loopScope, diagBufPtr);
      let lhsFlags: CompFlags = compRefFirstSegFlags(tbl, scopeClsId, fc);
      if ((lhsFlags & MO_PFX_CONST) != 0) {
        errs += emitDiagUniqueCstr(diagBufPtr, 5001, eqn.start, eqn.end, "Trying to assign to constant component." as ptr<u8>);
      }
      if (rhsId >= 0) {
        errs += lintExprWalk(tbl, scopeClsId, rhsId, loopScope, diagBufPtr);
        let lClsBox: ptr<ClassId> = scratchAlloc(4) as ptr<ClassId>;
        let rClsBox: ptr<ClassId> = scratchAlloc(4) as ptr<ClassId>;
        let lTy: i32 = inferExprSemType(tbl, scopeClsId, fc, loopScope, lClsBox);
        let rTy: i32 = inferExprSemType(tbl, scopeClsId, rhsId, loopScope, rClsBox);
        if (!typesAreCompatible(tbl, lTy, lClsBox[0], rTy, rClsBox[0], false)) {
          errs += emitDiagUniqueCstr(diagBufPtr, 5001, eqn.start, eqn.end, "Type mismatch in assignment." as ptr<u8>);
        } else {
          let lRank: i32 = exprArrayRankHint(tbl, scopeClsId, fc);
          let rRank: i32 = exprArrayRankHint(tbl, scopeClsId, rhsId);
          if ((lRank == 0 && rRank > 0) || (lRank > 0 && rRank == 0) || (lRank > 0 && rRank > 0 && lRank != rRank)) {
            errs += emitDiagUnique(diagBufPtr, 5001, eqn.start, eqn.end, "Type mismatch in equation." as usize, 26);
          }
        }
      }
      return errs;
    }

    let fcn: CstNode = cstNode(arena, fc);
    if (fcn.firstChild >= 0 && fcn.kind == CST_R_FOR_STATEMENT) {
      let forIndsId: CstId = moFindChildRule(arena, fc, CST_R_FOR_INDICES);
      let pushedIds: ptr<NameId> = scratchAlloc(16 * 4) as ptr<NameId>;
      let packed: i32 = lintForIndicesAndPush(tbl, scopeClsId, forIndsId, loopScope, diagBufPtr, pushedIds, 16);
      errs += packed >> 16;
      let pushedCnt: i32 = packed & 0xffff;
      let cur: CstId = fcn.firstChild;
      while (cur >= 0) {
        if (moIsRule(arena, cur, CST_R_STATEMENT)) {
          errs += lintEqOrAlgItem(tbl, scopeClsId, cur, isAlg, inWhen, inInitial, inNonParamIf, loopScope, diagBufPtr);
        }
        cur = cstNextSibling(arena, cur);
      }
      for (let pi: i32 = 0; pi < pushedCnt; pi += 1) popLoopScope(loopScope, pushedIds[pi]);
      return errs;
    }

    if (fcn.firstChild >= 0 && fcn.kind == CST_R_WHILE_STATEMENT) {
      let condId: CstId = moFindChildRule(arena, fc, CST_R_EXPRESSION);
      if (condId >= 0) errs += lintExprWalk(tbl, scopeClsId, condId, loopScope, diagBufPtr);
      let body: CstId = fcn.firstChild;
      while (body >= 0) {
        if (moIsRule(arena, body, CST_R_STATEMENT)) {
          errs += lintEqOrAlgItem(tbl, scopeClsId, body, isAlg, inWhen, inInitial, inNonParamIf, loopScope, diagBufPtr);
        }
        body = cstNextSibling(arena, body);
      }
      return errs;
    }

    if (fcn.firstChild >= 0 && (fcn.kind == CST_R_IF_STATEMENT || fcn.kind == CST_R_WHEN_STATEMENT)) {
      let isWhenNode: bool = fcn.kind == CST_R_WHEN_STATEMENT;
      if (isWhenNode) {
        if (inInitial) {
          errs += emitDiagUniqueCstr(diagBufPtr, 5038, fcn.start, fcn.end, "when-clause is not allowed in initial section." as ptr<u8>);
        }
        if (inWhen) {
          errs += emitDiagUniqueCstr(diagBufPtr, 4071, fcn.start, fcn.end, "Nested when statements are not allowed." as ptr<u8>);
        }
      }
      let cond0: CstId = moFindChildRule(arena, fc, CST_R_EXPRESSION);
      let nonParamBox: ptr<i32> = scratchAlloc(4) as ptr<i32>;
      nonParamBox[0] = 1 if inNonParamIf else 0;
      let firstBranchNonParam: bool = false;
      if (cond0 >= 0) {
        errs += lintIfBranchCond(tbl, scopeClsId, cond0, isWhenNode, inNonParamIf, loopScope, diagBufPtr, nonParamBox);
        firstBranchNonParam = nonParamBox[0] != 0;
      }
      let curNonParam: bool = nonParamBox[0] != 0;
      let cur: CstId = fcn.firstChild;
      while (cur >= 0) {
        let cn: CstNode = cstNode(arena, cur);
        if (moIsTok(arena, cur, TOK_KW_ELSE)) {
          curNonParam = inNonParamIf || firstBranchNonParam;
        } else if (cn.firstChild >= 0 && cn.kind == CST_R_STATEMENT) {
          errs += lintEqOrAlgItem(tbl, scopeClsId, cur, isAlg, inWhen || isWhenNode, inInitial, curNonParam, loopScope, diagBufPtr);
        } else if (cn.firstChild >= 0 && (cn.kind == CST_R_ELSEIF_STMT_BRANCH || cn.kind == CST_R_ELSEWHEN_STMT_BRANCH)) {
          let bCond: CstId = moFindChildRule(arena, cur, CST_R_EXPRESSION);
          let bNonParam: bool = inNonParamIf;
          if (bCond >= 0) {
            errs += lintIfBranchCond(tbl, scopeClsId, bCond, isWhenNode, inNonParamIf, loopScope, diagBufPtr, nonParamBox);
            bNonParam = nonParamBox[0] != 0;
          }
          let sub: CstId = cn.firstChild;
          while (sub >= 0) {
            if (moIsRule(arena, sub, CST_R_STATEMENT)) {
              errs += lintEqOrAlgItem(tbl, scopeClsId, sub, isAlg, inWhen || isWhenNode, inInitial, bNonParam, loopScope, diagBufPtr);
            }
            sub = cstNextSibling(arena, sub);
          }
        }
        cur = cn.nextSibling;
      }
      return errs;
    }
  }

  return lintExprWalk(tbl, scopeClsId, itemId, loopScope, diagBufPtr);
}

function findRawClassByName(tbl: MoClassTable, parentClsId: ClassId, namePtr: usize, nameLen: i32): ClassId {
  let arena: CstArena = tbl.arena;
  let best: ClassId = CLASS_NONE;
  for (let i: ClassId = 0; i < tbl.classCount; i += 1) {
    let ce: MoClassEntry = moClassEntry(tbl, i);
    if ((ce as usize) == 0) continue;
    let idNodeId: CstId = moClassNameNode(arena, ce.cstNodeId);
    if (idNodeId >= 0) {
      if (stdSliceEq(cstTextPtr(arena, idNodeId), cstTextLen(arena, idNodeId), namePtr, nameLen)) {
        if (ce.parentClassId == parentClsId) return i;
        if (ce.parentClassId == CLASS_NONE || best < 0) best = i;
      }
    }
  }
  return best;
}

function findDirectChildClassByName(tbl: MoClassTable, parentClsId: ClassId, namePtr: usize, nameLen: i32): ClassId {
  let arena: CstArena = tbl.arena;
  for (let i: ClassId = 0; i < tbl.classCount; i += 1) {
    let ce: MoClassEntry = moClassEntry(tbl, i);
    if ((ce as usize) != 0 && ce.parentClassId == parentClsId) {
      let idNodeId: CstId = moClassNameNode(arena, ce.cstNodeId);
      if (idNodeId >= 0 && stdSliceEq(cstTextPtr(arena, idNodeId), cstTextLen(arena, idNodeId), namePtr, nameLen)) {
        return i;
      }
    }
  }
  return CLASS_NONE;
}

function findClassMemberInExtendsOnly(tbl: MoClassTable, clsId: ClassId, namePtr: usize, nameLen: i32, depth: i32): ClassId {
  if (clsId < 0 || depth > 12) return CLASS_NONE;
  let ce: MoClassEntry = moClassEntry(tbl, clsId);
  if ((ce as usize) == 0) return CLASS_NONE;
  let arena: CstArena = tbl.arena;
  let mark: usize = scratchMark();
  let sec: ClassSections = moCollectClassSections(arena, ce.cstNodeId, 32);
  let res: ClassId = CLASS_NONE;
  for (let si: i32 = 0; si < sec.elCount && res < 0; si += 1) {
    let elemId: CstId = cstFirstChild(arena, sec.elLists[si]);
    while (elemId >= 0) {
      if (moIsRule(arena, elemId, CST_R_ELEMENT)) {
        let ext: CstId = moFindChildRule(arena, elemId, CST_R_EXTENDS_CLAUSE);
        if (ext >= 0) {
          let extMod: CstId = moFindChildRule(arena, ext, CST_R_CLASS_OR_INH_MODIFICATION);
          if (extMod >= 0 && modHasBreakForName(arena, extMod, namePtr, nameLen)) {
            elemId = cstNextSibling(arena, elemId);
            continue;
          }
          let ts: CstId = cstField_type(arena as usize, ext);
          if (ts < 0) ts = moFindChildRule(arena, ext, CST_R_TYPE_SPECIFIER);
          if (ts >= 0) {
            let bCls: ClassId = moLookupClass(tbl, clsId, cstTextPtr(arena, ts), cstTextLen(arena, ts));
            if (bCls >= 0 && bCls != clsId) {
              let hit: ClassId = findClassMemberInHierarchy(tbl, bCls, namePtr, nameLen, depth + 1);
              if (hit >= 0) { res = hit; break; }
            }
          }
        }
      }
      elemId = cstNextSibling(arena, elemId);
    }
  }
  scratchReset(mark);
  return res;
}

function findClassMemberInHierarchy(tbl: MoClassTable, clsId: ClassId, namePtr: usize, nameLen: i32, depth: i32): ClassId {
  if (clsId < 0 || depth > 12) return CLASS_NONE;
  let direct: ClassId = findDirectChildClassByName(tbl, clsId, namePtr, nameLen);
  if (direct >= 0) return direct;
  let ce: MoClassEntry = moClassEntry(tbl, clsId);
  if ((ce as usize) == 0) return CLASS_NONE;
  let arena: CstArena = tbl.arena;
  let mark: usize = scratchMark();
  defer scratchReset(mark);
  let sec: ClassSections = moCollectClassSections(arena, ce.cstNodeId, 32);
  for (let si: i32 = 0; si < sec.elCount; si += 1) {
    let elemId: CstId = cstFirstChild(arena, sec.elLists[si]);
    while (elemId >= 0) {
      if (moIsRule(arena, elemId, CST_R_ELEMENT)) {
        let ext: CstId = moFindChildRule(arena, elemId, CST_R_EXTENDS_CLAUSE);
        if (ext >= 0) {
          let extMod: CstId = moFindChildRule(arena, ext, CST_R_CLASS_OR_INH_MODIFICATION);
          if (extMod >= 0 && modHasBreakForName(arena, extMod, namePtr, nameLen)) {
            elemId = cstNextSibling(arena, elemId);
            continue;
          }
          let ts: CstId = cstField_type(arena as usize, ext);
          if (ts < 0) ts = moFindChildRule(arena, ext, CST_R_TYPE_SPECIFIER);
          if (ts >= 0) {
            let bCls: ClassId = moLookupClass(tbl, clsId, cstTextPtr(arena, ts), cstTextLen(arena, ts));
            if (bCls >= 0 && bCls != clsId) {
              let hit: ClassId = findClassMemberInHierarchy(tbl, bCls, namePtr, nameLen, depth + 1);
              if (hit >= 0) return hit;
            }
          }
        }
      }
      elemId = cstNextSibling(arena, elemId);
    }
  }
  if (ce.parentClassId >= 0) {
    let spec: CstId = moClassSpec(arena, ce.cstNodeId);
    if (spec >= 0 && moIsRule(arena, spec, CST_R_LONG_CLASS_SPECIFIER) && moHasChildTok(arena, spec, TOK_KW_EXTENDS)) {
      let ceNameId: CstId = moClassNameNode(arena, ce.cstNodeId);
      if (ceNameId >= 0) {
        let baseMem: ClassId = findClassMemberInExtendsOnly(
          tbl, ce.parentClassId, cstTextPtr(arena, ceNameId), cstTextLen(arena, ceNameId), depth + 1
        );
        if (baseMem >= 0 && baseMem != clsId) {
          let bHit: ClassId = findClassMemberInHierarchy(tbl, baseMem, namePtr, nameLen, depth + 1);
          if (bHit >= 0) return bHit;
        }
      }
    }
  }
  return CLASS_NONE;
}

function collectFnParamNames(
  tbl: MoClassTable,
  fnClsId: ClassId,
  wantFlag: CompFlags,
  outIds: ptr<NameId>,
  maxCnt: i32
): i32 {
  let ce: MoClassEntry = moClassEntry(tbl, fnClsId);
  if ((ce as usize) == 0) return 0;
  let arena: CstArena = tbl.arena;
  let mark: usize = scratchMark();
  defer scratchReset(mark);
  let sec: ClassSections = moCollectClassSections(arena, ce.cstNodeId, 32);
  let cnt: i32 = 0;
  for (let si: i32 = 0; si < sec.elCount && cnt < maxCnt; si += 1) {
    let elemId: CstId = cstFirstChild(arena, sec.elLists[si]);
    while (elemId >= 0 && cnt < maxCnt) {
      if (moIsRule(arena, elemId, CST_R_ELEMENT)) {
        let ccId: CstId = moFindChildRule(arena, elemId, CST_R_COMPONENT_CLAUSE);
        if (ccId >= 0 && (moCompClauseFlags(arena, ccId, elemId, sec.elProt[si]) & wantFlag) != 0) {
          let cListId: CstId = moFindChildRule(arena, ccId, CST_R_COMPONENT_LIST);
          let cdId: CstId = cstFirstChild(arena, cListId) if cListId >= 0 else CST_NONE;
          while (cdId >= 0 && cnt < maxCnt) {
            if (moIsRule(arena, cdId, CST_R_COMPONENT_DECLARATION)) {
              let nid: CstId = moDeclNameNode(arena, cdId);
              if (nid >= 0) {
                outIds[cnt] = stringInternerIntern(tbl.internerPtr, cstTextPtr(arena, nid), cstTextLen(arena, nid));
                cnt += 1;
              }
            }
            cdId = cstNextSibling(arena, cdId);
          }
        }
      }
      elemId = cstNextSibling(arena, elemId);
    }
  }
  return cnt;
}

function functionParamNamesMatch(tbl: MoClassTable, origFn: ClassId, newFn: ClassId): bool {
  let mark: usize = scratchMark();
  defer scratchReset(mark);
  let oIn: ptr<NameId> = scratchAlloc(16 * 4) as ptr<NameId>;
  let nIn: ptr<NameId> = scratchAlloc(16 * 4) as ptr<NameId>;
  let oCnt: i32 = collectFnParamNames(tbl, origFn, MO_PFX_INPUT, oIn, 16);
  let nCnt: i32 = collectFnParamNames(tbl, newFn, MO_PFX_INPUT, nIn, 16);
  let minIn: i32 = oCnt if oCnt < nCnt else nCnt;
  for (let i: i32 = 0; i < minIn; i += 1) {
    if (oIn[i] != nIn[i]) return false;
  }
  let oOut: ptr<NameId> = scratchAlloc(16 * 4) as ptr<NameId>;
  let nOut: ptr<NameId> = scratchAlloc(16 * 4) as ptr<NameId>;
  let oOCnt: i32 = collectFnParamNames(tbl, origFn, MO_PFX_OUTPUT, oOut, 16);
  let nOCnt: i32 = collectFnParamNames(tbl, newFn, MO_PFX_OUTPUT, nOut, 16);
  let minOut: i32 = oOCnt if oOCnt < nOCnt else nOCnt;
  for (let i: i32 = 0; i < minOut; i += 1) {
    if (oOut[i] != nOut[i]) return false;
  }
  return true;
}

function classHasComponentClause(tbl: MoClassTable, classId: ClassId): bool {
  let ce: MoClassEntry = moClassEntry(tbl, classId);
  if ((ce as usize) == 0) return false;
  let arena: CstArena = tbl.arena;
  let mark: usize = scratchMark();
  defer scratchReset(mark);
  let sec: ClassSections = moCollectClassSections(arena, ce.cstNodeId, 32);
  for (let i: i32 = 0; i < sec.elCount; i += 1) {
    let elemId: CstId = cstFirstChild(arena, sec.elLists[i]);
    while (elemId >= 0) {
      if (moIsRule(arena, elemId, CST_R_ELEMENT) && moFindChildRule(arena, elemId, CST_R_COMPONENT_CLAUSE) >= 0) {
        return true;
      }
      elemId = cstNextSibling(arena, elemId);
    }
  }
  return false;
}

function checkExtendsReplaceableAndInherited(
  tbl: MoClassTable,
  classId: ClassId,
  baseTsId: CstId,
  bClsId: ClassId,
  ownerSpanId: CstId,
  diagBufPtr: usize
): i32 {
  let arena: CstArena = tbl.arena;
  let bN: CstNode = cstNode(arena, baseTsId);
  let ownerN: CstNode = cstNode(arena, ownerSpanId);
  let bp: usize = arena.srcPtr + (bN.start as usize);
  let bl: i32 = bN.end - bN.start;
  let errs: i32 = 0;

  let startsWithDot: bool = bl > 0 && (load<u8>(bp) as i32) == 46;
  let pos: i32 = 1 if startsWithDot else 0;
  let segIdx: i32 = 0;
  let curScope: ClassId = classId;
  let firstSegStart: i32 = -1;
  let firstSegLen: i32 = 0;
  while (pos < bl) {
    let sStart: i32 = pos;
    while (pos < bl && (load<u8>(bp + (pos as usize)) as i32) != 46) pos += 1;
    let sLen: i32 = pos - sStart;
    if (sLen > 0) {
      if (segIdx == 0) {
        firstSegStart = sStart;
        firstSegLen = sLen;
      }
      let segCls: ClassId = moLookupClass(tbl, classId, bp + (sStart as usize), sLen) if segIdx == 0 else findClassMemberInHierarchy(tbl, curScope, bp + (sStart as usize), sLen, 0);
      if (segCls < 0) break;
      let sce: MoClassEntry = moClassEntry(tbl, segCls);
      if ((sce as usize) != 0 && (sce.kindFlags & MO_CLS_REPLACEABLE_FLAG) != 0 && (sce.kindFlags & 255) != MO_CLS_TYPE) {
        errs += emitDiagUniqueCstr(diagBufPtr, 4017, ownerN.start, ownerN.end, "Base class in extends is replaceable." as ptr<u8>);
        break;
      }
      curScope = moResolveClassAlias(tbl, segCls);
      segIdx += 1;
    }
    if (pos < bl && (load<u8>(bp + (pos as usize)) as i32) == 46) pos += 1;
  }

  if (!startsWithDot && firstSegLen > 0) {
    let ce: MoClassEntry = moClassEntry(tbl, classId);
    if ((ce as usize) != 0) {
      let mark: usize = scratchMark();
      defer scratchReset(mark);
      let sec: ClassSections = moCollectClassSections(arena, ce.cstNodeId, 32);
      let fP: usize = bp + (firstSegStart as usize);
      for (let i: i32 = 0; i < sec.elCount; i += 1) {
        let elemId: CstId = cstFirstChild(arena, sec.elLists[i]);
        while (elemId >= 0) {
          if (moIsRule(arena, elemId, CST_R_ELEMENT)) {
            let ext: CstId = moFindChildRule(arena, elemId, CST_R_EXTENDS_CLAUSE);
            if (ext >= 0 && ext != ownerSpanId) {
              let ots: CstId = cstField_type(arena as usize, ext);
              if (ots < 0) ots = moFindChildRule(arena, ext, CST_R_TYPE_SPECIFIER);
              if (ots >= 0) {
                let oCls: ClassId = moLookupClass(tbl, classId, cstTextPtr(arena, ots), cstTextLen(arena, ots));
                if (oCls >= 0 && oCls != bClsId && findClassMemberInHierarchy(tbl, oCls, fP, firstSegLen, 0) >= 0) {
                  errs += emitDiagUniqueCstr(diagBufPtr, 4017, ownerN.start, ownerN.end, "Base class name depends on inherited element." as ptr<u8>);
                  return errs;
                }
              }
            }
          }
          elemId = cstNextSibling(arena, elemId);
        }
      }
    }
  }
  return errs;
}

function lintBaseTypeAndMod(
  tbl: MoClassTable,
  classId: ClassId,
  clsSpec: ClassFlags,
  isShortAlias: bool,
  baseTsId: CstId,
  modNodeId: CstId,
  ownerSpanId: CstId,
  loopScope: usize,
  refClasses: ptr<ClassId>,
  refCntBox: ptr<i32>,
  diagBufPtr: usize
): i32 {
  let arena: CstArena = tbl.arena;
  let bN: CstNode = cstNode(arena, baseTsId);
  let ownerN: CstNode = cstNode(arena, ownerSpanId);
  let bp: usize = arena.srcPtr + (bN.start as usize);
  let bl: i32 = bN.end - bN.start;
  let errs: i32 = 0;

  let bClsId: ClassId = moLookupClass(tbl, classId, bp, bl);
  if (bClsId < 0 && !isBuiltinMoType(bp, bl)) {
    errs += emitDiagUnique(diagBufPtr, 2003, bN.start, bN.end, "Class not found in scope." as usize, 25);
  } else if (isBuiltinMoType(bp, bl)) {
    if (!isShortAlias && classHasComponentClause(tbl, classId)) {
      errs += emitDiagUniqueCstr(diagBufPtr, 4017, ownerN.start, ownerN.end, "Cannot extend predefined type and add components." as ptr<u8>);
    }
    if (modNodeId >= 0) {
      let scSpec: CstId = moClassSpec(arena, ownerSpanId) if isShortAlias else CST_NONE;
      errs += lintEmptyArraysWalk(tbl, modNodeId, diagBufPtr);
      errs += lintModificationNode(tbl, classId, CLASS_NONE, builtinNameToSemTy(bp, bl), scSpec, CST_NONE, modNodeId, loopScope, diagBufPtr, false);
    }
  } else if (bClsId >= 0) {
    if (!isShortAlias) {
      errs += checkExtendsReplaceableAndInherited(tbl, classId, baseTsId, bClsId, ownerSpanId, diagBufPtr);
    }
    if (clsSpec == MO_CLS_TYPE && isShortAlias) {
      let rBase: ClassId = moResolveClassAlias(tbl, bClsId);
      let bce: MoClassEntry = moClassEntry(tbl, rBase);
      if ((bce as usize) != 0) {
        let bSpec: ClassFlags = bce.kindFlags & 255;
        if (bSpec != MO_CLS_TYPE && bSpec != MO_CLS_RECORD && resolveShortBuiltinSemTy(tbl, rBase, 0 as ptr<ClassId>, 0) == TY_UNKNOWN) {
          errs += emitDiagUnique(diagBufPtr, 4017, ownerN.start, ownerN.end, "Class specialization violation" as usize, 28);
        }
      }
    }
    if (checkExtendsCycle(tbl, classId, bClsId, 1)) {
      errs += emitDiagUnique(diagBufPtr, 4001, ownerN.start, ownerN.end, "Circular extends inheritance chain." as usize, 35);
    } else {
      if (refCntBox[0] < 64) {
        refClasses[refCntBox[0]] = bClsId;
        refCntBox[0] += 1;
      }
      if (modNodeId >= 0) {
        errs += lintEmptyArraysWalk(tbl, modNodeId, diagBufPtr);
        errs += lintModificationNode(tbl, classId, bClsId, TY_UNKNOWN, CST_NONE, CST_NONE, modNodeId, loopScope, diagBufPtr, !isShortAlias);
      }
    }
  }
  return errs;
}

function checkSubsNonNegative(arena: CstArena, subsId: CstId, diagBufPtr: usize): i32 {
  if (subsId < 0) return 0;
  let errs: i32 = 0;
  let mark: usize = scratchMark();
  defer scratchReset(mark);
  let okBox: ptr<i32> = scratchAlloc(4) as ptr<i32>;
  let ch: CstId = cstFirstChild(arena, subsId);
  while (ch >= 0) {
    if (moIsRule(arena, ch, CST_R_SUBSCRIPT)) {
      let iv: i32 = parseStaticSignedIntExpr(arena, ch, okBox);
      if (okBox[0] != 0 && iv < 0) {
        let sn: CstNode = cstNode(arena, ch);
        errs += emitDiagUniqueCstr(diagBufPtr, 4003, sn.start, sn.end, "Negative dimension index." as ptr<u8>);
      }
    }
    ch = cstNextSibling(arena, ch);
  }
  return errs;
}

function evalStaticBoolCond(tbl: MoClassTable, scopeClsId: ClassId, rawExprId: CstId, depth: i32): i32 {
  if (rawExprId < 0 || depth > 4) return -1;
  let arena: CstArena = tbl.arena;
  let u: CstId = moUnwrapExpr(arena, rawExprId);
  if (u < 0) return -1;
  if (moIsTok(arena, u, TOK_KW_TRUE)) return 1;
  if (moIsTok(arena, u, TOK_KW_FALSE)) return 0;
  if (moIsRule(arena, u, CST_R_COMPONENT_REFERENCE) && !compRefHasSubscripts(arena, u)) {
    let p: usize = cstTextPtr(arena, u);
    let len: i32 = cstTextLen(arena, u);
    for (let i: i32 = 0; i < len; i += 1) {
      if ((load<u8>(p + (i as usize)) as i32) == 46) return -1;
    }
    let mark: usize = scratchMark();
    defer scratchReset(mark);
    let ccBox: ptr<CstId> = scratchAlloc(4) as ptr<CstId>;
    ccBox[0] = CST_NONE;
    let cdId: CstId = findCompDeclNodeInClass(tbl, scopeClsId, p, len, ccBox, 0);
    if (cdId >= 0 && ccBox[0] >= 0) {
      let fl: CompFlags = moCompClauseFlags(arena, ccBox[0], CST_NONE, 0);
      if ((fl & (MO_PFX_PARAM | MO_PFX_CONST)) != 0) {
        let mId: CstId = moDeclMod(arena, cdId);
        let bId: CstId = moModBindingExpr(arena, mId) if mId >= 0 else CST_NONE;
        if (bId >= 0) return evalStaticBoolCond(tbl, scopeClsId, bId, depth + 1);
      }
    }
  }
  return -1;
}

function checkInheritedDuplicateComp(
  tbl: MoClassTable,
  classId: ClassId,
  namePtr: usize,
  nameLen: i32,
  flags: CompFlags,
  typeId: CstId,
  diagBufPtr: usize,
  spanStart: i32,
  spanEnd: i32
): i32 {
  let ce: MoClassEntry = moClassEntry(tbl, classId);
  if ((ce as usize) == 0) return 0;
  let arena: CstArena = tbl.arena;
  let mark: usize = scratchMark();
  defer scratchReset(mark);
  let sec: ClassSections = moCollectClassSections(arena, ce.cstNodeId, 32);
  let ccBox: ptr<CstId> = scratchAlloc(4) as ptr<CstId>;
  let tPtr: usize = cstTextPtr(arena, typeId) if typeId >= 0 else 0;
  let tLen: i32 = cstTextLen(arena, typeId) if typeId >= 0 else 0;
  let varMask: CompFlags = MO_PFX_PARAM | MO_PFX_CONST | MO_PFX_DISCRETE | MO_PFX_FLOW | MO_PFX_STREAM;
  for (let i: i32 = 0; i < sec.elCount; i += 1) {
    let elemId: CstId = cstFirstChild(arena, sec.elLists[i]);
    while (elemId >= 0) {
      if (moIsRule(arena, elemId, CST_R_ELEMENT)) {
        let ext: CstId = moFindChildRule(arena, elemId, CST_R_EXTENDS_CLAUSE);
        if (ext >= 0) {
          let extMod: CstId = moFindChildRule(arena, ext, CST_R_CLASS_OR_INH_MODIFICATION);
          if (extMod >= 0 && modHasBreakForName(arena, extMod, namePtr, nameLen)) {
            elemId = cstNextSibling(arena, elemId);
            continue;
          }
          let ts: CstId = cstField_type(arena as usize, ext);
          if (ts < 0) ts = moFindChildRule(arena, ext, CST_R_TYPE_SPECIFIER);
          if (ts >= 0) {
            let bCls: ClassId = moLookupClass(tbl, classId, cstTextPtr(arena, ts), cstTextLen(arena, ts));
            if (bCls >= 0 && bCls != classId) {
              ccBox[0] = CST_NONE;
              let bCd: CstId = findCompDeclNodeInClass(tbl, bCls, namePtr, nameLen, ccBox, 0);
              if (bCd >= 0 && ccBox[0] >= 0) {
                let bFl: CompFlags = moCompClauseFlags(arena, ccBox[0], CST_NONE, 0);
                let btId: CstId = moCompClauseType(arena, ccBox[0]);
                let typeDiff: bool = typeId >= 0 && btId >= 0 && !stdSliceEq(tPtr, tLen, cstTextPtr(arena, btId), cstTextLen(arena, btId));
                if ((bFl & MO_PFX_FINAL) != 0 || ((flags & varMask) != (bFl & varMask)) || typeDiff) {
                  return emitDiagUniqueCstr(diagBufPtr, 2001, spanStart, spanEnd, "Duplicate elements not identical." as ptr<u8>);
                }
              }
            }
          }
        }
      }
      elemId = cstNextSibling(arena, elemId);
    }
  }
  return 0;
}

function findInheritedElemInExtends(
  tbl: MoClassTable,
  classId: ClassId,
  namePtr: usize,
  nameLen: i32,
  outFlagsBox: ptr<CompFlags>,
  outSemTyBox: ptr<i32>,
  outConstrClsBox: ptr<ClassId>,
  outAlreadyRedeclBox: ptr<i32>
): ClassId {
  let arena: CstArena = tbl.arena;
  let ce: MoClassEntry = moClassEntry(tbl, classId);
  if ((ce as usize) == 0) return CLASS_NONE;
  let mark: usize = scratchMark();
  let sec: ClassSections = moCollectClassSections(arena, ce.cstNodeId, 64);
  let res: ClassId = CLASS_NONE;
  if ((outAlreadyRedeclBox as usize) != 0) outAlreadyRedeclBox[0] = 0;
  if ((outConstrClsBox as usize) != 0) outConstrClsBox[0] = CLASS_NONE;
  for (let i: i32 = 0; i < sec.elCount && res == CLASS_NONE; i += 1) {
    let elemId: CstId = cstFirstChild(arena, sec.elLists[i]);
    while (elemId >= 0) {
      if (moIsRule(arena, elemId, CST_R_ELEMENT)) {
        let ext: CstId = moFindChildRule(arena, elemId, CST_R_EXTENDS_CLAUSE);
        if (ext >= 0) {
          let extMod: CstId = moFindChildRule(arena, ext, CST_R_CLASS_OR_INH_MODIFICATION);
          if (extMod >= 0 && (outAlreadyRedeclBox as usize) != 0) {
            let argList: CstId = moFindChildRule(arena, extMod, CST_R_ARG_OR_INH_LIST);
            if (argList < 0) argList = moFindChildRule(arena, extMod, CST_R_ARGUMENT_LIST);
            let aId: CstId = cstFirstChild(arena, argList) if argList >= 0 else CST_NONE;
            while (aId >= 0) {
              if (moIsRule(arena, aId, CST_R_ARG_OR_INH) || moIsRule(arena, aId, CST_R_ARGUMENT)) {
                let ua: UnpackedArg = moUnpackArgument(arena, aId);
                if (ua.valid && (ua.modFlags & MO_MOD_REDECLARE) != 0 && ua.targetName >= 0 &&
                    stdSliceEq(cstTextPtr(arena, ua.targetName), cstTextLen(arena, ua.targetName), namePtr, nameLen)) {
                  outAlreadyRedeclBox[0] = 1;
                }
              }
              aId = cstNextSibling(arena, aId);
            }
          }
          let ts: CstId = cstField_type(arena as usize, ext);
          if (ts < 0) ts = moFindChildRule(arena, ext, CST_R_TYPE_SPECIFIER);
          if (ts >= 0) {
            let bCls: ClassId = moLookupClass(tbl, classId, cstTextPtr(arena, ts), cstTextLen(arena, ts));
            if (bCls >= 0) {
              let hit: ClassId = findElementInClassHierarchy(tbl, bCls, namePtr, nameLen, outFlagsBox, outSemTyBox, 0);
              if (hit != CLASS_NONE) {
                res = hit;
                if ((outConstrClsBox as usize) != 0 && hit >= 0) outConstrClsBox[0] = hit;
                break;
              }
            }
          }
        }
      }
      elemId = cstNextSibling(arena, elemId);
    }
  }
  scratchReset(mark);
  return res;
}

function lintElementList(
  tbl: MoClassTable,
  classId: ClassId,
  clsSpec: ClassFlags,
  elListId: CstId,
  isProtected: CompFlags,
  seenComps: usize,
  loopScope: usize,
  refClasses: ptr<ClassId>,
  refCntBox: ptr<i32>,
  diagBufPtr: usize
): i32 {
  if (elListId < 0) return 0;
  let arena: CstArena = tbl.arena;
  let errs: i32 = 0;

  let mark: usize = scratchMark();
  defer scratchReset(mark);
  let dcBox: ptr<ClassId> = scratchAlloc(4) as ptr<ClassId>;
  let rClsBox: ptr<ClassId> = scratchAlloc(4) as ptr<ClassId>;

  let elemId: CstId = cstFirstChild(arena, elListId);
  while (elemId >= 0) {
    if (moIsRule(arena, elemId, CST_R_ELEMENT)) {
      let subClsDef: CstId = moFindChildRule(arena, elemId, CST_R_CLASS_DEFINITION);
      if (subClsDef >= 0) {
        let idNId: CstId = moClassNameNode(arena, subClsDef);
        if (idNId >= 0) {
          let nestedCls: ClassId = moLookupClass(tbl, classId, cstTextPtr(arena, idNId), cstTextLen(arena, idNId));
          if (nestedCls >= 0 && refCntBox[0] < 64) {
            refClasses[refCntBox[0]] = nestedCls;
            refCntBox[0] += 1;
          }
        }
      } else {
        let ccId: CstId = moFindChildRule(arena, elemId, CST_R_COMPONENT_CLAUSE);
        if (ccId >= 0) {
          let flags: CompFlags = moCompClauseFlags(arena, ccId, elemId, isProtected);
          let typeId: CstId = moCompClauseType(arena, ccId);
          let compClsId: ClassId = CLASS_NONE;
          let declSemTy: i32 = TY_UNKNOWN;
          let declCls: ClassId = CLASS_NONE;
          if (typeId >= 0) {
            let typeN: CstNode = cstNode(arena, typeId);
            let tPtr: usize = arena.srcPtr + (typeN.start as usize);
            let tLen: i32 = typeN.end - typeN.start;
            if (isBuiltinMoType(tPtr, tLen)) {
              declSemTy = builtinNameToSemTy(tPtr, tLen);
            } else {
              compClsId = moLookupClass(tbl, classId, tPtr, tLen);
              if (compClsId < 0) {
                errs += emitDiagUnique(diagBufPtr, 2003, typeN.start, typeN.end, "Class not found in scope." as usize, 25);
              } else {
                if (refCntBox[0] < 64) {
                  refClasses[refCntBox[0]] = compClsId;
                  refCntBox[0] += 1;
                }
                let rawCls: ClassId = findRawClassByName(tbl, classId, tPtr, tLen);
                if (rawCls >= 0 && rawCls != compClsId && refCntBox[0] < 64) {
                  refClasses[refCntBox[0]] = rawCls;
                  refCntBox[0] += 1;
                }
                compClsId = findClassRedeclInExtends(tbl, classId, compClsId, 0);
                declSemTy = classToSemTy(tbl, compClsId, dcBox);
                declCls = dcBox[0];
              }
            }
          }
          let cListId: CstId = moFindChildRule(arena, ccId, CST_R_COMPONENT_LIST);
          if (cListId >= 0) {
            let cdId: CstId = cstFirstChild(arena, cListId);
            while (cdId >= 0) {
              if (moIsRule(arena, cdId, CST_R_COMPONENT_DECLARATION)) {
                let cdN: CstNode = cstNode(arena, cdId);
                if (clsSpec == MO_CLS_TYPE) {
                  errs += emitDiagUniqueCstr(diagBufPtr, 4017, cdN.start, cdN.end, "Class specialization 'type' can only be derived from predefined types." as ptr<u8>);
                }
                if (clsSpec == MO_CLS_FUNCTION && (flags & MO_PFX_PROTECTED) != 0 && (flags & (MO_PFX_INPUT | MO_PFX_OUTPUT)) != 0) {
                  errs += emitDiagUniqueCstr(diagBufPtr, 4011, cdN.start, cdN.end, "function variables that are input/output must be public." as ptr<u8>);
                }
                if (clsSpec == MO_CLS_FUNCTION && isProtected == 0 && (flags & (MO_PFX_INPUT | MO_PFX_OUTPUT)) == 0 && (flags & (MO_PFX_CONST | MO_PFX_PARAM)) != 0) {
                  errs += emitDiagUniqueCstr(diagBufPtr, 4017, cdN.start, cdN.end, "Public function variables with constant or parameter variability must be protected." as ptr<u8>);
                }
                if (clsSpec == MO_CLS_RECORD && (flags & (MO_PFX_INPUT | MO_PFX_OUTPUT | MO_PFX_FLOW | MO_PFX_STREAM)) != 0) {
                  errs += emitDiagUniqueCstr(diagBufPtr, 4017, cdN.start, cdN.end, "Record components cannot have input, output, flow, or stream prefixes." as ptr<u8>);
                }
                if (clsSpec == MO_CLS_PACKAGE && (flags & MO_PFX_CONST) == 0) {
                  errs += emitDiagUniqueCstr(diagBufPtr, 4017, cdN.start, cdN.end, "Variable in package is not constant." as ptr<u8>);
                }
                if (clsSpec == MO_CLS_FUNCTION && compClsId >= 0) {
                  let rcComp: ClassId = moResolveClassAlias(tbl, compClsId);
                  let rceComp: MoClassEntry = moClassEntry(tbl, rcComp);
                  if ((rceComp as usize) != 0) {
                    let rSpecComp: ClassFlags = rceComp.kindFlags & 255;
                    if (rSpecComp == MO_CLS_MODEL || rSpecComp == MO_CLS_BLOCK || rSpecComp == MO_CLS_CONNECTOR || rSpecComp == MO_CLS_PACKAGE) {
                      errs += emitDiagUniqueCstr(diagBufPtr, 4017, cdN.start, cdN.end, "Invalid type for function component." as ptr<u8>);
                    }
                  }
                }
                if (compClsId >= 0 && (flags & (MO_PFX_PARAM | MO_PFX_CONST)) != 0 &&
                    moIsConnectorClass(tbl, compClsId) &&
                    resolveShortBuiltinSemTy(tbl, compClsId, 0 as ptr<ClassId>, 0) == TY_UNKNOWN) {
                  errs += emitDiagUnique(diagBufPtr, 4017, cdN.start, cdN.end, "Invalid variability parameter on connector." as usize, 43);
                }
                errs += checkSubsNonNegative(arena, moDeclDims(arena, cdId), diagBufPtr);
                errs += checkSubsNonNegative(arena, moFindChildRule(arena, ccId, CST_R_ARRAY_SUBSCRIPTS), diagBufPtr);
                let compNameId: CstId = moDeclNameNode(arena, cdId);
                if (compNameId >= 0) {
                  let compNameN: CstNode = cstNode(arena, compNameId);
                  if (stdSliceEq(arena.srcPtr + (compNameN.start as usize), compNameN.end - compNameN.start, "time" as usize, 4)) {
                    errs += emitDiagUniqueCstr(diagBufPtr, 4017, cdN.start, cdN.end, "Identifier time is reserved for the built-in element with the same name." as ptr<u8>);
                  }
                  let cid: NameId = stringInternerIntern(tbl.internerPtr, arena.srcPtr + (compNameN.start as usize), compNameN.end - compNameN.start);
                  if (hashMapU64Get(seenComps, cid as u64, 0i64) != 0) {
                    errs += emitDiagUnique(diagBufPtr, 2001, compNameN.start, compNameN.end, "Duplicate element in scope." as usize, 27);
                  } else {
                    hashMapU64Set(seenComps, cid as u64, 1i64);
                    if (clsSpec != MO_CLS_FUNCTION && (flags & MO_PFX_REDECLARE) == 0) {
                      errs += checkInheritedDuplicateComp(
                        tbl, classId, arena.srcPtr + (compNameN.start as usize), compNameN.end - compNameN.start,
                        flags, typeId, diagBufPtr, compNameN.start, compNameN.end
                      );
                    }
                    if (clsSpec != MO_CLS_FUNCTION && (flags & MO_PFX_REDECLARE) != 0) {
                      let inhFlagsBox: ptr<CompFlags> = scratchAlloc(4) as ptr<CompFlags>;
                      let inhSemTyBox: ptr<i32> = scratchAlloc(4) as ptr<i32>;
                      let inhConstrBox: ptr<ClassId> = scratchAlloc(4) as ptr<ClassId>;
                      let dupRedeclBox: ptr<i32> = scratchAlloc(4) as ptr<i32>;
                      inhFlagsBox[0] = 0;
                      inhSemTyBox[0] = TY_UNKNOWN;
                      let inhHit: ClassId = findInheritedElemInExtends(
                        tbl, classId, arena.srcPtr + (compNameN.start as usize), compNameN.end - compNameN.start,
                        inhFlagsBox, inhSemTyBox, inhConstrBox, dupRedeclBox
                      );
                      if (inhHit == CLASS_NONE) {
                        errs += emitDiagUniqueCstr(diagBufPtr, 4017, compNameN.start, compNameN.end, "Illegal redeclare of element, no inherited element with that name exists." as ptr<u8>);
                      } else {
                        if ((inhFlagsBox[0] & MO_PFX_REPLACEABLE) == 0) {
                          errs += emitDiagUniqueCstr(diagBufPtr, 4017, compNameN.start, compNameN.end, "Redeclaration requires element to be replaceable." as ptr<u8>);
                        }
                        if (dupRedeclBox[0] != 0) {
                          errs += emitDiagUniqueCstr(diagBufPtr, 4002, compNameN.start, compNameN.end, "Element is already redeclared in this scope." as ptr<u8>);
                        }
                        if ((inhSemTyBox[0] == TY_REAL && declSemTy == TY_INT) ||
                            (inhConstrBox[0] >= 0 && declCls >= 0 && !classIsSubtypeOf(tbl, declCls, inhConstrBox[0], 0))) {
                          errs += emitDiagUniqueCstr(diagBufPtr, 3001, compNameN.start, compNameN.end, "Type mismatch in redeclaration." as ptr<u8>);
                        }
                      }
                    }
                  }
                }
                let condExprId: CstId = moDeclCondExpr(arena, cdId);
                let condActive: bool = true;
                if (condExprId >= 0) {
                  if ((flags & MO_PFX_REDECLARE) != 0) {
                    errs += emitDiagUniqueCstr(diagBufPtr, 4017, cdN.start, cdN.end, "Invalid redeclaration, a redeclare may not have a condition attribute." as ptr<u8>);
                  }
                  errs += lintExprWalk(tbl, classId, condExprId, loopScope, diagBufPtr);
                  if (evalStaticBoolCond(tbl, classId, condExprId, 0) == 0) condActive = false;
                }
                let modId: CstId = moDeclMod(arena, cdId);
                if (modId >= 0 && condActive) {
                  errs += lintEmptyArraysWalk(tbl, modId, diagBufPtr);
                  let cmodId: CstId = moModClassMod(arena, modId);
                  if (cmodId >= 0) {
                    errs += lintModificationNode(tbl, classId, compClsId, declSemTy, ccId, cdId, cmodId, loopScope, diagBufPtr, false);
                  }
                  let bindExprId: CstId = moModBindingExpr(arena, modId);
                  if (bindExprId >= 0 && !moIsTok(arena, bindExprId, TOK_KW_BREAK)) {
                    errs += lintExprWalk(tbl, classId, bindExprId, loopScope, diagBufPtr);
                    let bindU: CstId = moUnwrapExpr(arena, bindExprId);
                    if (!isEmptyArrayCtor(arena, bindU)) {
                      let bN: CstNode = cstNode(arena, bindExprId);
                      let rTy: i32 = inferExprSemType(tbl, classId, bindExprId, loopScope, rClsBox);
                      if (!typesAreCompatible(tbl, declSemTy, declCls, rTy, rClsBox[0], false)) {
                        errs += emitDiagUnique(diagBufPtr, 3001, bN.start, bN.end, "Type mismatch in binding." as usize, 25);
                      }
                      if (!checkArrayLiteralDims(arena, ccId, cdId, bindExprId)) {
                        errs += emitDiagUnique(diagBufPtr, 4003, bN.start, bN.end, "Array dimension mismatch." as usize, 25);
                      }
                      if ((flags & MO_PFX_CONST) != 0 && clsSpec != MO_CLS_FUNCTION && !exprIsConst(tbl, classId, bindExprId, loopScope)) {
                        errs += emitDiagUnique(diagBufPtr, 4017, bN.start, bN.end, "Component of variability CONST has binding of higher variability." as usize, 63);
                      } else if ((flags & MO_PFX_PARAM) != 0 && clsSpec != MO_CLS_FUNCTION && exprContainsTime(arena, bindExprId)) {
                        errs += emitDiagUniqueCstr(diagBufPtr, 4017, bN.start, bN.end, "Built-in variable 'time' may only be used in a model or block." as ptr<u8>);
                      }
                    }
                  }
                }
              }
              cdId = cstNextSibling(arena, cdId);
            }
          }
        } else {
          let ext: CstId = moFindChildRule(arena, elemId, CST_R_EXTENDS_CLAUSE);
          if (ext >= 0) {
            let ts: CstId = cstField_type(arena as usize, ext);
            if (ts < 0) ts = moFindChildRule(arena, ext, CST_R_TYPE_SPECIFIER);
            if (ts >= 0) {
              let extMod: CstId = moFindChildRule(arena, ext, CST_R_CLASS_OR_INH_MODIFICATION);
              errs += lintBaseTypeAndMod(
                tbl, classId, clsSpec, false, ts, extMod, ext, loopScope, refClasses, refCntBox, diagBufPtr
              );
            }
          }
        }
      }
    }
    elemId = cstNextSibling(arena, elemId);
  }
  return errs;
}

function lintSyntaxErrorsWalk(arena: CstArena, nodeId: CstId, diagBufPtr: usize): i32 {
  if (nodeId < 0) return 0;
  let n: CstNode = cstNode(arena, nodeId);
  if (n.kind == CST_ERROR) {
    return emitDiagUniqueCstr(diagBufPtr, 1001, n.start, n.end, "Syntax error." as ptr<u8>);
  }
  let errs: i32 = 0;
  let ch: CstId = n.firstChild;
  while (ch >= 0) {
    errs += lintSyntaxErrorsWalk(arena, ch, diagBufPtr);
    ch = cstNextSibling(arena, ch);
  }
  return errs;
}

function isReservedEnumAttrName(p: usize, len: i32): bool {
  return stdSliceEq(p, len, "start" as usize, 5) ||
    stdSliceEq(p, len, "quantity" as usize, 8) ||
    stdSliceEq(p, len, "unit" as usize, 4) ||
    stdSliceEq(p, len, "displayUnit" as usize, 11) ||
    stdSliceEq(p, len, "min" as usize, 3) ||
    stdSliceEq(p, len, "max" as usize, 3) ||
    stdSliceEq(p, len, "nominal" as usize, 7) ||
    stdSliceEq(p, len, "fixed" as usize, 5) ||
    stdSliceEq(p, len, "stateSelect" as usize, 11);
}

function collectExprIdentsRec(arena: CstArena, internerPtr: usize, nodeId: CstId, outIds: ptr<NameId>, cntBox: ptr<i32>, maxCnt: i32): void {
  if (nodeId < 0 || cntBox[0] >= maxCnt) return;
  let n: CstNode = cstNode(arena, nodeId);
  if (n.firstChild >= 0 && n.kind == CST_R_COMPONENT_REFERENCE) {
    let seg: CstId = moFindChildRule(arena, nodeId, CST_R_COMP_REF_SEG);
    let idNode: CstId = moFindChildRule(arena, seg, CST_R_CLASS_IDENT) if seg >= 0 else CST_NONE;
    if (idNode >= 0) {
      let nid: NameId = stringInternerIntern(internerPtr, cstTextPtr(arena, idNode), cstTextLen(arena, idNode));
      outIds[cntBox[0]] = nid;
      cntBox[0] += 1;
    }
    return;
  }
  let ch: CstId = n.firstChild;
  while (ch >= 0) {
    collectExprIdentsRec(arena, internerPtr, ch, outIds, cntBox, maxCnt);
    ch = cstNextSibling(arena, ch);
  }
}

function checkFunctionDefaultArgsCycle(tbl: MoClassTable, clsNodeId: CstId, diagBufPtr: usize): i32 {
  let arena: CstArena = tbl.arena;
  let mark: usize = scratchMark();
  defer scratchReset(mark);
  let sec: ClassSections = moCollectClassSections(arena, clsNodeId, 32);
  let pNames: ptr<NameId> = scratchAlloc(32 * 4) as ptr<NameId>;
  let pBinds: ptr<CstId> = scratchAlloc(32 * 4) as ptr<CstId>;
  let pNodes: ptr<CstId> = scratchAlloc(32 * 4) as ptr<CstId>;
  let pCnt: i32 = 0;

  for (let i: i32 = 0; i < sec.elCount && pCnt < 32; i += 1) {
    let elemId: CstId = cstFirstChild(arena, sec.elLists[i]);
    while (elemId >= 0 && pCnt < 32) {
      if (moIsRule(arena, elemId, CST_R_ELEMENT)) {
        let ccId: CstId = moFindChildRule(arena, elemId, CST_R_COMPONENT_CLAUSE);
        if (ccId >= 0 && (moCompClauseFlags(arena, ccId, elemId, sec.elProt[i]) & MO_PFX_INPUT) != 0) {
          let cListId: CstId = moFindChildRule(arena, ccId, CST_R_COMPONENT_LIST);
          let cdId: CstId = cstFirstChild(arena, cListId) if cListId >= 0 else CST_NONE;
          while (cdId >= 0 && pCnt < 32) {
            if (moIsRule(arena, cdId, CST_R_COMPONENT_DECLARATION)) {
              let nid: CstId = moDeclNameNode(arena, cdId);
              if (nid >= 0) {
                let modId: CstId = moDeclMod(arena, cdId);
                let bId: CstId = moModBindingExpr(arena, modId) if modId >= 0 else CST_NONE;
                pNames[pCnt] = stringInternerIntern(tbl.internerPtr, cstTextPtr(arena, nid), cstTextLen(arena, nid));
                pBinds[pCnt] = bId;
                pNodes[pCnt] = cdId;
                pCnt += 1;
              }
            }
            cdId = cstNextSibling(arena, cdId);
          }
        }
      }
      elemId = cstNextSibling(arena, elemId);
    }
  }
  if (pCnt <= 0) return 0;

  let adj: ptr<u8> = scratchAlloc(32 * 32) as ptr<u8>;
  for (let k: i32 = 0; k < 32 * 32; k += 1) adj[k] = 0u8;
  let refIds: ptr<NameId> = scratchAlloc(64 * 4) as ptr<NameId>;
  let refCntBox: ptr<i32> = scratchAlloc(4) as ptr<i32>;
  for (let i: i32 = 0; i < pCnt; i += 1) {
    if (pBinds[i] >= 0) {
      refCntBox[0] = 0;
      collectExprIdentsRec(arena, tbl.internerPtr, pBinds[i], refIds, refCntBox, 64);
      for (let r: i32 = 0; r < refCntBox[0]; r += 1) {
        for (let j: i32 = 0; j < pCnt; j += 1) {
          if (refIds[r] == pNames[j]) adj[i * 32 + j] = 1u8;
        }
      }
    }
  }
  for (let k: i32 = 0; k < pCnt; k += 1) {
    for (let i: i32 = 0; i < pCnt; i += 1) {
      if (adj[i * 32 + k] != (0u8)) {
        for (let j: i32 = 0; j < pCnt; j += 1) {
          if (adj[k * 32 + j] != (0u8)) adj[i * 32 + j] = 1u8;
        }
      }
    }
  }
  for (let i: i32 = 0; i < pCnt; i += 1) {
    if (adj[i * 32 + i] != (0u8)) {
      let dn: CstNode = cstNode(arena, pNodes[i]);
      return emitDiagUniqueCstr(diagBufPtr, 4017, dn.start, dn.end, "Cyclic dependency in default function argument." as ptr<u8>);
    }
  }
  return 0;
}

function countStreamFlowInConnector(
  tbl: MoClassTable,
  clsId: ClassId,
  flowCntBox: ptr<i32>,
  streamCntBox: ptr<i32>,
  depth: i32
): void {
  if (depth > 8 || clsId < 0) return;
  let arena: CstArena = tbl.arena;
  let ce: MoClassEntry = moClassEntry(tbl, clsId);
  if ((ce as usize) == 0) return;
  let sec: ClassSections = moCollectClassSections(arena, ce.cstNodeId, 64);
  for (let i: i32 = 0; i < sec.elCount; i += 1) {
    let elemId: CstId = cstFirstChild(arena, sec.elLists[i]);
    while (elemId >= 0) {
      if (moIsRule(arena, elemId, CST_R_ELEMENT)) {
        let ccId: CstId = moFindChildRule(arena, elemId, CST_R_COMPONENT_CLAUSE);
        if (ccId >= 0) {
          let fl: CompFlags = moCompClauseFlags(arena, ccId, elemId, sec.elProt[i]);
          let isFlow: bool = (fl & MO_PFX_FLOW) != 0;
          let isStream: bool = (fl & MO_PFX_STREAM) != 0;
          if (isFlow || isStream) {
            let cListId: CstId = moFindChildRule(arena, ccId, CST_R_COMPONENT_LIST);
            let cdId: CstId = cstFirstChild(arena, cListId) if cListId >= 0 else CST_NONE;
            while (cdId >= 0) {
              if (moIsRule(arena, cdId, CST_R_COMPONENT_DECLARATION)) {
                if (isFlow) flowCntBox[0] += 1;
                if (isStream) streamCntBox[0] += 1;
              }
              cdId = cstNextSibling(arena, cdId);
            }
          }
        } else {
          let ext: CstId = moFindChildRule(arena, elemId, CST_R_EXTENDS_CLAUSE);
          if (ext >= 0) {
            let ts: CstId = cstField_type(arena as usize, ext);
            if (ts < 0) ts = moFindChildRule(arena, ext, CST_R_TYPE_SPECIFIER);
            if (ts >= 0) {
              let bCls: ClassId = moLookupClass(tbl, clsId, cstTextPtr(arena, ts), cstTextLen(arena, ts));
              if (bCls >= 0) countStreamFlowInConnector(tbl, bCls, flowCntBox, streamCntBox, depth + 1);
            }
          }
        }
      }
      elemId = cstNextSibling(arena, elemId);
    }
  }
}

function checkAlgAssignedConflictWalk(
  tbl: MoClassTable,
  nodeId: CstId,
  secMap: usize,
  globalMap: usize,
  diagBufPtr: usize
): i32 {
  if (nodeId < 0) return 0;
  let arena: CstArena = tbl.arena;
  let n: CstNode = cstNode(arena, nodeId);
  let errs: i32 = 0;
  if (n.firstChild >= 0 && n.kind == CST_R_STATEMENT) {
    let fc: CstId = n.firstChild;
    if (moIsRule(arena, fc, CST_R_COMPONENT_REFERENCE) && !moCallExtract(arena, nodeId).isCall) {
      let mark: usize = scratchMark();
      let dotted: StrSlice = buildCompRefDottedName(arena, fc) if compRefHasSubscripts(arena, fc) else strSlice(cstTextPtr(arena, fc), cstTextLen(arena, fc));
      let nid: NameId = stringInternerIntern(tbl.internerPtr, dotted.ptr, dotted.len);
      scratchReset(mark);
      if (hashMapU64Get(secMap, nid as u64, 0i64) == 0) {
        hashMapU64Set(secMap, nid as u64, 1i64);
        if (hashMapU64Get(globalMap, nid as u64, 0i64) != 0) {
          let fcn: CstNode = cstNode(arena, fc);
          errs += emitDiagUniqueCstr(diagBufPtr, 4017, fcn.start, fcn.end, "Variable assigned in multiple algorithm sections." as ptr<u8>);
        }
      }
      return errs;
    }
  }
  let ch: CstId = n.firstChild;
  while (ch >= 0) {
    errs += checkAlgAssignedConflictWalk(tbl, ch, secMap, globalMap, diagBufPtr);
    ch = cstNextSibling(arena, ch);
  }
  return errs;
}

function lintClassRec(tbl: MoClassTable, classId: ClassId, diagBufPtr: usize, visited: usize): i32 {
  if (classId < 0) return 0;
  if (hashMapU64Get(visited, classId as u64, 0i64) != 0) return 0;
  hashMapU64Set(visited, classId as u64, 1i64);

  let arena: CstArena = tbl.arena;
  let ce: MoClassEntry = moClassEntry(tbl, classId);
  if ((ce as usize) == 0) return 0;
  let clsSpec: ClassFlags = ce.kindFlags & 255;
  let errs: i32 = 0;

  let spec: CstId = moClassSpec(arena, ce.cstNodeId);
  if (spec < 0) return 0;

  let mark: usize = scratchMark();
  defer scratchReset(mark);
  let refClasses: ptr<ClassId> = scratchAlloc(64 * 4) as ptr<ClassId>;
  let refCntBox: ptr<i32> = scratchAlloc(4) as ptr<i32>;
  refCntBox[0] = 0;

  let seenComps: usize = hashMapU64New(0, 32);
  let loopScope: usize = hashMapU64New(0, 16);

  errs += lintSyntaxErrorsWalk(arena, ce.cstNodeId, diagBufPtr);

  if (moIsRule(arena, spec, CST_R_SHORT_CLASS_SPECIFIER)) {
    if (moHasChildTok(arena, spec, TOK_KW_ENUMERATION)) {
      let enumListId: CstId = moFindChildRule(arena, spec, CST_R_ENUM_LIST);
      if (enumListId >= 0) {
        let seenLits: usize = hashMapU64New(0, 16);
        let lId: CstId = cstFirstChild(arena, enumListId);
        while (lId >= 0) {
          if (moIsRule(arena, lId, CST_R_ENUMERATION_LITERAL)) {
            let idNId: CstId = moFindChildRule(arena, lId, CST_R_CLASS_IDENT);
            let targetLitNode: CstId = idNId if idNId >= 0 else lId;
            let ln: CstNode = cstNode(arena, targetLitNode);
            let lp: usize = arena.srcPtr + (ln.start as usize);
            let ll: i32 = ln.end - ln.start;
            if (isReservedEnumAttrName(lp, ll)) {
              errs += emitDiagUniqueCstr(diagBufPtr, 4017, ln.start, ln.end, "Invalid use of reserved attribute name as enumeration literal." as ptr<u8>);
            }
            let lid: NameId = stringInternerIntern(tbl.internerPtr, lp, ll);
            if (hashMapU64Get(seenLits, lid as u64, 0i64) != 0) {
              errs += emitDiagUniqueCstr(diagBufPtr, 2001, ln.start, ln.end, "Enumeration has duplicate names." as ptr<u8>);
            } else {
              hashMapU64Set(seenLits, lid as u64, 1i64);
            }
          }
          lId = cstNextSibling(arena, lId);
        }
      }
    } else {
      let ts: CstId = moFindChildRule(arena, spec, CST_R_TYPE_SPECIFIER);
      if (ts >= 0) {
        let modId: CstId = moFindChildRule(arena, spec, CST_R_CLASS_MODIFICATION);
        errs += lintBaseTypeAndMod(
          tbl, classId, clsSpec, true, ts, modId, ce.cstNodeId, loopScope, refClasses, refCntBox, diagBufPtr
        );
      }
    }
  } else if (moIsRule(arena, spec, CST_R_DER_CLASS_SPECIFIER)) {
    let ts: CstId = moFindChildRule(arena, spec, CST_R_TYPE_SPECIFIER);
    if (ts >= 0) {
      let bN: CstNode = cstNode(arena, ts);
      let bp: usize = arena.srcPtr + (bN.start as usize);
      let bl: i32 = bN.end - bN.start;
      let bClsId: ClassId = moLookupClass(tbl, classId, bp, bl);
      if (bClsId < 0 && !isBuiltinMoType(bp, bl)) {
        errs += emitDiagUnique(diagBufPtr, 2003, bN.start, bN.end, "Class not found in scope." as usize, 25);
      } else if (bClsId >= 0 && refCntBox[0] < 64) {
        refClasses[refCntBox[0]] = bClsId;
        refCntBox[0] += 1;
      }
    }
  } else if (moIsRule(arena, spec, CST_R_LONG_CLASS_SPECIFIER)) {
    let nameNodeId: CstId = moClassNameNode(arena, ce.cstNodeId);
    let endIdNodeId: CstId = moClassEndIdentNode(arena, ce.cstNodeId);
    if (nameNodeId >= 0 && endIdNodeId >= 0) {
      let nameN: CstNode = cstNode(arena, nameNodeId);
      let endN: CstNode = cstNode(arena, endIdNodeId);
      if (!stdSliceEq(arena.srcPtr + (nameN.start as usize), nameN.end - nameN.start, arena.srcPtr + (endN.start as usize), endN.end - endN.start)) {
        errs += emitDiagUnique(diagBufPtr, 2005, endN.start, endN.end, "Class identifier mismatch." as usize, 26);
      }
    }

    let sec: ClassSections = moCollectClassSections(arena, ce.cstNodeId, 64);
    if (clsSpec == MO_CLS_CONNECTOR) {
      let fCntBox: ptr<i32> = scratchAlloc(4) as ptr<i32>;
      let sCntBox: ptr<i32> = scratchAlloc(4) as ptr<i32>;
      fCntBox[0] = 0;
      sCntBox[0] = 0;
      countStreamFlowInConnector(tbl, classId, fCntBox, sCntBox, 0);
      if (sCntBox[0] > 0 && fCntBox[0] != 1) {
        let cn: CstNode = cstNode(arena, ce.cstNodeId);
        errs += emitDiagUniqueCstr(diagBufPtr, 4017, cn.start, cn.end, "Invalid stream connector: A stream connector must have exactly one flow variable." as ptr<u8>);
      }
    }
    for (let i: i32 = 0; i < sec.elCount; i += 1) {
      if (sec.elProt[i] != 0 && cstFirstChild(arena, sec.elLists[i]) >= 0) {
        let eln: CstNode = cstNode(arena, sec.elLists[i]);
        if (clsSpec == MO_CLS_CONNECTOR) {
          errs += emitDiagUniqueCstr(diagBufPtr, 4017, eln.start, eln.end, "Protected sections are not allowed in connector." as ptr<u8>);
        } else if (clsSpec == MO_CLS_RECORD) {
          errs += emitDiagUniqueCstr(diagBufPtr, 4017, eln.start, eln.end, "Protected sections are not allowed in record." as ptr<u8>);
        }
      }
      errs += lintElementList(
        tbl, classId, clsSpec, sec.elLists[i], sec.elProt[i], seenComps, loopScope, refClasses, refCntBox, diagBufPtr
      );
    }
    if (clsSpec == MO_CLS_FUNCTION) {
      errs += checkFunctionDefaultArgsCycle(tbl, ce.cstNodeId, diagBufPtr);
    }
    for (let i: i32 = 0; i < sec.eqCount; i += 1) {
      let eqSec: CstId = sec.eqSecs[i];
      let eqn: CstNode = cstNode(arena, eqSec);
      if (clsSpec == MO_CLS_CONNECTOR) {
        errs += emitDiagUniqueCstr(diagBufPtr, 4017, eqn.start, eqn.end, "Equations are not allowed in connector." as ptr<u8>);
      } else if (clsSpec == MO_CLS_RECORD) {
        errs += emitDiagUniqueCstr(diagBufPtr, 4017, eqn.start, eqn.end, "Equations are not allowed in record." as ptr<u8>);
      } else if (clsSpec == MO_CLS_PACKAGE) {
        errs += emitDiagUniqueCstr(diagBufPtr, 4017, eqn.start, eqn.end, "Equations are not allowed in package." as ptr<u8>);
      }
      errs += lintEmptyArraysWalk(tbl, eqSec, diagBufPtr);
      let isInitSec: bool = sec.eqInit[i] != 0;
      let eqId: CstId = eqn.firstChild;
      while (eqId >= 0) {
        if (moIsRule(arena, eqId, CST_R_SOME_EQUATION)) {
          errs += lintEqOrAlgItem(tbl, classId, eqId, false, false, isInitSec, false, loopScope, diagBufPtr);
        }
        eqId = cstNextSibling(arena, eqId);
      }
    }
    let globalAlgAssigns: usize = hashMapU64New(0, 16) if (sec.algCount >= 2 && clsSpec != MO_CLS_FUNCTION) else 0;
    for (let i: i32 = 0; i < sec.algCount; i += 1) {
      let algSec: CstId = sec.algSecs[i];
      let algn: CstNode = cstNode(arena, algSec);
      if (clsSpec == MO_CLS_CONNECTOR) {
        errs += emitDiagUniqueCstr(diagBufPtr, 4017, algn.start, algn.end, "Algorithm sections are not allowed in connector." as ptr<u8>);
      } else if (clsSpec == MO_CLS_RECORD) {
        errs += emitDiagUniqueCstr(diagBufPtr, 4017, algn.start, algn.end, "Algorithm sections are not allowed in record." as ptr<u8>);
      } else if (clsSpec == MO_CLS_PACKAGE) {
        errs += emitDiagUniqueCstr(diagBufPtr, 4017, algn.start, algn.end, "Algorithm sections are not allowed in package." as ptr<u8>);
      }
      errs += lintEmptyArraysWalk(tbl, algSec, diagBufPtr);
      let isInitSec: bool = sec.algInit[i] != 0;
      if (!isInitSec && globalAlgAssigns != 0) {
        let secMap: usize = hashMapU64New(0, 16);
        errs += checkAlgAssignedConflictWalk(tbl, algSec, secMap, globalAlgAssigns, diagBufPtr);
        let stScan: CstId = algn.firstChild;
        // Record all vars assigned in this section into globalAlgAssigns after checking against previous sections
        let secMap2: usize = hashMapU64New(0, 16);
        checkAlgAssignedConflictWalk(tbl, algSec, globalAlgAssigns, secMap2, diagBufPtr);
      }
      let stId: CstId = algn.firstChild;
      while (stId >= 0) {
        if (moIsRule(arena, stId, CST_R_STATEMENT)) {
          errs += lintEqOrAlgItem(tbl, classId, stId, true, false, isInitSec, false, loopScope, diagBufPtr);
        }
        stId = cstNextSibling(arena, stId);
      }
    }
  }

  for (let ri: i32 = 0; ri < refCntBox[0]; ri += 1) {
    errs += lintClassRec(tbl, refClasses[ri], diagBufPtr, visited);
  }
  return errs;
}

// Lints a class for M1001, M1003, M2001-M2005, M3001-M3004, M3006, M3009, M4001-M4008, M4011, M4017, M4023-M4025, M5001, M5038-M5040.
export function moLintClass(tbl: MoClassTable, classId: ClassId, diagBufPtr: usize): i32 {
  let prevVisited: usize = gLintVisited;
  if (gLintDepth == 0) gLintVisited = hashMapU64New(0, 16);
  gLintDepth += 1;
  let errs: i32 = lintClassRec(tbl, classId, diagBufPtr, gLintVisited);
  gLintDepth -= 1;
  if (gLintDepth == 0) gLintVisited = prevVisited;
  return errs;
}
