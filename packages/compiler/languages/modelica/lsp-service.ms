// SPDX-License-Identifier: AGPL-3.0-or-later
// Modelica Language Server Diagnostics, Go-to-Definition, Hover, Completions, Semantic Tokens & Graphics Helpers.

import { scratchAlloc, scratchMark, scratchReset } from "../../stage0/arena";
import { stdSliceEq } from "../../std/alloc/arena";
import { hashMapU64Get, hashMapU64New, hashMapU64Set } from "../../std/collections/hashmap-u64";
import {
  dslAddKeyword,
  dslAddOp,
  dslNewLexer,
  dslTokAt,
  dslTokenize,
  DslLexer,
  DslTok,
  LEX_EOF,
  LEX_FLOAT,
  LEX_IDENT,
  LEX_INT,
  LEX_KW_BASE,
  LEX_OP_BASE,
  LEX_STR,
} from "../../dsl/automata";
import { CstArena, CstNode } from "../../dsl/linear-cst";
import { kvCount, kvMapNew, KvEntry, KvMap } from "../../dsl/kv-extractor";
import {
  diagBufNew,
  StdBuf,
  stdBufByte,
  stdBufDataPtr,
  stdBufI32,
  stdBufLen,
  stdBufNew,
  stdBufSlice,
  stdBufStr,
} from "../../std/text/buf";
import { stringInternerIntern } from "../../std/text/interner";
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
  GLR_OP_ASSIGN,
  GLR_OP_DOT_MINUS,
  GLR_OP_DOT_PLUS,
  GLR_OP_DOT_POW,
  GLR_OP_DOT_SLASH,
  GLR_OP_DOT_STAR,
  GLR_OP_EQEQ,
  GLR_OP_GE,
  GLR_OP_LE,
  GLR_OP_NEQ,
  NameId,
  RuleKind,
  TokKind,
  UnpackedArg,
} from "./types";
import { moClassEntry, moIndexProgram, moIsConnectorClass, moLookupClass, moResolveClassAlias, MoClassEntry, MoClassTable } from "./indexer";
import {
  MO_CLS_BLOCK,
  MO_CLS_CLASS,
  MO_CLS_CONNECTOR,
  MO_CLS_EXPANDABLE_FLAG,
  MO_CLS_FUNCTION,
  MO_CLS_MODEL,
  MO_CLS_PACKAGE,
  MO_CLS_PARTIAL_FLAG,
  MO_CLS_RECORD,
  MO_CLS_TYPE,
  MO_MOD_REDECLARE,
  MO_MOD_REPLACEABLE,
  MO_PFX_CONST,
  MO_PFX_DISCRETE,
  MO_PFX_FLOW,
  MO_PFX_INPUT,
  MO_PFX_OUTPUT,
  MO_PFX_PARAM,
  MO_PFX_PROTECTED,
  MO_PFX_STREAM,
  moCallExtract,
  moClassEndIdentNode,
  moClassKindFlags,
  moClassNameNode,
  moClassSpec,
  moCollectCallArgs,
  moCollectClassSections,
  moCompClauseFlags,
  moCompClauseType,
  moDeclAnn,
  moDeclNameNode,
  moExtractAnnotationKv,
  moFindChildRule,
  moFindChildTok,
  moFirstLeafKind,
  moHasChildTok,
  moHasTokRec,
  moIsRule,
  moIsTok,
  moParseProgram,
  moUnpackArgument,
  moUnwrapExpr,
  TOK_LBRACE,
  TOK_LBRACK,
  TOK_LPAREN,
} from "./cst-helpers";
import {
  CST_R_ADD_OP,
  CST_R_ANNOTATION_CLAUSE,
  CST_R_ARG_OR_INH,
  CST_R_ARG_OR_INH_LIST,
  CST_R_ARGUMENT,
  CST_R_ARGUMENT_LIST,
  CST_R_ARITHMETIC_EXPR,
  CST_R_ARRAY_ARGUMENTS,
  CST_R_CLASS_DEFINITION,
  CST_R_CLASS_IDENT,
  CST_R_CLASS_MODIFICATION,
  CST_R_CLASS_OR_INH_MODIFICATION,
  CST_R_COMP_REF_SEG,
  CST_R_COMPONENT_CLAUSE,
  CST_R_COMPONENT_CLAUSE1,
  CST_R_COMPONENT_DECLARATION,
  CST_R_COMPONENT_LIST,
  CST_R_COMPONENT_REFERENCE,
  CST_R_COMPOSITION,
  CST_R_DECLARATION,
  CST_R_DER_CLASS_SPECIFIER,
  CST_R_DESCRIPTION,
  CST_R_ELEMENT,
  CST_R_ENUM_LIST,
  CST_R_ENUMERATION_LITERAL,
  CST_R_EXPRESSION,
  CST_R_EXPRESSION_LIST,
  CST_R_EXTENDS_CLAUSE,
  CST_R_EXTERNAL_TAIL,
  CST_R_FUNCTION_CALL,
  CST_R_FUNCTION_CALL_ARGS,
  CST_R_LONG_CLASS_SPECIFIER,
  CST_R_MATRIX_ROWS,
  CST_R_OPT_EXPR,
  CST_R_OUTPUT_EXPRESSION_LIST,
  CST_R_PRIMARY,
  CST_R_SHORT_CLASS_SPECIFIER,
  CST_R_STATEMENT,
  CST_R_TYPE_PREFIX,
  CST_R_TYPE_SPECIFIER,
  cstField_name,
  cstField_type,
  TOK_KW_ALGORITHM,
  TOK_KW_AND,
  TOK_KW_ANNOTATION,
  TOK_KW_BLOCK,
  TOK_KW_BREAK,
  TOK_KW_CLASS,
  TOK_KW_CONNECT,
  TOK_KW_CONNECTOR,
  TOK_KW_CONSTANT,
  TOK_KW_CONSTRAINEDBY,
  TOK_KW_DER,
  TOK_KW_DISCRETE,
  TOK_KW_EACH,
  TOK_KW_ELSE,
  TOK_KW_ELSEIF,
  TOK_KW_ELSEWHEN,
  TOK_KW_ENCAPSULATED,
  TOK_KW_END,
  TOK_KW_ENUMERATION,
  TOK_KW_EQUATION,
  TOK_KW_EXPANDABLE,
  TOK_KW_EXTENDS,
  TOK_KW_EXTERNAL,
  TOK_KW_FALSE,
  TOK_KW_FINAL,
  TOK_KW_FLOW,
  TOK_KW_FOR,
  TOK_KW_FUNCTION,
  TOK_KW_IF,
  TOK_KW_IMPURE,
  TOK_KW_IN,
  TOK_KW_INITIAL,
  TOK_KW_INNER,
  TOK_KW_INPUT,
  TOK_KW_LOOP,
  TOK_KW_MODEL,
  TOK_KW_NOT,
  TOK_KW_OPERATOR,
  TOK_KW_OR,
  TOK_KW_OUTER,
  TOK_KW_OUTPUT,
  TOK_KW_PACKAGE,
  TOK_KW_PARAMETER,
  TOK_KW_PARTIAL,
  TOK_KW_PROTECTED,
  TOK_KW_PUBLIC,
  TOK_KW_PURE,
  TOK_KW_RECORD,
  TOK_KW_REDECLARE,
  TOK_KW_REPLACEABLE,
  TOK_KW_RETURN,
  TOK_KW_STREAM,
  TOK_KW_THEN,
  TOK_KW_TIME,
  TOK_KW_TRUE,
  TOK_KW_TYPE,
  TOK_KW_WHEN,
  TOK_KW_WHILE,
  TOK_KW_WITHIN,
} from "./glr-tables";
import { moLintClass } from "./queries";

// LSP CompletionItemKind constants
const LSP_COMP_FUNCTION: i32 = 3;
const LSP_COMP_FIELD: i32 = 5;
const LSP_COMP_VARIABLE: i32 = 6;
const LSP_COMP_CLASS: i32 = 7;
const LSP_COMP_INTERFACE: i32 = 8;
const LSP_COMP_MODULE: i32 = 9;
const LSP_COMP_KEYWORD: i32 = 14;
const LSP_COMP_ENUM_MEMBER: i32 = 20;
const LSP_COMP_CONSTANT: i32 = 21;
const LSP_COMP_STRUCT: i32 = 22;

// Semantic token classification tags
const SEM_TOK_CLASS: i32 = 1;
const SEM_TOK_TYPE: i32 = 2;
const SEM_TOK_PARAM: i32 = 3;
const SEM_TOK_VAR: i32 = 4;
const SEM_TOK_FUNC: i32 = 5;
const SEM_TOK_PKG: i32 = 6;

const TOK_PLUS: TokKind = 1043;
const TOK_MINUS: TokKind = 1045;

@inline
function bufByte(buf: StdBuf, v: i32): void {
  stdBufByte(buf as usize, v);
}

@inline
function bufStr(buf: StdBuf, s: ptr<u8>): void {
  stdBufStr(buf as usize, s);
}

@inline
function bufI32(buf: StdBuf, v: i32): void {
  stdBufI32(buf as usize, v);
}

@inline
function bufSlice(buf: StdBuf, p: usize, len: i32): void {
  stdBufSlice(buf as usize, p, len);
}

@inline
function isOptExprNode(arena: CstArena, id: CstId): bool {
  if (id < 0) return false;
  let n: CstNode = cstNode(arena, id);
  return (n.firstChild >= 0 || n.end == n.start) && n.kind == CST_R_OPT_EXPR;
}

function isIdentStartByte(ch: i32): bool {
  return (ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122) || ch == 95;
}

function isIdentContByte(ch: i32): bool {
  return isIdentStartByte(ch) || (ch >= 48 && ch <= 57);
}

function isBuiltinTypeSlice(p: usize, len: i32): bool {
  return (
    stdSliceEq(p, len, "Real" as usize, 4) ||
    stdSliceEq(p, len, "Integer" as usize, 7) ||
    stdSliceEq(p, len, "Boolean" as usize, 7) ||
    stdSliceEq(p, len, "String" as usize, 6) ||
    stdSliceEq(p, len, "StateSelect" as usize, 11) ||
    stdSliceEq(p, len, "ExternalObject" as usize, 14)
  );
}

function emitJsonStr(buf: StdBuf, p: usize, len: i32): void {
  bufByte(buf, 34); // '"'
  for (let i: i32 = 0; i < len; i += 1) {
    let c: i32 = load<u8>(p + (i as usize)) as i32;
    if (c == 34 || c == 92) {
      bufByte(buf, 92);
      bufByte(buf, c);
    } else if (c == 10) {
      bufByte(buf, 92);
      bufByte(buf, 110);
    } else if (c == 13) {
      bufByte(buf, 92);
      bufByte(buf, 114);
    } else if (c == 9) {
      bufByte(buf, 92);
      bufByte(buf, 116);
    } else if (c >= 32) {
      bufByte(buf, c);
    }
  }
  bufByte(buf, 34);
}

function emitJsonKey(buf: StdBuf, key: ptr<u8>): void {
  bufByte(buf, 34);
  bufStr(buf, key);
  bufByte(buf, 34);
  bufByte(buf, 58);
}

function emitJsonCstr(buf: StdBuf, s: ptr<u8>): void {
  bufByte(buf, 34);
  bufStr(buf, s);
  bufByte(buf, 34);
}

function emitClassKindPrefix(buf: StdBuf, kindFlags: ClassFlags): void {
  if ((kindFlags & MO_CLS_PARTIAL_FLAG) != 0) bufStr(buf, "partial " as ptr<u8>);
  if ((kindFlags & MO_CLS_EXPANDABLE_FLAG) != 0) bufStr(buf, "expandable " as ptr<u8>);
  let k: ClassFlags = kindFlags & 255;
  if (k == MO_CLS_CONNECTOR) bufStr(buf, "connector " as ptr<u8>);
  else if (k == MO_CLS_RECORD) bufStr(buf, "record " as ptr<u8>);
  else if (k == MO_CLS_PACKAGE) bufStr(buf, "package " as ptr<u8>);
  else if (k == MO_CLS_FUNCTION) bufStr(buf, "function " as ptr<u8>);
  else if (k == MO_CLS_TYPE) bufStr(buf, "type " as ptr<u8>);
  else if (k == MO_CLS_BLOCK) bufStr(buf, "block " as ptr<u8>);
  else if (k == MO_CLS_CLASS) bufStr(buf, "class " as ptr<u8>);
  else bufStr(buf, "model " as ptr<u8>);
}

function classKindToCompKind(kindFlags: ClassFlags): i32 {
  let k: ClassFlags = kindFlags & 255;
  if (k == MO_CLS_CONNECTOR) return LSP_COMP_INTERFACE;
  if (k == MO_CLS_PACKAGE) return LSP_COMP_MODULE;
  if (k == MO_CLS_FUNCTION) return LSP_COMP_FUNCTION;
  if (k == MO_CLS_RECORD) return LSP_COMP_STRUCT;
  return LSP_COMP_CLASS;
}

function findEnclosingClassAtOffset(tbl: MoClassTable, offset: i32): ClassId {
  let arena: CstArena = tbl.arena;
  let bestId: ClassId = CLASS_NONE;
  let bestSpan: i32 = 2147483647;
  for (let cid: ClassId = 0; cid < tbl.classCount; cid += 1) {
    let ce: MoClassEntry = moClassEntry(tbl, cid);
    if ((ce as usize) == 0 || ce.cstNodeId < 0) continue;
    let cn: CstNode = cstNode(arena, ce.cstNodeId);
    if (offset >= cn.start && offset <= cn.end) {
      let span: i32 = cn.end - cn.start;
      if (span <= bestSpan) {
        bestSpan = span;
        bestId = cid;
      }
    }
  }
  if (bestId >= 0) return bestId;
  // Fallback for incomplete syntax (missing `end`): pick the latest class starting before offset
  let lastBefore: ClassId = CLASS_NONE;
  let lastStart: i32 = -1;
  for (let cid: ClassId = 0; cid < tbl.classCount; cid += 1) {
    let ce: MoClassEntry = moClassEntry(tbl, cid);
    if ((ce as usize) == 0 || ce.cstNodeId < 0) continue;
    let cn: CstNode = cstNode(arena, ce.cstNodeId);
    if (cn.start <= offset && cn.start >= lastStart) {
      lastStart = cn.start;
      lastBefore = cid;
    }
  }
  return lastBefore;
}

function extractIdentSpanAt(srcPtr: usize, srcLen: i32, offset: i32, outStart: ptr<i32>, outEnd: ptr<i32>): bool {
  if (srcLen <= 0 || offset < 0) return false;
  let pos: i32 = offset;
  if (pos >= srcLen) pos = srcLen - 1;
  if (!isIdentContByte(load<u8>(srcPtr + (pos as usize)) as i32)) {
    if (pos > 0 && isIdentContByte(load<u8>(srcPtr + ((pos - 1) as usize)) as i32)) {
      pos -= 1;
    } else {
      return false;
    }
  }
  let s: i32 = pos;
  while (s > 0 && isIdentContByte(load<u8>(srcPtr + ((s - 1) as usize)) as i32)) s -= 1;
  let e: i32 = pos + 1;
  while (e < srcLen && isIdentContByte(load<u8>(srcPtr + (e as usize)) as i32)) e += 1;
  if (!isIdentStartByte(load<u8>(srcPtr + (s as usize)) as i32)) return false;
  outStart[0] = s;
  outEnd[0] = e;
  return e > s;
}

function extractDottedChainStart(srcPtr: usize, identStart: i32): i32 {
  let s: i32 = identStart;
  while (s >= 2) {
    if (load<u8>(srcPtr + ((s - 1) as usize)) != (46u8)) break;
    let prev: i32 = s - 2;
    if (!isIdentContByte(load<u8>(srcPtr + (prev as usize)) as i32)) break;
    while (prev > 0 && isIdentContByte(load<u8>(srcPtr + ((prev - 1) as usize)) as i32)) prev -= 1;
    if (!isIdentStartByte(load<u8>(srcPtr + (prev as usize)) as i32)) break;
    s = prev;
  }
  return s;
}

function findCompInElList(
  arena: CstArena,
  elListId: CstId,
  isProtected: CompFlags,
  classId: ClassId,
  namePtr: usize,
  nameLen: i32,
  outOwnerCls: ptr<ClassId>,
  outClauseId: ptr<CstId>,
  outFlags: ptr<CompFlags>
): CstId {
  if (elListId < 0) return CST_NONE;
  let ch: CstId = cstFirstChild(arena, elListId);
  while (ch >= 0) {
    if (moIsRule(arena, ch, CST_R_ELEMENT)) {
      let cc: CstId = moFindChildRule(arena, ch, CST_R_COMPONENT_CLAUSE);
      if (cc >= 0) {
        let cList: CstId = moFindChildRule(arena, cc, CST_R_COMPONENT_LIST);
        if (cList >= 0) {
          let cd: CstId = cstFirstChild(arena, cList);
          while (cd >= 0) {
            if (moIsRule(arena, cd, CST_R_COMPONENT_DECLARATION)) {
              let nameNId: CstId = moDeclNameNode(arena, cd);
              if (nameNId >= 0) {
                if (stdSliceEq(cstTextPtr(arena, nameNId), cstTextLen(arena, nameNId), namePtr, nameLen)) {
                  if ((outOwnerCls as usize) != 0) outOwnerCls[0] = classId;
                  if ((outClauseId as usize) != 0) outClauseId[0] = cc;
                  if ((outFlags as usize) != 0) outFlags[0] = moCompClauseFlags(arena, cc, ch, isProtected);
                  return cd;
                }
              }
            }
            cd = cstNextSibling(arena, cd);
          }
        }
      }
    }
    ch = cstNextSibling(arena, ch);
  }
  return CST_NONE;
}

function findCompInExtendsElList(
  tbl: MoClassTable,
  elListId: CstId,
  classId: ClassId,
  namePtr: usize,
  nameLen: i32,
  outOwnerCls: ptr<ClassId>,
  outClauseId: ptr<CstId>,
  outFlags: ptr<CompFlags>,
  depth: i32
): CstId {
  if (elListId < 0) return CST_NONE;
  let arena: CstArena = tbl.arena;
  let ch: CstId = cstFirstChild(arena, elListId);
  while (ch >= 0) {
    if (moIsRule(arena, ch, CST_R_ELEMENT)) {
      let ext: CstId = moFindChildRule(arena, ch, CST_R_EXTENDS_CLAUSE);
      if (ext >= 0) {
        let ts: CstId = cstField_type(arena as usize, ext);
        if (ts < 0) ts = moFindChildRule(arena, ext, CST_R_TYPE_SPECIFIER);
        if (ts >= 0) {
          let bCls: ClassId = moLookupClass(tbl, classId, cstTextPtr(arena, ts), cstTextLen(arena, ts));
          if (bCls >= 0) {
            let hit: CstId = findCompDeclInClassHierarchy(tbl, bCls, namePtr, nameLen, outOwnerCls, outClauseId, outFlags, depth + 1);
            if (hit >= 0) return hit;
          }
        }
      }
    }
    ch = cstNextSibling(arena, ch);
  }
  return CST_NONE;
}

function findCompDeclInClassHierarchy(
  tbl: MoClassTable,
  classId: ClassId,
  namePtr: usize,
  nameLen: i32,
  outOwnerCls: ptr<ClassId>,
  outClauseId: ptr<CstId>,
  outFlags: ptr<CompFlags>,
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
    let hit: CstId = findCompInElList(arena, sec.elLists[i], sec.elProt[i], classId, namePtr, nameLen, outOwnerCls, outClauseId, outFlags);
    if (hit >= 0) return hit;
  }

  for (let i: i32 = 0; i < sec.elCount; i += 1) {
    let hit: CstId = findCompInExtendsElList(tbl, sec.elLists[i], classId, namePtr, nameLen, outOwnerCls, outClauseId, outFlags, depth);
    if (hit >= 0) return hit;
  }
  return CST_NONE;
}

function resolveCompTypeClass(tbl: MoClassTable, ownerClsId: ClassId, clauseCstId: CstId): ClassId {
  if (ownerClsId < 0 || clauseCstId < 0) return CLASS_NONE;
  let arena: CstArena = tbl.arena;
  let tsId: CstId = moCompClauseType(arena, clauseCstId);
  if (tsId < 0) return CLASS_NONE;
  let tPtr: usize = cstTextPtr(arena, tsId);
  let tLen: i32 = cstTextLen(arena, tsId);
  if (isBuiltinTypeSlice(tPtr, tLen)) return CLASS_NONE;
  return moLookupClass(tbl, ownerClsId, tPtr, tLen);
}

// Resolves a dotted chain `a.b.c` in `scopeClsId`.
// outKind[0]: 1 = class (outClsId[0] = classId), 2 = component (outClsId[0] = ownerClassId, outCompCstId[0] = CST_R_COMPONENT_DECLARATION nodeId).
function resolveDottedTarget(
  tbl: MoClassTable,
  scopeClsId: ClassId,
  chainPtr: usize,
  chainLen: i32,
  outKind: ptr<i32>,
  outClsId: ptr<ClassId>,
  outCompCstId: ptr<CstId>,
  outClauseId: ptr<CstId>,
  outFlags: ptr<CompFlags>
): bool {
  if (chainLen <= 0) return false;

  // Find first '.'
  let firstDot: i32 = -1;
  for (let i: i32 = 0; i < chainLen; i += 1) {
    if (load<u8>(chainPtr + (i as usize)) == (46u8)) {
      firstDot = i;
      break;
    }
  }
  let seg0Len: i32 = firstDot if firstDot >= 0 else chainLen;

  let mark: usize = scratchMark();
  defer scratchReset(mark);

  // Try resolving seg0 as a component in enclosing class hierarchy (walking up lexical parents)
  let ownerBox: ptr<ClassId> = scratchAlloc(4) as ptr<ClassId>;
  let clauseBox: ptr<CstId> = scratchAlloc(4) as ptr<CstId>;
  let flagsBox: ptr<CompFlags> = scratchAlloc(4) as ptr<CompFlags>;
  let curScope: ClassId = scopeClsId;
  while (curScope >= 0) {
    let compId: CstId = findCompDeclInClassHierarchy(tbl, curScope, chainPtr, seg0Len, ownerBox, clauseBox, flagsBox, 0);
    if (compId >= 0) {
      let ownerCls: ClassId = ownerBox[0];
      if (firstDot < 0) {
        outKind[0] = 2;
        outClsId[0] = ownerCls;
        outCompCstId[0] = compId;
        if ((outClauseId as usize) != 0) outClauseId[0] = clauseBox[0];
        if ((outFlags as usize) != 0) outFlags[0] = flagsBox[0];
        return true;
      }
      // Walk remaining dotted segments `.seg1.seg2...`
      let pos: i32 = firstDot + 1;
      let curTypeCls: ClassId = resolveCompTypeClass(tbl, ownerCls, clauseBox[0]);
      while (pos < chainLen && curTypeCls >= 0) {
        let sStart: i32 = pos;
        while (pos < chainLen && load<u8>(chainPtr + (pos as usize)) != (46u8)) pos += 1;
        let sLen: i32 = pos - sStart;
        if (sLen <= 0) break;
        let subComp: CstId = findCompDeclInClassHierarchy(tbl, curTypeCls, chainPtr + (sStart as usize), sLen, ownerBox, clauseBox, flagsBox, 0);
        if (subComp < 0) {
          // Check if it's a nested class inside curTypeCls
          let nestedCls: ClassId = moLookupClass(tbl, curTypeCls, chainPtr + (sStart as usize), sLen);
          if (nestedCls >= 0 && pos >= chainLen) {
            outKind[0] = 1;
            outClsId[0] = nestedCls;
            outCompCstId[0] = CST_NONE;
            if ((outClauseId as usize) != 0) outClauseId[0] = CST_NONE;
            if ((outFlags as usize) != 0) outFlags[0] = 0;
            return true;
          }
          curTypeCls = CLASS_NONE;
          break;
        }
        if (pos >= chainLen) {
          outKind[0] = 2;
          outClsId[0] = ownerBox[0];
          outCompCstId[0] = subComp;
          if ((outClauseId as usize) != 0) outClauseId[0] = clauseBox[0];
          if ((outFlags as usize) != 0) outFlags[0] = flagsBox[0];
          return true;
        }
        curTypeCls = resolveCompTypeClass(tbl, ownerBox[0], clauseBox[0]);
        pos += 1;
      }
    }
    let ce: MoClassEntry = moClassEntry(tbl, curScope);
    curScope = ce.parentClassId if (ce as usize) != 0 else CLASS_NONE;
  }

  // Fallback: resolve full chain as a class name (top-level or qualified)
  let clsId: ClassId = moLookupClass(tbl, scopeClsId, chainPtr, chainLen);
  if (clsId >= 0) {
    outKind[0] = 1;
    outClsId[0] = clsId;
    outCompCstId[0] = CST_NONE;
    if ((outClauseId as usize) != 0) outClauseId[0] = CST_NONE;
    if ((outFlags as usize) != 0) outFlags[0] = 0;
    return true;
  }
  return false;
}

export function moLspDiagnostics(srcPtr: usize, srcLen: i32): usize {
  let mark: usize = scratchMark();
  defer scratchReset(mark);
  let rootBox: ptr<CstId> = scratchAlloc(4) as ptr<CstId>;
  let arena: CstArena = moParseProgram(srcPtr, srcLen, rootBox);
  let tbl: MoClassTable = moIndexProgram(arena, rootBox[0]);
  let dbuf: usize = diagBufNew(0, 16);
  for (let cid: ClassId = 0; cid < tbl.classCount; cid += 1) {
    moLintClass(tbl, cid, dbuf);
  }
  return dbuf;
}

export function moLspDefinitionOffset(srcPtr: usize, srcLen: i32, identPtr: usize, identLen: i32): i32 {
  let mark: usize = scratchMark();
  defer scratchReset(mark);
  let rootBox: ptr<CstId> = scratchAlloc(4) as ptr<CstId>;
  let arena: CstArena = moParseProgram(srcPtr, srcLen, rootBox);
  let tbl: MoClassTable = moIndexProgram(arena, rootBox[0]);
  let clsId: ClassId = moLookupClass(tbl, CLASS_NONE, identPtr, identLen);
  if (clsId < 0) return -1;
  let ce: MoClassEntry = moClassEntry(tbl, clsId);
  if ((ce as usize) == 0 || ce.cstNodeId < 0) return -1;
  return cstNode(arena, ce.cstNodeId).start;
}

export function moLspDefinitionAt(srcPtr: usize, srcLen: i32, offset: i32): i32 {
  let mark: usize = scratchMark();
  defer scratchReset(mark);
  let idStartBox: ptr<i32> = scratchAlloc(4) as ptr<i32>;
  let idEndBox: ptr<i32> = scratchAlloc(4) as ptr<i32>;
  if (!extractIdentSpanAt(srcPtr, srcLen, offset, idStartBox, idEndBox)) return -1;

  let rootBox: ptr<CstId> = scratchAlloc(4) as ptr<CstId>;
  let arena: CstArena = moParseProgram(srcPtr, srcLen, rootBox);
  let tbl: MoClassTable = moIndexProgram(arena, rootBox[0]);
  let scopeClsId: ClassId = findEnclosingClassAtOffset(tbl, offset);

  let chainStart: i32 = extractDottedChainStart(srcPtr, idStartBox[0]);
  let chainLen: i32 = idEndBox[0] - chainStart;
  let kindBox: ptr<i32> = scratchAlloc(4) as ptr<i32>;
  let clsBox: ptr<ClassId> = scratchAlloc(4) as ptr<ClassId>;
  let compBox: ptr<CstId> = scratchAlloc(4) as ptr<CstId>;
  let clauseBox: ptr<CstId> = scratchAlloc(4) as ptr<CstId>;

  if (!resolveDottedTarget(tbl, scopeClsId, srcPtr + (chainStart as usize), chainLen, kindBox, clsBox, compBox, clauseBox, 0 as ptr<CompFlags>)) {
    return -1;
  }
  if (kindBox[0] == 1) {
    let ce: MoClassEntry = moClassEntry(tbl, clsBox[0]);
    if ((ce as usize) == 0 || ce.cstNodeId < 0) return -1;
    return cstNode(arena, ce.cstNodeId).start;
  }
  if (kindBox[0] == 2 && compBox[0] >= 0) {
    let nameNId: CstId = moDeclNameNode(arena, compBox[0]);
    if (nameNId >= 0) {
      return cstNode(arena, nameNId).start;
    }
    return cstNode(arena, compBox[0]).start;
  }
  return -1;
}

export function moLspHover(srcPtr: usize, srcLen: i32, identPtr: usize, identLen: i32): usize {
  let mark: usize = scratchMark();
  defer scratchReset(mark);
  let rootBox: ptr<CstId> = scratchAlloc(4) as ptr<CstId>;
  let arena: CstArena = moParseProgram(srcPtr, srcLen, rootBox);
  let tbl: MoClassTable = moIndexProgram(arena, rootBox[0]);
  let clsId: ClassId = moLookupClass(tbl, CLASS_NONE, identPtr, identLen);
  let buf: StdBuf = stdBufNew(64) as StdBuf;
  if (clsId < 0) return buf as usize;
  let ce: MoClassEntry = moClassEntry(tbl, clsId);
  if ((ce as usize) == 0) return buf as usize;
  emitClassKindPrefix(buf, ce.kindFlags);
  bufSlice(buf, identPtr, identLen);
  return buf as usize;
}

function emitCompHoverSignature(
  buf: StdBuf,
  tbl: MoClassTable,
  ownerClsId: ClassId,
  compCstId: CstId,
  clauseCstId: CstId,
  flags: CompFlags
): void {
  let arena: CstArena = tbl.arena;
  let tsId: CstId = moCompClauseType(arena, clauseCstId);
  let nameNId: CstId = moDeclNameNode(arena, compCstId);
  if (tsId < 0 || nameNId < 0) return;

  if ((flags & MO_PFX_PROTECTED) != 0) bufStr(buf, "protected " as ptr<u8>);
  if ((flags & MO_PFX_FLOW) != 0) bufStr(buf, "flow " as ptr<u8>);
  if ((flags & MO_PFX_STREAM) != 0) bufStr(buf, "stream " as ptr<u8>);
  if ((flags & MO_PFX_DISCRETE) != 0) bufStr(buf, "discrete " as ptr<u8>);
  if ((flags & MO_PFX_PARAM) != 0) bufStr(buf, "parameter " as ptr<u8>);
  if ((flags & MO_PFX_CONST) != 0) bufStr(buf, "constant " as ptr<u8>);
  if ((flags & MO_PFX_INPUT) != 0) bufStr(buf, "input " as ptr<u8>);
  if ((flags & MO_PFX_OUTPUT) != 0) bufStr(buf, "output " as ptr<u8>);

  let typeClsId: ClassId = resolveCompTypeClass(tbl, ownerClsId, clauseCstId);
  if (typeClsId >= 0 && moIsConnectorClass(tbl, typeClsId)) {
    bufStr(buf, "connector " as ptr<u8>);
  }

  bufSlice(buf, cstTextPtr(arena, tsId), cstTextLen(arena, tsId));
  bufByte(buf, 32);
  bufSlice(buf, cstTextPtr(arena, nameNId), cstTextLen(arena, nameNId));
}

export function moLspHoverAt(srcPtr: usize, srcLen: i32, offset: i32): usize {
  let buf: StdBuf = stdBufNew(96) as StdBuf;
  let mark: usize = scratchMark();
  defer scratchReset(mark);
  let idStartBox: ptr<i32> = scratchAlloc(4) as ptr<i32>;
  let idEndBox: ptr<i32> = scratchAlloc(4) as ptr<i32>;
  if (!extractIdentSpanAt(srcPtr, srcLen, offset, idStartBox, idEndBox)) return buf as usize;

  let idPtr: usize = srcPtr + (idStartBox[0] as usize);
  let idLen: i32 = idEndBox[0] - idStartBox[0];
  let rootBox: ptr<CstId> = scratchAlloc(4) as ptr<CstId>;
  let arena: CstArena = moParseProgram(srcPtr, srcLen, rootBox);
  let tbl: MoClassTable = moIndexProgram(arena, rootBox[0]);
  let scopeClsId: ClassId = findEnclosingClassAtOffset(tbl, offset);

  let chainStart: i32 = extractDottedChainStart(srcPtr, idStartBox[0]);
  let chainLen: i32 = idEndBox[0] - chainStart;
  let kindBox: ptr<i32> = scratchAlloc(4) as ptr<i32>;
  let clsBox: ptr<ClassId> = scratchAlloc(4) as ptr<ClassId>;
  let compBox: ptr<CstId> = scratchAlloc(4) as ptr<CstId>;
  let clauseBox: ptr<CstId> = scratchAlloc(4) as ptr<CstId>;
  let flagsBox: ptr<CompFlags> = scratchAlloc(4) as ptr<CompFlags>;

  if (resolveDottedTarget(tbl, scopeClsId, srcPtr + (chainStart as usize), chainLen, kindBox, clsBox, compBox, clauseBox, flagsBox)) {
    if (kindBox[0] == 1) {
      let ce: MoClassEntry = moClassEntry(tbl, clsBox[0]);
      if ((ce as usize) != 0) {
        emitClassKindPrefix(buf, ce.kindFlags);
        let nameNId: CstId = moClassNameNode(arena, ce.cstNodeId);
        if (nameNId >= 0) {
          bufSlice(buf, cstTextPtr(arena, nameNId), cstTextLen(arena, nameNId));
        } else {
          bufSlice(buf, idPtr, idLen);
        }
        return buf as usize;
      }
    }
    if (kindBox[0] == 2 && compBox[0] >= 0 && clauseBox[0] >= 0) {
      emitCompHoverSignature(buf, tbl, clsBox[0], compBox[0], clauseBox[0], flagsBox[0]);
      return buf as usize;
    }
  }

  if (isBuiltinTypeSlice(idPtr, idLen)) {
    bufStr(buf, "type " as ptr<u8>);
    bufSlice(buf, idPtr, idLen);
  }
  return buf as usize;
}

function appendCompletionItem(
  buf: StdBuf,
  seenMap: usize,
  internerPtr: usize,
  countBox: ptr<i32>,
  labelPtr: usize,
  labelLen: i32,
  kind: i32,
  detailPtr: usize,
  detailLen: i32
): void {
  if (labelLen <= 0) return;
  let lid: NameId = stringInternerIntern(internerPtr, labelPtr, labelLen);
  if (hashMapU64Get(seenMap, lid as u64, 0i64) != 0) return;
  hashMapU64Set(seenMap, lid as u64, 1i64);

  if (countBox[0] > 0) bufByte(buf, 44);
  countBox[0] = countBox[0] + 1;
  bufByte(buf, 123);
  emitJsonKey(buf, "label" as ptr<u8>);
  emitJsonStr(buf, labelPtr, labelLen);
  bufByte(buf, 44);
  emitJsonKey(buf, "kind" as ptr<u8>);
  bufI32(buf, kind);
  if (detailLen > 0) {
    bufByte(buf, 44);
    emitJsonKey(buf, "detail" as ptr<u8>);
    emitJsonStr(buf, detailPtr, detailLen);
  }
  bufByte(buf, 125); // '}'
}

function collectElListMembersForCompletion(
  buf: StdBuf,
  tbl: MoClassTable,
  elListId: CstId,
  isProtected: CompFlags,
  includeProtected: bool,
  seenMap: usize,
  countBox: ptr<i32>
): void {
  if (elListId < 0) return;
  let arena: CstArena = tbl.arena;
  let ch: CstId = cstFirstChild(arena, elListId);
  while (ch >= 0) {
    if (moIsRule(arena, ch, CST_R_ELEMENT)) {
      let cc: CstId = moFindChildRule(arena, ch, CST_R_COMPONENT_CLAUSE);
      if (cc >= 0) {
        if (includeProtected || isProtected == 0) {
          let flags: CompFlags = moCompClauseFlags(arena, cc, ch, isProtected);
          let tsId: CstId = moCompClauseType(arena, cc);
          let tPtr: usize = 0;
          let tLen: i32 = 0;
          if (tsId >= 0) {
            tPtr = cstTextPtr(arena, tsId);
            tLen = cstTextLen(arena, tsId);
          }
          let cList: CstId = moFindChildRule(arena, cc, CST_R_COMPONENT_LIST);
          if (cList >= 0) {
            let cd: CstId = cstFirstChild(arena, cList);
            while (cd >= 0) {
              if (moIsRule(arena, cd, CST_R_COMPONENT_DECLARATION)) {
                let nameNId: CstId = moDeclNameNode(arena, cd);
                if (nameNId >= 0) {
                  let cKind: i32 = LSP_COMP_CONSTANT if (flags & (MO_PFX_PARAM | MO_PFX_CONST)) != 0 else LSP_COMP_FIELD;
                  appendCompletionItem(
                    buf,
                    seenMap,
                    tbl.internerPtr,
                    countBox,
                    cstTextPtr(arena, nameNId),
                    cstTextLen(arena, nameNId),
                    cKind,
                    tPtr,
                    tLen
                  );
                }
              }
              cd = cstNextSibling(arena, cd);
            }
          }
        }
      } else {
        let subCls: CstId = moFindChildRule(arena, ch, CST_R_CLASS_DEFINITION);
        if (subCls >= 0 && (includeProtected || isProtected == 0)) {
          let idNId: CstId = moClassNameNode(arena, subCls);
          if (idNId >= 0) {
            let kFlags: ClassFlags = moClassKindFlags(arena, subCls, ch);
            appendCompletionItem(
              buf,
              seenMap,
              tbl.internerPtr,
              countBox,
              cstTextPtr(arena, idNId),
              cstTextLen(arena, idNId),
              classKindToCompKind(kFlags),
              0,
              0
            );
          }
        }
      }
    }
    ch = cstNextSibling(arena, ch);
  }
}

function collectElListExtendsForCompletion(
  buf: StdBuf,
  tbl: MoClassTable,
  classId: ClassId,
  elListId: CstId,
  seenMap: usize,
  countBox: ptr<i32>,
  depth: i32
): void {
  if (elListId < 0) return;
  let arena: CstArena = tbl.arena;
  let ch: CstId = cstFirstChild(arena, elListId);
  while (ch >= 0) {
    if (moIsRule(arena, ch, CST_R_ELEMENT)) {
      let ext: CstId = moFindChildRule(arena, ch, CST_R_EXTENDS_CLAUSE);
      if (ext >= 0) {
        let ts: CstId = cstField_type(arena as usize, ext);
        if (ts < 0) ts = moFindChildRule(arena, ext, CST_R_TYPE_SPECIFIER);
        if (ts >= 0) {
          let bCls: ClassId = moLookupClass(tbl, classId, cstTextPtr(arena, ts), cstTextLen(arena, ts));
          if (bCls >= 0) {
            collectClassMembersForCompletion(buf, tbl, bCls, false, seenMap, countBox, depth + 1);
          }
        }
      }
    }
    ch = cstNextSibling(arena, ch);
  }
}

function collectClassMembersForCompletion(
  buf: StdBuf,
  tbl: MoClassTable,
  classId: ClassId,
  includeProtected: bool,
  seenMap: usize,
  countBox: ptr<i32>,
  depth: i32
): void {
  if (depth > 8 || classId < 0) return;
  let arena: CstArena = tbl.arena;
  let ce: MoClassEntry = moClassEntry(tbl, classId);
  if ((ce as usize) == 0) return;
  let spec: CstId = moClassSpec(arena, ce.cstNodeId);
  if (spec < 0) return;

  if (moIsRule(arena, spec, CST_R_SHORT_CLASS_SPECIFIER)) {
    if (moHasChildTok(arena, spec, TOK_KW_ENUMERATION)) {
      let elId: CstId = moFindChildRule(arena, spec, CST_R_ENUM_LIST);
      if (elId >= 0) {
        let litId: CstId = cstFirstChild(arena, elId);
        while (litId >= 0) {
          if (moIsRule(arena, litId, CST_R_ENUMERATION_LITERAL)) {
            let lNameId: CstId = cstField_name(arena as usize, litId);
            if (lNameId < 0) lNameId = moFindChildTok(arena, litId, LEX_IDENT);
            if (lNameId >= 0) {
              appendCompletionItem(
                buf,
                seenMap,
                tbl.internerPtr,
                countBox,
                cstTextPtr(arena, lNameId),
                cstTextLen(arena, lNameId),
                LSP_COMP_ENUM_MEMBER,
                0,
                0
              );
            }
          }
          litId = cstNextSibling(arena, litId);
        }
      }
    } else {
      let tsId: CstId = moFindChildRule(arena, spec, CST_R_TYPE_SPECIFIER);
      if (tsId >= 0) {
        let tgtCls: ClassId = moLookupClass(tbl, classId, cstTextPtr(arena, tsId), cstTextLen(arena, tsId));
        if (tgtCls >= 0) {
          collectClassMembersForCompletion(buf, tbl, tgtCls, false, seenMap, countBox, depth + 1);
        }
      }
    }
    return;
  }

  let mark: usize = scratchMark();
  defer scratchReset(mark);
  let sec: ClassSections = moCollectClassSections(arena, ce.cstNodeId, 64);

  for (let i: i32 = 0; i < sec.elCount; i += 1) {
    collectElListMembersForCompletion(buf, tbl, sec.elLists[i], sec.elProt[i], includeProtected, seenMap, countBox);
  }

  for (let i: i32 = 0; i < sec.elCount; i += 1) {
    if (includeProtected || sec.elProt[i] == 0) {
      collectElListExtendsForCompletion(buf, tbl, classId, sec.elLists[i], seenMap, countBox, depth);
    }
  }
}

function addBuiltinKeywordCompletion(buf: StdBuf, seenMap: usize, internerPtr: usize, countBox: ptr<i32>, s: ptr<u8>, len: i32, kind: i32): void {
  appendCompletionItem(buf, seenMap, internerPtr, countBox, s as usize, len, kind, 0, 0);
}

export function moLspCompletions(srcPtr: usize, srcLen: i32, offset: i32): usize {
  let buf: StdBuf = stdBufNew(256) as StdBuf;
  bufByte(buf, 91); // '['

  let clampedOff: i32 = offset;
  if (clampedOff < 0) clampedOff = 0;
  if (clampedOff > srcLen) clampedOff = srcLen;

  let mark: usize = scratchMark();
  defer scratchReset(mark);

  let rootBox: ptr<CstId> = scratchAlloc(4) as ptr<CstId>;
  let arena: CstArena = moParseProgram(srcPtr, srcLen, rootBox);
  let tbl: MoClassTable = moIndexProgram(arena, rootBox[0]);
  let scopeClsId: ClassId = findEnclosingClassAtOffset(tbl, clampedOff);

  let seenMap: usize = hashMapU64New(0, 64);
  let countBox: ptr<i32> = scratchAlloc(4) as ptr<i32>;
  countBox[0] = 0;

  // Check for dot-access completion: `expr.` or `expr.partial`
  let cur: i32 = clampedOff;
  while (cur > 0 && isIdentContByte(load<u8>(srcPtr + ((cur - 1) as usize)) as i32)) {
    cur -= 1;
  }
  if (cur > 0 && load<u8>(srcPtr + ((cur - 1) as usize)) == (46u8)) {
    let dotPos: i32 = cur - 1;
    let lhsEnd: i32 = dotPos;
    let lhsStart: i32 = lhsEnd;
    if (lhsStart > 0 && isIdentContByte(load<u8>(srcPtr + ((lhsStart - 1) as usize)) as i32)) {
      while (lhsStart > 0 && isIdentContByte(load<u8>(srcPtr + ((lhsStart - 1) as usize)) as i32)) {
        lhsStart -= 1;
      }
      lhsStart = extractDottedChainStart(srcPtr, lhsStart);
      let kindBox: ptr<i32> = scratchAlloc(4) as ptr<i32>;
      let clsBox: ptr<ClassId> = scratchAlloc(4) as ptr<ClassId>;
      let compBox: ptr<CstId> = scratchAlloc(4) as ptr<CstId>;
      let clauseBox: ptr<CstId> = scratchAlloc(4) as ptr<CstId>;
      if (resolveDottedTarget(tbl, scopeClsId, srcPtr + (lhsStart as usize), lhsEnd - lhsStart, kindBox, clsBox, compBox, clauseBox, 0 as ptr<CompFlags>)) {
        let targetClsId: ClassId = CLASS_NONE;
        if (kindBox[0] == 1) {
          targetClsId = clsBox[0];
        } else if (kindBox[0] == 2 && clauseBox[0] >= 0) {
          targetClsId = resolveCompTypeClass(tbl, clsBox[0], clauseBox[0]);
        }
        if (targetClsId >= 0) {
          collectClassMembersForCompletion(buf, tbl, targetClsId, false, seenMap, countBox, 0);
        }
      }
    }
    bufByte(buf, 93); // ']'
    return buf as usize;
  }

  // Scope completion: enclosing class members + visible classes + builtin types/keywords
  if (scopeClsId >= 0) {
    collectClassMembersForCompletion(buf, tbl, scopeClsId, true, seenMap, countBox, 0);
  }
  for (let cid: ClassId = 0; cid < tbl.classCount; cid += 1) {
    let ce: MoClassEntry = moClassEntry(tbl, cid);
    if ((ce as usize) == 0) continue;
    let idNId: CstId = moClassNameNode(arena, ce.cstNodeId);
    if (idNId >= 0) {
      appendCompletionItem(
        buf,
        seenMap,
        tbl.internerPtr,
        countBox,
        cstTextPtr(arena, idNId),
        cstTextLen(arena, idNId),
        classKindToCompKind(ce.kindFlags),
        0,
        0
      );
    }
  }

  addBuiltinKeywordCompletion(buf, seenMap, tbl.internerPtr, countBox, "Real" as ptr<u8>, 4, LSP_COMP_CLASS);
  addBuiltinKeywordCompletion(buf, seenMap, tbl.internerPtr, countBox, "Integer" as ptr<u8>, 7, LSP_COMP_CLASS);
  addBuiltinKeywordCompletion(buf, seenMap, tbl.internerPtr, countBox, "Boolean" as ptr<u8>, 7, LSP_COMP_CLASS);
  addBuiltinKeywordCompletion(buf, seenMap, tbl.internerPtr, countBox, "String" as ptr<u8>, 6, LSP_COMP_CLASS);
  addBuiltinKeywordCompletion(buf, seenMap, tbl.internerPtr, countBox, "model" as ptr<u8>, 5, LSP_COMP_KEYWORD);
  addBuiltinKeywordCompletion(buf, seenMap, tbl.internerPtr, countBox, "connector" as ptr<u8>, 9, LSP_COMP_KEYWORD);
  addBuiltinKeywordCompletion(buf, seenMap, tbl.internerPtr, countBox, "record" as ptr<u8>, 6, LSP_COMP_KEYWORD);
  addBuiltinKeywordCompletion(buf, seenMap, tbl.internerPtr, countBox, "block" as ptr<u8>, 5, LSP_COMP_KEYWORD);
  addBuiltinKeywordCompletion(buf, seenMap, tbl.internerPtr, countBox, "package" as ptr<u8>, 7, LSP_COMP_KEYWORD);
  addBuiltinKeywordCompletion(buf, seenMap, tbl.internerPtr, countBox, "function" as ptr<u8>, 8, LSP_COMP_KEYWORD);
  addBuiltinKeywordCompletion(buf, seenMap, tbl.internerPtr, countBox, "parameter" as ptr<u8>, 9, LSP_COMP_KEYWORD);
  addBuiltinKeywordCompletion(buf, seenMap, tbl.internerPtr, countBox, "constant" as ptr<u8>, 8, LSP_COMP_KEYWORD);
  addBuiltinKeywordCompletion(buf, seenMap, tbl.internerPtr, countBox, "equation" as ptr<u8>, 8, LSP_COMP_KEYWORD);
  addBuiltinKeywordCompletion(buf, seenMap, tbl.internerPtr, countBox, "algorithm" as ptr<u8>, 9, LSP_COMP_KEYWORD);
  addBuiltinKeywordCompletion(buf, seenMap, tbl.internerPtr, countBox, "connect" as ptr<u8>, 7, LSP_COMP_KEYWORD);
  addBuiltinKeywordCompletion(buf, seenMap, tbl.internerPtr, countBox, "der" as ptr<u8>, 3, LSP_COMP_FUNCTION);
  addBuiltinKeywordCompletion(buf, seenMap, tbl.internerPtr, countBox, "time" as ptr<u8>, 4, LSP_COMP_VARIABLE);

  bufByte(buf, 93); // ']'
  return buf as usize;
}

function tagTypeSpecifierIdents(arena: CstArena, tsId: CstId, tagByStart: usize): void {
  if (tsId < 0) return;
  let tN: CstNode = cstNode(arena, tsId);
  let pos: i32 = tN.start;
  while (pos < tN.end) {
    if (isIdentStartByte(load<u8>(arena.srcPtr + (pos as usize)) as i32)) {
      hashMapU64Set(tagByStart, pos as u64, SEM_TOK_TYPE as i64);
      while (pos < tN.end && isIdentContByte(load<u8>(arena.srcPtr + (pos as usize)) as i32)) pos += 1;
    } else {
      pos += 1;
    }
  }
}

function tagCallLeafFunc(arena: CstArena, compRefId: CstId, tagByStart: usize): void {
  if (compRefId < 0) return;
  let lastIdentStart: i32 = -1;
  let ch: CstId = cstFirstChild(arena, compRefId);
  while (ch >= 0) {
    if (moIsRule(arena, ch, CST_R_COMP_REF_SEG)) {
      let idNode: CstId = moFindChildRule(arena, ch, CST_R_CLASS_IDENT);
      if (idNode >= 0) {
        lastIdentStart = cstNode(arena, idNode).start;
      }
    }
    ch = cstNextSibling(arena, ch);
  }
  if (lastIdentStart < 0) {
    let fnN: CstNode = cstNode(arena, compRefId);
    lastIdentStart = fnN.start;
    for (let p: i32 = fnN.end - 1; p >= fnN.start; p -= 1) {
      if (load<u8>(arena.srcPtr + (p as usize)) == (46u8)) {
        lastIdentStart = p + 1;
        break;
      }
    }
  }
  if (lastIdentStart >= 0 && hashMapU64Get(tagByStart, lastIdentStart as u64, 0i64) == 0) {
    hashMapU64Set(tagByStart, lastIdentStart as u64, SEM_TOK_FUNC as i64);
  }
}

function collectSemTagsFromCst(
  arena: CstArena,
  nodeId: CstId,
  tagByStart: usize,
  declStartSet: usize,
  paramNames: usize,
  classNames: usize,
  internerPtr: usize
): void {
  if (nodeId < 0) return;
  let n: CstNode = cstNode(arena, nodeId);
  if (n.firstChild < 0) return;

  let k: RuleKind = n.kind;
  if (k == CST_R_CLASS_DEFINITION) {
    let kFlags: ClassFlags = moClassKindFlags(arena, nodeId, CST_NONE);
    let ck: ClassFlags = kFlags & 255;
    let tag: i32 = SEM_TOK_FUNC if ck == MO_CLS_FUNCTION else SEM_TOK_PKG if ck == MO_CLS_PACKAGE else SEM_TOK_CLASS;
    let idNId: CstId = moClassNameNode(arena, nodeId);
    if (idNId >= 0) {
      let idN: CstNode = cstNode(arena, idNId);
      hashMapU64Set(tagByStart, idN.start as u64, tag as i64);
      hashMapU64Set(declStartSet, idN.start as u64, 1i64);
      let cid: NameId = stringInternerIntern(internerPtr, arena.srcPtr + (idN.start as usize), idN.end - idN.start);
      hashMapU64Set(classNames, cid as u64, tag as i64);
    }
    let endNId: CstId = moClassEndIdentNode(arena, nodeId);
    if (endNId >= 0) {
      hashMapU64Set(tagByStart, cstNode(arena, endNId).start as u64, SEM_TOK_CLASS as i64);
    }
  } else if (k == CST_R_COMPONENT_CLAUSE) {
    let tsId: CstId = moCompClauseType(arena, nodeId);
    tagTypeSpecifierIdents(arena, tsId, tagByStart);
    let tpId: CstId = moFindChildRule(arena, nodeId, CST_R_TYPE_PREFIX);
    let isParam: bool = tpId >= 0 && (moHasTokRec(arena, tpId, TOK_KW_PARAMETER) || moHasTokRec(arena, tpId, TOK_KW_CONSTANT));
    let tag: i32 = SEM_TOK_PARAM if isParam else SEM_TOK_VAR;
    let cList: CstId = moFindChildRule(arena, nodeId, CST_R_COMPONENT_LIST);
    if (cList >= 0) {
      let cd: CstId = cstFirstChild(arena, cList);
      while (cd >= 0) {
        if (moIsRule(arena, cd, CST_R_COMPONENT_DECLARATION)) {
          let nameNId: CstId = moDeclNameNode(arena, cd);
          if (nameNId >= 0) {
            let nameN: CstNode = cstNode(arena, nameNId);
            hashMapU64Set(tagByStart, nameN.start as u64, tag as i64);
            hashMapU64Set(declStartSet, nameN.start as u64, 1i64);
            if (isParam) {
              let pid: NameId = stringInternerIntern(internerPtr, arena.srcPtr + (nameN.start as usize), nameN.end - nameN.start);
              hashMapU64Set(paramNames, pid as u64, 1i64);
            }
          }
        }
        cd = cstNextSibling(arena, cd);
      }
    }
  } else if (k == CST_R_COMPONENT_CLAUSE1) {
    let tsId: CstId = cstField_type(arena as usize, nodeId);
    if (tsId < 0) tsId = moFindChildRule(arena, nodeId, CST_R_TYPE_SPECIFIER);
    tagTypeSpecifierIdents(arena, tsId, tagByStart);
    let tpId: CstId = moFindChildRule(arena, nodeId, CST_R_TYPE_PREFIX);
    let isParam: bool = tpId >= 0 && (moHasTokRec(arena, tpId, TOK_KW_PARAMETER) || moHasTokRec(arena, tpId, TOK_KW_CONSTANT));
    let tag: i32 = SEM_TOK_PARAM if isParam else SEM_TOK_VAR;
    let declId: CstId = moFindChildRule(arena, nodeId, CST_R_DECLARATION);
    if (declId >= 0) {
      let nameNId: CstId = cstField_name(arena as usize, declId);
      if (nameNId < 0) nameNId = moFindChildTok(arena, declId, LEX_IDENT);
      if (nameNId >= 0) {
        let nameN: CstNode = cstNode(arena, nameNId);
        hashMapU64Set(tagByStart, nameN.start as u64, tag as i64);
        hashMapU64Set(declStartSet, nameN.start as u64, 1i64);
        if (isParam) {
          let pid: NameId = stringInternerIntern(internerPtr, arena.srcPtr + (nameN.start as usize), nameN.end - nameN.start);
          hashMapU64Set(paramNames, pid as u64, 1i64);
        }
      }
    }
  } else if (k == CST_R_FUNCTION_CALL || k == CST_R_PRIMARY || k == CST_R_STATEMENT) {
    let mark: usize = scratchMark();
    let ci: CallInfo = moCallExtract(arena, nodeId);
    if (ci.isCall && moIsRule(arena, ci.callee, CST_R_COMPONENT_REFERENCE)) {
      tagCallLeafFunc(arena, ci.callee, tagByStart);
    }
    scratchReset(mark);
  }

  let ch: CstId = n.firstChild;
  while (ch >= 0) {
    collectSemTagsFromCst(arena, ch, tagByStart, declStartSet, paramNames, classNames, internerPtr);
    ch = cstNextSibling(arena, ch);
  }
}

function moGlrTokenize(srcPtr: usize, srcLen: i32): DslLexer {
  let lexPtr: usize = dslNewLexer(srcPtr, srcLen);
  dslAddKeyword(lexPtr, "final" as usize, 5, TOK_KW_FINAL);
  dslAddKeyword(lexPtr, "within" as usize, 6, TOK_KW_WITHIN);
  dslAddKeyword(lexPtr, "encapsulated" as usize, 12, TOK_KW_ENCAPSULATED);
  dslAddKeyword(lexPtr, "class" as usize, 5, TOK_KW_CLASS);
  dslAddKeyword(lexPtr, "model" as usize, 5, TOK_KW_MODEL);
  dslAddKeyword(lexPtr, "block" as usize, 5, TOK_KW_BLOCK);
  dslAddKeyword(lexPtr, "type" as usize, 4, TOK_KW_TYPE);
  dslAddKeyword(lexPtr, "package" as usize, 7, TOK_KW_PACKAGE);
  dslAddKeyword(lexPtr, "record" as usize, 6, TOK_KW_RECORD);
  dslAddKeyword(lexPtr, "connector" as usize, 9, TOK_KW_CONNECTOR);
  dslAddKeyword(lexPtr, "function" as usize, 8, TOK_KW_FUNCTION);
  dslAddKeyword(lexPtr, "expandable" as usize, 10, TOK_KW_EXPANDABLE);
  dslAddKeyword(lexPtr, "pure" as usize, 4, TOK_KW_PURE);
  dslAddKeyword(lexPtr, "impure" as usize, 6, TOK_KW_IMPURE);
  dslAddKeyword(lexPtr, "operator" as usize, 8, TOK_KW_OPERATOR);
  dslAddKeyword(lexPtr, "partial" as usize, 7, TOK_KW_PARTIAL);
  dslAddKeyword(lexPtr, "extends" as usize, 7, TOK_KW_EXTENDS);
  dslAddKeyword(lexPtr, "end" as usize, 3, TOK_KW_END);
  dslAddKeyword(lexPtr, "enumeration" as usize, 11, TOK_KW_ENUMERATION);
  dslAddKeyword(lexPtr, "der" as usize, 3, TOK_KW_DER);
  dslAddKeyword(lexPtr, "public" as usize, 6, TOK_KW_PUBLIC);
  dslAddKeyword(lexPtr, "protected" as usize, 9, TOK_KW_PROTECTED);
  dslAddKeyword(lexPtr, "external" as usize, 8, TOK_KW_EXTERNAL);
  dslAddKeyword(lexPtr, "redeclare" as usize, 9, TOK_KW_REDECLARE);
  dslAddKeyword(lexPtr, "inner" as usize, 5, TOK_KW_INNER);
  dslAddKeyword(lexPtr, "outer" as usize, 5, TOK_KW_OUTER);
  dslAddKeyword(lexPtr, "replaceable" as usize, 11, TOK_KW_REPLACEABLE);
  dslAddKeyword(lexPtr, "import" as usize, 6, TOK_KW_IMPORT);
  dslAddKeyword(lexPtr, "constrainedby" as usize, 13, TOK_KW_CONSTRAINEDBY);
  dslAddKeyword(lexPtr, "break" as usize, 5, TOK_KW_BREAK);
  dslAddKeyword(lexPtr, "flow" as usize, 4, TOK_KW_FLOW);
  dslAddKeyword(lexPtr, "stream" as usize, 6, TOK_KW_STREAM);
  dslAddKeyword(lexPtr, "discrete" as usize, 8, TOK_KW_DISCRETE);
  dslAddKeyword(lexPtr, "parameter" as usize, 9, TOK_KW_PARAMETER);
  dslAddKeyword(lexPtr, "constant" as usize, 8, TOK_KW_CONSTANT);
  dslAddKeyword(lexPtr, "input" as usize, 5, TOK_KW_INPUT);
  dslAddKeyword(lexPtr, "output" as usize, 6, TOK_KW_OUTPUT);
  dslAddKeyword(lexPtr, "if" as usize, 2, TOK_KW_IF);
  dslAddKeyword(lexPtr, "each" as usize, 4, TOK_KW_EACH);
  dslAddKeyword(lexPtr, "initial" as usize, 7, TOK_KW_INITIAL);
  dslAddKeyword(lexPtr, "equation" as usize, 8, TOK_KW_EQUATION);
  dslAddKeyword(lexPtr, "algorithm" as usize, 9, TOK_KW_ALGORITHM);
  dslAddKeyword(lexPtr, "return" as usize, 6, TOK_KW_RETURN);
  dslAddKeyword(lexPtr, "elseif" as usize, 6, TOK_KW_ELSEIF);
  dslAddKeyword(lexPtr, "then" as usize, 4, TOK_KW_THEN);
  dslAddKeyword(lexPtr, "else" as usize, 4, TOK_KW_ELSE);
  dslAddKeyword(lexPtr, "for" as usize, 3, TOK_KW_FOR);
  dslAddKeyword(lexPtr, "loop" as usize, 4, TOK_KW_LOOP);
  dslAddKeyword(lexPtr, "in" as usize, 2, TOK_KW_IN);
  dslAddKeyword(lexPtr, "while" as usize, 5, TOK_KW_WHILE);
  dslAddKeyword(lexPtr, "elsewhen" as usize, 8, TOK_KW_ELSEWHEN);
  dslAddKeyword(lexPtr, "when" as usize, 4, TOK_KW_WHEN);
  dslAddKeyword(lexPtr, "connect" as usize, 7, TOK_KW_CONNECT);
  dslAddKeyword(lexPtr, "or" as usize, 2, TOK_KW_OR);
  dslAddKeyword(lexPtr, "and" as usize, 3, TOK_KW_AND);
  dslAddKeyword(lexPtr, "not" as usize, 3, TOK_KW_NOT);
  dslAddKeyword(lexPtr, "false" as usize, 5, TOK_KW_FALSE);
  dslAddKeyword(lexPtr, "true" as usize, 4, TOK_KW_TRUE);
  dslAddKeyword(lexPtr, "time" as usize, 4, TOK_KW_TIME);
  dslAddKeyword(lexPtr, "annotation" as usize, 10, TOK_KW_ANNOTATION);
  dslAddOp(lexPtr, ".+" as usize, 2, GLR_OP_DOT_PLUS);
  dslAddOp(lexPtr, ".-" as usize, 2, GLR_OP_DOT_MINUS);
  dslAddOp(lexPtr, ".*" as usize, 2, GLR_OP_DOT_STAR);
  dslAddOp(lexPtr, "./" as usize, 2, GLR_OP_DOT_SLASH);
  dslAddOp(lexPtr, ".^" as usize, 2, GLR_OP_DOT_POW);
  dslAddOp(lexPtr, "==" as usize, 2, GLR_OP_EQEQ);
  dslAddOp(lexPtr, "<>" as usize, 2, GLR_OP_NEQ);
  dslAddOp(lexPtr, "<=" as usize, 2, GLR_OP_LE);
  dslAddOp(lexPtr, ">=" as usize, 2, GLR_OP_GE);
  dslAddOp(lexPtr, ":=" as usize, 2, GLR_OP_ASSIGN);
  dslTokenize(lexPtr);
  return lexPtr as DslLexer;
}

export function moLspSemanticTokens(srcPtr: usize, srcLen: i32): usize {
  let mark: usize = scratchMark();
  defer scratchReset(mark);
  let rootBox: ptr<CstId> = scratchAlloc(4) as ptr<CstId>;
  let arena: CstArena = moParseProgram(srcPtr, srcLen, rootBox);
  let lex: DslLexer = moGlrTokenize(srcPtr, srcLen);

  let tagByStart: usize = hashMapU64New(0, 128);
  let declStartSet: usize = hashMapU64New(0, 64);
  let paramNames: usize = hashMapU64New(0, 64);
  let classNames: usize = hashMapU64New(0, 64);

  let tbl: MoClassTable = moIndexProgram(arena, rootBox[0]);
  collectSemTagsFromCst(arena, rootBox[0], tagByStart, declStartSet, paramNames, classNames, tbl.internerPtr);

  let buf: StdBuf = stdBufNew(512) as StdBuf;
  bufByte(buf, 91); // '['
  let emitted: i32 = 0;

  for (let i: i32 = 0; i < lex.tokCount; i += 1) {
    let tok: DslTok = dslTokAt(lex as usize, i) as DslTok;
    if (tok.kind == LEX_EOF) break;
    let tokLen: i32 = tok.end - tok.start;
    if (tokLen <= 0) continue;

    let typeStr: ptr<u8> = 0 as ptr<u8>;
    let modMask: i32 = 0;

    if (tok.kind >= LEX_KW_BASE && tok.kind < LEX_OP_BASE) {
      typeStr = "keyword" as ptr<u8>;
    } else if (tok.kind == LEX_INT || tok.kind == LEX_FLOAT) {
      typeStr = "number" as ptr<u8>;
    } else if (tok.kind == LEX_STR) {
      typeStr = "string" as ptr<u8>;
    } else if (tok.kind == LEX_IDENT) {
      let tag: i32 = hashMapU64Get(tagByStart, tok.start as u64, 0i64) as i32;
      if (hashMapU64Get(declStartSet, tok.start as u64, 0i64) != 0) modMask = 1;
      if (tag == 0) {
        let idPtr: usize = srcPtr + (tok.start as usize);
        if (isBuiltinTypeSlice(idPtr, tokLen)) {
          tag = SEM_TOK_TYPE;
        } else {
          let tid: NameId = stringInternerIntern(tbl.internerPtr, idPtr, tokLen);
          let cTag: i32 = hashMapU64Get(classNames, tid as u64, 0i64) as i32;
          if (cTag != 0) tag = cTag;
          else if (hashMapU64Get(paramNames, tid as u64, 0i64) != 0) tag = SEM_TOK_PARAM;
          else tag = SEM_TOK_VAR;
        }
      }
      if (tag == SEM_TOK_CLASS) typeStr = "class" as ptr<u8>;
      else if (tag == SEM_TOK_TYPE) typeStr = "type" as ptr<u8>;
      else if (tag == SEM_TOK_PARAM) typeStr = "parameter" as ptr<u8>;
      else if (tag == SEM_TOK_FUNC) typeStr = "function" as ptr<u8>;
      else if (tag == SEM_TOK_PKG) typeStr = "namespace" as ptr<u8>;
      else typeStr = "variable" as ptr<u8>;
    }

    if ((typeStr as usize) != 0) {
      if (emitted > 0) bufByte(buf, 44);
      emitted += 1;
      bufByte(buf, 123);
      emitJsonKey(buf, "start" as ptr<u8>);
      bufI32(buf, tok.start);
      bufByte(buf, 44);
      emitJsonKey(buf, "len" as ptr<u8>);
      bufI32(buf, tokLen);
      bufByte(buf, 44);
      emitJsonKey(buf, "type" as ptr<u8>);
      emitJsonCstr(buf, typeStr);
      bufByte(buf, 44);
      emitJsonKey(buf, "mod" as ptr<u8>);
      bufI32(buf, modMask);
      bufByte(buf, 125); // '}'
    }
  }

  bufByte(buf, 93); // ']'
  return buf as usize;
}

// ============================================================================
// Structured Icon / Diagram / Placement Graphics JSON Extraction
// ============================================================================

function emitNumberSliceJson(buf: StdBuf, srcPtr: usize, start: i32, end: i32): void {
  if (end <= start) {
    bufByte(buf, 48);
    return;
  }
  let first: i32 = load<u8>(srcPtr + (start as usize)) as i32;
  if (first == 46) bufByte(buf, 48); // '.5' -> '0.5'
  bufSlice(buf, srcPtr + (start as usize), end - start);
  let last: i32 = load<u8>(srcPtr + ((end - 1) as usize)) as i32;
  if (last == 46) bufByte(buf, 48); // '1.' -> '1.0'
}

@inline
function isModContainer(arena: CstArena, id: CstId): bool {
  return id >= 0 && (moIsRule(arena, id, CST_R_CLASS_MODIFICATION) || moIsRule(arena, id, CST_R_CLASS_OR_INH_MODIFICATION));
}

function emitModObjectArgs(buf: StdBuf, arena: CstArena, modCstId: CstId, needLeadingComma: bool): i32 {
  if (modCstId < 0) return 0;
  let modN: CstNode = cstNode(arena, modCstId);
  let listId: CstId = moFindChildRule(arena, modCstId, CST_R_ARGUMENT_LIST);
  if (listId < 0 && modN.firstChild >= 0 && modN.kind == CST_R_CLASS_OR_INH_MODIFICATION) {
    let ch: CstId = modN.firstChild;
    while (ch >= 0) {
      let cn: CstNode = cstNode(arena, ch);
      if (cn.firstChild >= 0) { listId = ch; break; }
      ch = cn.nextSibling;
    }
  }
  if (listId < 0) return 0;

  let mark: usize = scratchMark();
  defer scratchReset(mark);
  let emitted: i32 = 0;
  let argId: CstId = cstFirstChild(arena, listId);
  while (argId >= 0) {
    if (moIsRule(arena, argId, CST_R_ARGUMENT) || moIsRule(arena, argId, CST_R_ARG_OR_INH)) {
      let ua: UnpackedArg = moUnpackArgument(arena, argId);
      if (ua.valid && !ua.isBreak && ua.redeclType < 0 &&
          (ua.modFlags & (MO_MOD_REDECLARE | MO_MOD_REPLACEABLE)) == 0 && ua.targetName >= 0) {
        if (ua.valCst >= 0 || ua.subMod >= 0) {
          if (emitted > 0 || needLeadingComma) bufByte(buf, 44);
          emitted += 1;
          emitJsonStr(buf, cstTextPtr(arena, ua.targetName), cstTextLen(arena, ua.targetName));
          bufByte(buf, 58); // ':'
          if (ua.subMod >= 0 && ua.valCst < 0) {
            bufByte(buf, 123); // '{'
            emitModObjectArgs(buf, arena, ua.subMod, false);
            bufByte(buf, 125); // '}'
          } else {
            emitCstExprAsJson(buf, arena, ua.valCst);
          }
        }
      }
    }
    argId = cstNextSibling(arena, argId);
  }
  return emitted;
}

function emitCallExprJson(buf: StdBuf, arena: CstArena, ci: CallInfo): void {
  let calleePtr: usize = cstTextPtr(arena, ci.callee);
  let calleeLen: i32 = cstTextLen(arena, ci.callee);
  bufByte(buf, 123);
  emitJsonKey(buf, "@type" as ptr<u8>);
  emitJsonStr(buf, calleePtr, calleeLen);
  bufByte(buf, 44);
  emitJsonKey(buf, "type" as ptr<u8>);
  emitJsonStr(buf, calleePtr, calleeLen);

  if (ci.hasArgs()) {
    let mark: usize = scratchMark();
    defer scratchReset(mark);
    let argVals: ptr<CstId> = scratchAlloc(64 * 4) as ptr<CstId>;
    let argNames: ptr<CstId> = scratchAlloc(64 * 4) as ptr<CstId>;
    let argCnt: i32 = moCollectCallArgs(arena, ci.argCont, argVals, argNames, 64);
    for (let i: i32 = 0; i < argCnt; i += 1) {
      if (argNames[i] >= 0 && argVals[i] >= 0) {
        bufByte(buf, 44);
        emitJsonStr(buf, cstTextPtr(arena, argNames[i]), cstTextLen(arena, argNames[i]));
        bufByte(buf, 58);
        emitCstExprAsJson(buf, arena, argVals[i]);
      }
    }
  }
  bufByte(buf, 125); // '}'
}

function emitExprListItems(buf: StdBuf, arena: CstArena, exprListId: CstId): void {
  bufByte(buf, 91); // '['
  let first: bool = true;
  let ch: CstId = cstFirstChild(arena, exprListId);
  while (ch >= 0) {
    if (moIsRule(arena, ch, CST_R_EXPRESSION)) {
      if (!first) bufByte(buf, 44);
      first = false;
      emitCstExprAsJson(buf, arena, ch);
    }
    ch = cstNextSibling(arena, ch);
  }
  bufByte(buf, 93); // ']'
}

function emitCstExprAsJson(buf: StdBuf, arena: CstArena, nodeId: CstId): void {
  if (nodeId < 0) {
    bufStr(buf, "null" as ptr<u8>);
    return;
  }
  let curId: CstId = moUnwrapExpr(arena, nodeId);
  if (curId < 0) {
    bufStr(buf, "null" as ptr<u8>);
    return;
  }
  let srcBase: usize = arena.srcPtr;
  let n: CstNode = cstNode(arena, curId);

  if (n.firstChild < 0) {
    if (n.end > n.start) {
      let tk: TokKind = n.kind;
      if (tk == LEX_INT || tk == LEX_FLOAT) {
        emitNumberSliceJson(buf, srcBase, n.start, n.end);
        return;
      }
      if (tk == TOK_KW_TRUE) {
        bufStr(buf, "true" as ptr<u8>);
        return;
      }
      if (tk == TOK_KW_FALSE) {
        bufStr(buf, "false" as ptr<u8>);
        return;
      }
      if (tk == LEX_STR) {
        let s: i32 = n.start;
        let e: i32 = n.end;
        if (e - s >= 2 && load<u8>(srcBase + (s as usize)) == (34u8) && load<u8>(srcBase + ((e - 1) as usize)) == (34u8)) {
          s += 1;
          e -= 1;
        }
        emitJsonStr(buf, srcBase + (s as usize), e - s);
        return;
      }
    }
    emitJsonStr(buf, srcBase + (n.start as usize), n.end - n.start);
    return;
  }

  let k: RuleKind = n.kind;

  if (k == CST_R_ARITHMETIC_EXPR) {
    let c0: CstId = n.firstChild;
    let c0N: CstNode = cstNode(arena, c0);
    if (c0N.firstChild >= 0 && c0N.kind == CST_R_ADD_OP && c0N.nextSibling >= 0 && c0N.nextSibling == n.lastChild) {
      let opTok: TokKind = moFirstLeafKind(arena, c0);
      if (opTok == TOK_MINUS || opTok == TOK_PLUS) {
        let innerId: CstId = moUnwrapExpr(arena, c0N.nextSibling);
        let innerN: CstNode = cstNode(arena, innerId);
        if (innerN.firstChild < 0 && innerN.end > innerN.start && (innerN.kind == LEX_INT || innerN.kind == LEX_FLOAT)) {
          if (opTok == TOK_MINUS) bufByte(buf, 45); // '-'
          emitNumberSliceJson(buf, srcBase, innerN.start, innerN.end);
          return;
        }
      }
    }
  }

  if (k == CST_R_PRIMARY) {
    let firstTok: CstId = n.firstChild;
    if (moIsTok(arena, firstTok, TOK_LBRACE)) {
      bufByte(buf, 91); // '['
      let aaId: CstId = moFindChildRule(arena, curId, CST_R_ARRAY_ARGUMENTS);
      if (aaId >= 0) {
        let ch: CstId = cstFirstChild(arena, aaId);
        let first: bool = true;
        while (ch >= 0) {
          if (moIsRule(arena, ch, CST_R_EXPRESSION)) {
            if (!first) bufByte(buf, 44);
            first = false;
            emitCstExprAsJson(buf, arena, ch);
          }
          ch = cstNextSibling(arena, ch);
        }
      }
      bufByte(buf, 93); // ']'
      return;
    }
    if (moIsTok(arena, firstTok, TOK_LBRACK)) {
      let mrId: CstId = moFindChildRule(arena, curId, CST_R_MATRIX_ROWS);
      if (mrId < 0) {
        bufStr(buf, "[]" as ptr<u8>);
        return;
      }
      let rowCnt: i32 = 0;
      let firstRowId: CstId = CST_NONE;
      let rc: CstId = cstFirstChild(arena, mrId);
      while (rc >= 0) {
        if (moIsRule(arena, rc, CST_R_EXPRESSION_LIST)) {
          if (firstRowId < 0) firstRowId = rc;
          rowCnt += 1;
        }
        rc = cstNextSibling(arena, rc);
      }
      if (rowCnt == 0) {
        bufStr(buf, "[]" as ptr<u8>);
      } else if (rowCnt == 1) {
        emitExprListItems(buf, arena, firstRowId);
      } else {
        bufByte(buf, 91); // '['
        let firstRow: bool = true;
        rc = cstFirstChild(arena, mrId);
        while (rc >= 0) {
          if (moIsRule(arena, rc, CST_R_EXPRESSION_LIST)) {
            if (!firstRow) bufByte(buf, 44);
            firstRow = false;
            emitExprListItems(buf, arena, rc);
          }
          rc = cstNextSibling(arena, rc);
        }
        bufByte(buf, 93); // ']'
      }
      return;
    }
    if (moIsTok(arena, firstTok, TOK_LPAREN)) {
      let oelId: CstId = moFindChildRule(arena, curId, CST_R_OUTPUT_EXPRESSION_LIST);
      if (oelId < 0) {
        bufStr(buf, "[]" as ptr<u8>);
        return;
      }
      let optCnt: i32 = 0;
      let firstOptId: CstId = CST_NONE;
      let oc: CstId = cstFirstChild(arena, oelId);
      while (oc >= 0) {
        if (isOptExprNode(arena, oc)) {
          if (firstOptId < 0) firstOptId = oc;
          optCnt += 1;
        }
        oc = cstNextSibling(arena, oc);
      }
      if (optCnt == 1) {
        let innerE: CstId = moFindChildRule(arena, firstOptId, CST_R_EXPRESSION);
        if (innerE >= 0) emitCstExprAsJson(buf, arena, innerE);
        else bufStr(buf, "[]" as ptr<u8>);
        return;
      }
      bufByte(buf, 91); // '['
      let firstOpt: bool = true;
      oc = cstFirstChild(arena, oelId);
      while (oc >= 0) {
        if (isOptExprNode(arena, oc)) {
          if (!firstOpt) bufByte(buf, 44);
          firstOpt = false;
          let innerE: CstId = moFindChildRule(arena, oc, CST_R_EXPRESSION);
          emitCstExprAsJson(buf, arena, innerE);
        }
        oc = cstNextSibling(arena, oc);
      }
      bufByte(buf, 93); // ']'
      return;
    }
  }

  if (k == CST_R_PRIMARY || k == CST_R_FUNCTION_CALL) {
    let mark: usize = scratchMark();
    defer scratchReset(mark);
    let ci: CallInfo = moCallExtract(arena, curId);
    if (ci.isCall && moIsRule(arena, ci.callee, CST_R_COMPONENT_REFERENCE)) {
      emitCallExprJson(buf, arena, ci);
      return;
    }
  }

  if (isModContainer(arena, curId)) {
    bufByte(buf, 123); // '{'
    emitModObjectArgs(buf, arena, curId, false);
    bufByte(buf, 125); // '}'
    return;
  }

  // Fallback (identifiers, dotted enum literals like FillPattern.Solid, etc.)
  emitJsonStr(buf, srcBase + (n.start as usize), n.end - n.start);
}

function findAnnotationModArgInAnn(arena: CstArena, annId: CstId, keyPtr: usize, keyLen: i32): CstId {
  if (annId < 0) return CST_NONE;
  let cmId: CstId = moFindChildRule(arena, annId, CST_R_CLASS_MODIFICATION);
  if (cmId < 0) return CST_NONE;
  let argListId: CstId = moFindChildRule(arena, cmId, CST_R_ARGUMENT_LIST);
  if (argListId < 0) return CST_NONE;
  let mark: usize = scratchMark();
  defer scratchReset(mark);
  let argId: CstId = cstFirstChild(arena, argListId);
  while (argId >= 0) {
    if (moIsRule(arena, argId, CST_R_ARGUMENT)) {
      let ua: UnpackedArg = moUnpackArgument(arena, argId);
      if (ua.valid && !ua.isBreak && ua.redeclType < 0 &&
          (ua.modFlags & (MO_MOD_REDECLARE | MO_MOD_REPLACEABLE)) == 0 && ua.targetName >= 0) {
        if (stdSliceEq(cstTextPtr(arena, ua.targetName), cstTextLen(arena, ua.targetName), keyPtr, keyLen)) {
          if (ua.valCst >= 0) return ua.valCst;
          if (ua.subMod >= 0) return ua.subMod;
        }
      }
    }
    argId = cstNextSibling(arena, argId);
  }
  return CST_NONE;
}

function findAnnotationModArgInList(arena: CstArena, listId: CstId, keyPtr: usize, keyLen: i32): CstId {
  if (listId < 0) return CST_NONE;
  let ch: CstId = cstFirstChild(arena, listId);
  while (ch >= 0) {
    if (moIsRule(arena, ch, CST_R_ANNOTATION_CLAUSE)) {
      let hit: CstId = findAnnotationModArgInAnn(arena, ch, keyPtr, keyLen);
      if (hit >= 0) return hit;
    }
    ch = cstNextSibling(arena, ch);
  }
  return CST_NONE;
}

// Finds a named annotation modification argument on `parentCstId` (class or component declaration).
function findAnnotationModArg(arena: CstArena, parentCstId: CstId, keyPtr: usize, keyLen: i32): CstId {
  if (parentCstId < 0) return CST_NONE;
  if (moIsRule(arena, parentCstId, CST_R_COMPONENT_DECLARATION)) {
    return findAnnotationModArgInAnn(arena, moDeclAnn(arena, parentCstId), keyPtr, keyLen);
  }
  if (!moIsRule(arena, parentCstId, CST_R_CLASS_DEFINITION)) {
    return CST_NONE;
  }
  let spec: CstId = moClassSpec(arena, parentCstId);
  if (spec < 0) return CST_NONE;
  if (moIsRule(arena, spec, CST_R_SHORT_CLASS_SPECIFIER) || moIsRule(arena, spec, CST_R_DER_CLASS_SPECIFIER)) {
    let descId: CstId = moFindChildRule(arena, spec, CST_R_DESCRIPTION);
    let annId: CstId = moFindChildRule(arena, descId, CST_R_ANNOTATION_CLAUSE) if descId >= 0 else CST_NONE;
    return findAnnotationModArgInAnn(arena, annId, keyPtr, keyLen);
  }
  let comp: CstId = moFindChildRule(arena, spec, CST_R_COMPOSITION);
  if (comp < 0) return CST_NONE;

  let mark: usize = scratchMark();
  defer scratchReset(mark);
  let sec: ClassSections = moCollectClassSections(arena, parentCstId, 64);
  for (let i: i32 = 0; i < sec.elCount; i += 1) {
    let hit: CstId = findAnnotationModArgInList(arena, sec.elLists[i], keyPtr, keyLen);
    if (hit >= 0) return hit;
  }
  for (let i: i32 = 0; i < sec.eqCount; i += 1) {
    let hit: CstId = findAnnotationModArgInList(arena, sec.eqSecs[i], keyPtr, keyLen);
    if (hit >= 0) return hit;
  }
  for (let i: i32 = 0; i < sec.algCount; i += 1) {
    let hit: CstId = findAnnotationModArgInList(arena, sec.algSecs[i], keyPtr, keyLen);
    if (hit >= 0) return hit;
  }
  for (let i: i32 = 0; i < sec.extCount; i += 1) {
    let annId: CstId = moFindChildRule(arena, sec.extClauses[i], CST_R_ANNOTATION_CLAUSE);
    let hit: CstId = findAnnotationModArgInAnn(arena, annId, keyPtr, keyLen);
    if (hit >= 0) return hit;
  }
  let extTail: CstId = moFindChildRule(arena, comp, CST_R_EXTERNAL_TAIL);
  if (extTail >= 0) {
    let hit: CstId = findAnnotationModArgInList(arena, extTail, keyPtr, keyLen);
    if (hit >= 0) return hit;
  }
  return CST_NONE;
}

function collectListAnnotationKvs(kv: KvMap, arena: CstArena, listId: CstId): void {
  if (listId < 0) return;
  let ch: CstId = cstFirstChild(arena, listId);
  while (ch >= 0) {
    if (moIsRule(arena, ch, CST_R_ANNOTATION_CLAUSE)) {
      moExtractAnnotationKv(kv, ch);
    }
    ch = cstNextSibling(arena, ch);
  }
}

function collectClassAnnotationKvs(kv: KvMap, arena: CstArena, clsDefId: CstId): void {
  let spec: CstId = moClassSpec(arena, clsDefId);
  if (spec < 0) return;
  if (moIsRule(arena, spec, CST_R_SHORT_CLASS_SPECIFIER) || moIsRule(arena, spec, CST_R_DER_CLASS_SPECIFIER)) {
    let descId: CstId = moFindChildRule(arena, spec, CST_R_DESCRIPTION);
    let annId: CstId = moFindChildRule(arena, descId, CST_R_ANNOTATION_CLAUSE) if descId >= 0 else CST_NONE;
    if (annId >= 0) moExtractAnnotationKv(kv, annId);
    return;
  }
  let comp: CstId = moFindChildRule(arena, spec, CST_R_COMPOSITION);
  if (comp < 0) return;

  let mark: usize = scratchMark();
  defer scratchReset(mark);
  let sec: ClassSections = moCollectClassSections(arena, clsDefId, 64);
  for (let i: i32 = 0; i < sec.elCount; i += 1) {
    collectListAnnotationKvs(kv, arena, sec.elLists[i]);
  }
  for (let i: i32 = 0; i < sec.eqCount; i += 1) {
    collectListAnnotationKvs(kv, arena, sec.eqSecs[i]);
  }
  for (let i: i32 = 0; i < sec.algCount; i += 1) {
    collectListAnnotationKvs(kv, arena, sec.algSecs[i]);
  }
  for (let i: i32 = 0; i < sec.extCount; i += 1) {
    let annId: CstId = moFindChildRule(arena, sec.extClauses[i], CST_R_ANNOTATION_CLAUSE);
    if (annId >= 0) moExtractAnnotationKv(kv, annId);
  }
  let extTail: CstId = moFindChildRule(arena, comp, CST_R_EXTERNAL_TAIL);
  if (extTail >= 0) {
    collectListAnnotationKvs(kv, arena, extTail);
  }
}

function emitIconOrDiagramStruct(buf: StdBuf, arena: CstArena, modCstId: CstId): void {
  if (modCstId < 0) {
    bufStr(buf, "null" as ptr<u8>);
    return;
  }
  if (!isModContainer(arena, modCstId)) {
    emitCstExprAsJson(buf, arena, modCstId);
    return;
  }

  let mark: usize = scratchMark();
  defer scratchReset(mark);
  let coordModId: CstId = CST_NONE;
  let gfxArrId: CstId = CST_NONE;
  let argListId: CstId = moFindChildRule(arena, modCstId, CST_R_ARGUMENT_LIST);
  if (argListId >= 0) {
    let argId: CstId = cstFirstChild(arena, argListId);
    while (argId >= 0) {
      if (moIsRule(arena, argId, CST_R_ARGUMENT)) {
        let ua: UnpackedArg = moUnpackArgument(arena, argId);
        if (ua.valid && !ua.isBreak && ua.redeclType < 0 &&
            (ua.modFlags & (MO_MOD_REDECLARE | MO_MOD_REPLACEABLE)) == 0 && ua.targetName >= 0) {
          let kp: usize = cstTextPtr(arena, ua.targetName);
          let kl: i32 = cstTextLen(arena, ua.targetName);
          let valId: CstId = ua.valCst if ua.valCst >= 0 else ua.subMod;
          if (valId >= 0) {
            if (stdSliceEq(kp, kl, "coordinateSystem" as usize, 16)) {
              coordModId = valId;
            } else if (stdSliceEq(kp, kl, "graphics" as usize, 8)) {
              gfxArrId = valId;
            }
          }
        }
      }
      argId = cstNextSibling(arena, argId);
    }
  }

  bufByte(buf, 123);
  emitJsonKey(buf, "coordinateSystem" as ptr<u8>);
  if (isModContainer(arena, coordModId)) {
    bufByte(buf, 123);
    emitModObjectArgs(buf, arena, coordModId, false);
    bufByte(buf, 125);
  } else {
    bufByte(buf, 123);
    emitJsonKey(buf, "preserveAspectRatio" as ptr<u8>);
    bufStr(buf, "true," as ptr<u8>);
    emitJsonKey(buf, "extent" as ptr<u8>);
    bufStr(buf, "[[-100,-100],[100,100]]" as ptr<u8>);
    bufByte(buf, 125);
  }
  bufByte(buf, 44);
  emitJsonKey(buf, "graphics" as ptr<u8>);
  if (gfxArrId >= 0) {
    emitCstExprAsJson(buf, arena, gfxArrId);
  } else {
    bufStr(buf, "[]" as ptr<u8>);
  }
  bufByte(buf, 125);
}

function emitComponentsGraphicsInElList(buf: StdBuf, arena: CstArena, elListId: CstId, emittedBox: ptr<i32>): void {
  if (elListId < 0) return;
  let ch: CstId = cstFirstChild(arena, elListId);
  while (ch >= 0) {
    if (moIsRule(arena, ch, CST_R_ELEMENT)) {
      let cc: CstId = moFindChildRule(arena, ch, CST_R_COMPONENT_CLAUSE);
      if (cc >= 0) {
        let tsId: CstId = moCompClauseType(arena, cc);
        let cList: CstId = moFindChildRule(arena, cc, CST_R_COMPONENT_LIST);
        if (tsId >= 0 && cList >= 0) {
          let tPtr: usize = cstTextPtr(arena, tsId);
          let tLen: i32 = cstTextLen(arena, tsId);
          let cd: CstId = cstFirstChild(arena, cList);
          while (cd >= 0) {
            if (moIsRule(arena, cd, CST_R_COMPONENT_DECLARATION)) {
              let nameNId: CstId = moDeclNameNode(arena, cd);
              if (nameNId >= 0) {
                if (emittedBox[0] > 0) bufByte(buf, 44);
                emittedBox[0] = emittedBox[0] + 1;
                bufByte(buf, 123);
                emitJsonKey(buf, "name" as ptr<u8>);
                emitJsonStr(buf, cstTextPtr(arena, nameNId), cstTextLen(arena, nameNId));
                bufByte(buf, 44);
                emitJsonKey(buf, "type" as ptr<u8>);
                emitJsonStr(buf, tPtr, tLen);
                bufByte(buf, 44);
                emitJsonKey(buf, "placement" as ptr<u8>);
                let placeModId: CstId = findAnnotationModArg(arena, cd, "Placement" as usize, 9);
                if (isModContainer(arena, placeModId)) {
                  bufByte(buf, 123);
                  emitModObjectArgs(buf, arena, placeModId, false);
                  bufByte(buf, 125);
                } else {
                  bufStr(buf, "null" as ptr<u8>);
                }
                bufByte(buf, 125);
              }
            }
            cd = cstNextSibling(arena, cd);
          }
        }
      }
    }
    ch = cstNextSibling(arena, ch);
  }
}

function emitComponentsGraphicsJson(buf: StdBuf, arena: CstArena, clsCstId: CstId): void {
  bufByte(buf, 91); // '['
  let mark: usize = scratchMark();
  defer scratchReset(mark);
  let sec: ClassSections = moCollectClassSections(arena, clsCstId, 64);
  if (sec.elCount > 0) {
    let emittedBox: ptr<i32> = scratchAlloc(4) as ptr<i32>;
    emittedBox[0] = 0;
    for (let i: i32 = 0; i < sec.elCount; i += 1) {
      emitComponentsGraphicsInElList(buf, arena, sec.elLists[i], emittedBox);
    }
  }
  bufByte(buf, 93); // ']'
}

export function moLspExtractGraphicsJson(srcPtr: usize, srcLen: i32, clsNamePtr: usize, clsNameLen: i32): usize {
  let mark: usize = scratchMark();
  defer scratchReset(mark);
  let rootBox: ptr<CstId> = scratchAlloc(4) as ptr<CstId>;
  let arena: CstArena = moParseProgram(srcPtr, srcLen, rootBox);
  let tbl: MoClassTable = moIndexProgram(arena, rootBox[0]);
  let clsId: ClassId = moLookupClass(tbl, CLASS_NONE, clsNamePtr, clsNameLen);
  let buf: StdBuf = stdBufNew(512) as StdBuf;
  bufByte(buf, 123);
  emitJsonKey(buf, "class" as ptr<u8>);
  emitJsonStr(buf, clsNamePtr, clsNameLen);

  let ce: MoClassEntry = moClassEntry(tbl, clsId) if clsId >= 0 else (0 as MoClassEntry);
  if ((ce as usize) != 0) {
    let iconModId: CstId = findAnnotationModArg(arena, ce.cstNodeId, "Icon" as usize, 4);
    let diagModId: CstId = findAnnotationModArg(arena, ce.cstNodeId, "Diagram" as usize, 7);
    bufByte(buf, 44);
    emitJsonKey(buf, "icon" as ptr<u8>);
    emitIconOrDiagramStruct(buf, arena, iconModId);
    bufByte(buf, 44);
    emitJsonKey(buf, "diagram" as ptr<u8>);
    emitIconOrDiagramStruct(buf, arena, diagModId);
    bufByte(buf, 44);
    emitJsonKey(buf, "components" as ptr<u8>);
    emitComponentsGraphicsJson(buf, arena, ce.cstNodeId);
  } else {
    bufByte(buf, 44);
    emitJsonKey(buf, "icon" as ptr<u8>);
    bufStr(buf, "null," as ptr<u8>);
    emitJsonKey(buf, "diagram" as ptr<u8>);
    bufStr(buf, "null," as ptr<u8>);
    emitJsonKey(buf, "components" as ptr<u8>);
    bufStr(buf, "[]" as ptr<u8>);
  }
  bufByte(buf, 125);
  return buf as usize;
}

export function moLspExtractIconJson(srcPtr: usize, srcLen: i32, clsNamePtr: usize, clsNameLen: i32): usize {
  let mark: usize = scratchMark();
  defer scratchReset(mark);
  let rootBox: ptr<CstId> = scratchAlloc(4) as ptr<CstId>;
  let arena: CstArena = moParseProgram(srcPtr, srcLen, rootBox);
  let tbl: MoClassTable = moIndexProgram(arena, rootBox[0]);
  let clsId: ClassId = moLookupClass(tbl, CLASS_NONE, clsNamePtr, clsNameLen);
  let buf: StdBuf = stdBufNew(512) as StdBuf;
  bufByte(buf, 123);
  emitJsonKey(buf, "class" as ptr<u8>);
  emitJsonStr(buf, clsNamePtr, clsNameLen);
  bufByte(buf, 44);
  emitJsonKey(buf, "annotations" as ptr<u8>);
  bufByte(buf, 123);
  let ce: MoClassEntry = moClassEntry(tbl, clsId) if clsId >= 0 else (0 as MoClassEntry);
  if ((ce as usize) != 0) {
    let km: KvMap = kvMapNew(arena as usize, 32) as KvMap;
    let srcBase: usize = arena.srcPtr;
    collectClassAnnotationKvs(km, arena, ce.cstNodeId);
    let cnt: i32 = kvCount(km as usize);
    for (let i: i32 = 0; i < cnt; i += 1) {
      let ke: KvEntry = ((km.entriesPtr as usize) + ((i * sizeof(KvEntry)) as usize)) as KvEntry;
      if (i > 0) bufStr(buf, "," as ptr<u8>);
      emitJsonStr(buf, srcBase + (ke.keyStart as usize), ke.keyLen);
      bufByte(buf, 58);
      emitJsonStr(buf, srcBase + (ke.valStart as usize), ke.valLen);
    }
    bufStr(buf, "}," as ptr<u8>);
    emitJsonKey(buf, "icon" as ptr<u8>);
    let iconModId: CstId = findAnnotationModArg(arena, ce.cstNodeId, "Icon" as usize, 4);
    let diagModId: CstId = findAnnotationModArg(arena, ce.cstNodeId, "Diagram" as usize, 7);
    emitIconOrDiagramStruct(buf, arena, iconModId);
    bufByte(buf, 44);
    emitJsonKey(buf, "diagram" as ptr<u8>);
    emitIconOrDiagramStruct(buf, arena, diagModId);
    bufByte(buf, 44);
    emitJsonKey(buf, "components" as ptr<u8>);
    emitComponentsGraphicsJson(buf, arena, ce.cstNodeId);
    bufByte(buf, 125);
  } else {
    bufStr(buf, "}," as ptr<u8>);
    emitJsonKey(buf, "icon" as ptr<u8>);
    bufStr(buf, "null," as ptr<u8>);
    emitJsonKey(buf, "diagram" as ptr<u8>);
    bufStr(buf, "null," as ptr<u8>);
    emitJsonKey(buf, "components" as ptr<u8>);
    bufStr(buf, "[]}" as ptr<u8>);
  }
  return buf as usize;
}
