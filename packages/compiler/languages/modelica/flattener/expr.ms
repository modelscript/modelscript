// SPDX-License-Identifier: AGPL-3.0-or-later
// Modelica CST Expression Lowerer into Hash-Consed DaeBuilder DAG.

import { LEX_FLOAT, LEX_IDENT, LEX_INT } from "../../../dsl/automata";
import { CstArena } from "../../../dsl/linear-cst";
import { scratchAlloc, scratchMark, scratchReset } from "../../../stage0/arena";
import { stdAlloc, stdSliceEq } from "../../../std/alloc/arena";
import { hashMapU64Get, hashMapU64New, hashMapU64Set } from "../../../std/collections/hashmap-u64";
import { dbEvalExpr } from "../../../std/dae/const-eval";
import {
  DB_EQ_ASSERT,
  DB_EQ_INITIAL,
  DB_EQ_SIMPLE,
  DB_EQ_WHEN,
  DB_EXPR_BIN,
  DB_EXPR_BOOL,
  DB_EXPR_CALL,
  DB_EXPR_IF,
  DB_EXPR_INT,
  DB_EXPR_NEG,
  DB_EXPR_REAL,
  DB_EXPR_VAR,
  DB_FN_ABS,
  DB_FN_ACOS,
  DB_FN_ASIN,
  DB_FN_ATAN,
  DB_FN_ATAN2,
  DB_FN_CEIL,
  DB_FN_CLOCK,
  DB_FN_COS,
  DB_FN_COSH,
  DB_FN_DEF_ACTSTREAM,
  DB_FN_DEF_CARD,
  DB_FN_DEF_INSTREAM,
  DB_FN_DEF_ISROOT,
  DB_FN_DELAY,
  DB_FN_EDGE,
  DB_FN_EXP,
  DB_FN_FLOOR,
  DB_FN_HOLD,
  DB_FN_INITIAL,
  DB_FN_INTERVAL,
  DB_FN_LOG,
  DB_FN_MAX,
  DB_FN_MIN,
  DB_FN_MOD,
  DB_FN_PRE,
  DB_FN_PREVIOUS,
  DB_FN_REINIT,
  DB_FN_REM,
  DB_FN_SAMPLE,
  DB_FN_SIGN,
  DB_FN_SIN,
  DB_FN_SINH,
  DB_FN_SQRT,
  DB_FN_SUBSAMPLE,
  DB_FN_SUPERSAMPLE,
  DB_FN_TAN,
  DB_FN_TANH,
  DB_FN_TERMINAL,
  DB_OP_ADD,
  DB_OP_DIV,
  DB_OP_EQ,
  DB_OP_GE,
  DB_OP_GT,
  DB_OP_LE,
  DB_OP_LT,
  DB_OP_MUL,
  DB_OP_NE,
  DB_OP_POW,
  DB_OP_SUB,
  DaeBuilder,
  DaeExprRec,
  DaeVarRec,
  dbAddEq,
  dbExprBin,
  dbExprCall,
  dbExprDer,
  dbExprIf,
  dbExprInt,
  dbExprNeg,
  dbExprPtr,
  dbExprReal,
  dbExprTime,
  dbExprVar,
  dbStrLen,
  dbStrPtr,
  dbVarPtr,
  dbVarShape,
} from "../../../std/dae/dae-builder";
import { DAE_VAR_CONST, DAE_VAR_PARAM } from "../../../std/dae/dae-model";
import { ModEntry, ModEnv, modEnvLookup, modEnvNew, modEnvSet } from "../../../std/dae/mod-env";
import { shapeGetDim } from "../../../std/dae/shape";
import { powF64 } from "../../../std/math/elementary";
import {
  diagBufEmit,
  StdBuf,
  stdBufByte,
  stdBufDataPtr,
  stdBufI32,
  stdBufLen,
  stdBufNew,
  stdBufSlice,
  stdBufStr,
} from "../../../std/text/buf";
import { stringInternerIntern, stringInternerLen, stringInternerPtr } from "../../../std/text/interner";
import {
  MO_CLS_ENCAPSULATED_FLAG,
  MO_CLS_OPERATOR_FLAG,
  MO_CLS_RECORD,
  MO_PFX_CONST,
  MO_PFX_INPUT,
  MO_PFX_OUTPUT,
  MO_PFX_PARAM,
  moCallExtract,
  moClassNameNode,
  moClassSpec,
  moCollectCallArgs,
  moCollectClassSections,
  moCompClauseFlags,
  moCompClauseType,
  moDeclMod,
  moDeclNameNode,
  moFindChildRule,
  moFindChildTok,
  moFirstLeafKind,
  moHasChildTok,
  moIsRule,
  moIsTok,
  moModBindingExpr,
  moUnwrapExpr,
  TOK_COLON,
  TOK_DOT,
  TOK_LBRACE,
  TOK_LBRACK,
  TOK_LPAREN,
} from "../cst-helpers";
import {
  CST_R_ADD_OP,
  CST_R_ARITHMETIC_EXPR,
  CST_R_ARRAY_ARGUMENTS,
  CST_R_ARRAY_SUBSCRIPTS,
  CST_R_CLASS_DEFINITION,
  CST_R_CLASS_IDENT,
  CST_R_COMP_REF_SEG,
  CST_R_COMPONENT_CLAUSE,
  CST_R_COMPONENT_DECLARATION,
  CST_R_COMPONENT_LIST,
  CST_R_COMPONENT_REFERENCE,
  CST_R_ELEMENT,
  CST_R_ELSEIF_EXPR,
  CST_R_ELSEIF_STMT_BRANCH,
  CST_R_ELSEWHEN_STMT_BRANCH,
  CST_R_ENUM_LIST,
  CST_R_ENUMERATION_LITERAL,
  CST_R_EXPRESSION,
  CST_R_EXPRESSION_LIST,
  CST_R_EXTENDS_CLAUSE,
  CST_R_FACTOR,
  CST_R_FOR_INDEX,
  CST_R_FOR_INDICES,
  CST_R_FOR_STATEMENT,
  CST_R_FUNCTION_CALL,
  CST_R_IF_EXPRESSION,
  CST_R_IF_STATEMENT,
  CST_R_LOGICAL_EXPR,
  CST_R_LOGICAL_FACTOR,
  CST_R_LOGICAL_TERM,
  CST_R_MATRIX_ROWS,
  CST_R_NAME,
  CST_R_OPT_EXPR,
  CST_R_OUTPUT_EXPRESSION_LIST,
  CST_R_POSTFIX_EXPR,
  CST_R_PRIMARY,
  CST_R_RELATION,
  CST_R_SHORT_CLASS_SPECIFIER,
  CST_R_SIMPLE_EXPRESSION,
  CST_R_STATEMENT,
  CST_R_SUBSCRIPT,
  CST_R_TERM,
  CST_R_TRAILING_DOT_FLOAT,
  CST_R_TYPE_SPECIFIER,
  CST_R_WHEN_STATEMENT,
  CST_R_WHILE_STATEMENT,
  cstField_name,
  cstField_type,
  TOK_KW_BREAK,
  TOK_KW_DER,
  TOK_KW_ELSE,
  TOK_KW_ENUMERATION,
  TOK_KW_FALSE,
  TOK_KW_FOR,
  TOK_KW_NOT,
  TOK_KW_RETURN,
  TOK_KW_TIME,
  TOK_KW_TRUE,
} from "../glr-tables";
import {
  MoClassEntry,
  moClassEntry,
  MoClassTable,
  moIsEnumClass,
  moIsFunctionClass,
  moIsRecordClass,
  moLookupClass,
  moResolveClassAlias,
  moResolveImportAliasSlice,
} from "../indexer";
import {
  CallInfo,
  CLASS_NONE,
  ClassId,
  ClassSections,
  CompFlags,
  CST_NONE,
  cstEnd,
  cstFirstChild,
  CstId,
  cstNextSibling,
  cstStart,
  cstTextLen,
  cstTextPtr,
  EXPR_NONE,
  ExprId,
  GLR_OP_DOT_MINUS,
  GLR_OP_DOT_PLUS,
  GLR_OP_DOT_POW,
  GLR_OP_DOT_SLASH,
  GLR_OP_DOT_STAR,
  GLR_OP_EQEQ,
  GLR_OP_GE,
  GLR_OP_LE,
  GLR_OP_NEQ,
  ModFlags,
  NAME_NONE,
  NameId,
  PATH_NONE,
  PathId,
  StmtBranchKind,
  TokKind,
  VAR_NONE,
  VarId,
} from "../types";
import {
  MoFlattenerState,
  moIntern,
  moPairKey,
  moResolvePortId,
  moResolveVarId,
  moSetLoopVar,
} from "./state";

const TOK_STAR: TokKind = 1042;
const TOK_PLUS: TokKind = 1043;
const TOK_MINUS: TokKind = 1045;
const TOK_SLASH: TokKind = 1047;
const TOK_LT: TokKind = 1060;
const TOK_GT: TokKind = 1062;
const TOK_CARET: TokKind = 1094;
const MO_MOD_FLAG_BREAK: ModFlags = 16;

function moEvalExprDepth(dae: DaeBuilder, exprId: ExprId, okOut: ptr<i32>, depth: i32): f64 {
  if ((okOut as usize) != 0) okOut[0] = 0;
  if (depth > 32 || exprId < 0) return 0.0;
  let e: DaeExprRec = dbExprPtr(dae as usize, exprId) as DaeExprRec;
  if ((e as usize) == 0) return 0.0;

  if (e.kind == DB_EXPR_REAL || e.kind == DB_EXPR_INT || e.kind == DB_EXPR_BOOL) {
    if ((okOut as usize) != 0) okOut[0] = 1;
    return (e.data1 as f64) if e.kind == DB_EXPR_INT else e.realVal;
  }
  if (e.kind == DB_EXPR_VAR) {
    let v: DaeVarRec = dbVarPtr(dae as usize, e.data1) as DaeVarRec;
    if ((v as usize) == 0) return 0.0;
    if (v.variability != DAE_VAR_CONST && v.variability != DAE_VAR_PARAM) return 0.0;
    if (v.bindExpr >= 0) return moEvalExprDepth(dae, v.bindExpr, okOut, depth + 1);
    if (v.hasStart != 0) {
      if ((okOut as usize) != 0) okOut[0] = 1;
      return v.startVal;
    }
    return 0.0;
  }
  if (e.kind == DB_EXPR_NEG) {
    return -moEvalExprDepth(dae, e.left, okOut, depth + 1);
  }
  if (e.kind == DB_EXPR_IF) {
    // dbExprIf stores: data1 = condId, left = thenId, right = elseId
    let cond: f64 = moEvalExprDepth(dae, e.data1, okOut, depth + 1);
    if ((okOut as usize) != 0 && okOut[0] == 0) return 0.0;
    return moEvalExprDepth(dae, e.left, okOut, depth + 1) if cond != 0.0 else moEvalExprDepth(dae, e.right, okOut, depth + 1);
  }
  if (e.kind == DB_EXPR_BIN) {
    let lv: f64 = moEvalExprDepth(dae, e.left, okOut, depth + 1);
    if ((okOut as usize) != 0 && okOut[0] == 0) return 0.0;
    let rv: f64 = moEvalExprDepth(dae, e.right, okOut, depth + 1);
    if ((okOut as usize) != 0 && okOut[0] == 0) return 0.0;
    if (e.op == DB_OP_ADD) return lv + rv;
    if (e.op == DB_OP_SUB) return lv - rv;
    if (e.op == DB_OP_MUL) return lv * rv;
    if (e.op == DB_OP_DIV) {
      if (rv == 0.0) {
        if ((okOut as usize) != 0) okOut[0] = 0;
        return 0.0;
      }
      return lv / rv;
    }
    if (e.op == DB_OP_POW) return powF64(lv, rv);
    if (e.op == DB_OP_EQ) return 1.0 if lv == rv else 0.0;
    if (e.op == DB_OP_NE) return 1.0 if lv != rv else 0.0;
    if (e.op == DB_OP_LT) return 1.0 if lv < rv else 0.0;
    if (e.op == DB_OP_LE) return 1.0 if lv <= rv else 0.0;
    if (e.op == DB_OP_GT) return 1.0 if lv > rv else 0.0;
    if (e.op == DB_OP_GE) return 1.0 if lv >= rv else 0.0;
  }
  return dbEvalExpr(dae as usize, exprId, okOut);
}

export function moEvalExpr(dae: DaeBuilder, exprId: ExprId, okOut: ptr<i32>): f64 {
  return moEvalExprDepth(dae, exprId, okOut, 0);
}

export function moParseNumber(p: usize, len: i32, outIsFloat: ptr<i32>): f64 {
  let i: i32 = 0;
  let intPart: f64 = 0.0;
  let fracPart: f64 = 0.0;
  let fracDiv: f64 = 1.0;
  let isFloat: i32 = 0;
  while (i < len) {
    let ch: i32 = load<u8>(p + (i as usize)) as i32;
    if (ch >= 48 && ch <= 57) {
      intPart = intPart * 10.0 + ((ch - 48) as f64);
      i += 1;
    } else break;
  }
  if (i < len && (load<u8>(p + (i as usize)) as i32) == 46) {
    isFloat = 1;
    i += 1;
    while (i < len) {
      let ch: i32 = load<u8>(p + (i as usize)) as i32;
      if (ch >= 48 && ch <= 57) {
        fracDiv *= 10.0;
        fracPart += ((ch - 48) as f64) / fracDiv;
        i += 1;
      } else break;
    }
  }
  let val: f64 = intPart + fracPart;
  if (i < len && ((load<u8>(p + (i as usize)) as i32) == 101 || (load<u8>(p + (i as usize)) as i32) == 69)) {
    isFloat = 1;
    i += 1;
    let expNeg: bool = false;
    if (i < len && (load<u8>(p + (i as usize)) as i32) == 45) { expNeg = true; i += 1; }
    else if (i < len && (load<u8>(p + (i as usize)) as i32) == 43) { i += 1; }
    let expVal: i32 = 0;
    while (i < len) {
      let ch: i32 = load<u8>(p + (i as usize)) as i32;
      if (ch >= 48 && ch <= 57) { expVal = expVal * 10 + (ch - 48); i += 1; }
      else break;
    }
    if (expNeg) expVal = -expVal;
    val *= powF64(10.0, expVal as f64);
  }
  if ((outIsFloat as usize) != 0) outIsFloat[0] = isFloat;
  return val;
}

function tokToDbOp(opK: TokKind): i32 {
  if (opK == TOK_PLUS || opK == GLR_OP_DOT_PLUS) return DB_OP_ADD;
  if (opK == TOK_MINUS || opK == GLR_OP_DOT_MINUS) return DB_OP_SUB;
  if (opK == TOK_STAR || opK == GLR_OP_DOT_STAR) return DB_OP_MUL;
  if (opK == TOK_SLASH || opK == GLR_OP_DOT_SLASH) return DB_OP_DIV;
  if (opK == TOK_CARET || opK == GLR_OP_DOT_POW) return DB_OP_POW;
  if (opK == GLR_OP_EQEQ) return DB_OP_EQ;
  if (opK == GLR_OP_NEQ) return DB_OP_NE;
  if (opK == TOK_LT) return DB_OP_LT;
  if (opK == GLR_OP_LE) return DB_OP_LE;
  if (opK == TOK_GT) return DB_OP_GT;
  if (opK == GLR_OP_GE) return DB_OP_GE;
  return DB_OP_ADD;
}

export function moLookupClassWithRedecl(
  st: MoFlattenerState,
  scopeClassId: ClassId,
  env: ModEnv,
  typePtr: usize,
  typeLen: i32
): ClassId {
  if ((env as usize) != 0) {
    let exactId: NameId = moIntern(st, typePtr, typeLen);
    let me: ModEntry = modEnvLookup(env as usize, exactId) as ModEntry;
    if ((me as usize) != 0 && me.redeclareClassId >= 0) {
      return me.redeclareClassId;
    }
    let dot: i32 = -1;
    for (let i: i32 = 0; i < typeLen; i += 1) {
      if (load<u8>(typePtr + (i as usize)) == (46u8)) { dot = i; break; }
    }
    if (dot > 0 && dot + 1 < typeLen) {
      let pfxId: NameId = moIntern(st, typePtr, dot);
      let pMe: ModEntry = modEnvLookup(env as usize, pfxId) as ModEntry;
      if ((pMe as usize) != 0 && pMe.redeclareClassId >= 0) {
        let redeclPkg: ClassId = pMe.redeclareClassId;
        let hit: ClassId = moLookupClass(st.tbl, redeclPkg, typePtr + ((dot + 1) as usize), typeLen - dot - 1);
        if (hit >= 0) return hit;
      }
    }
  }
  return moLookupClass(st.tbl, scopeClassId, typePtr, typeLen);
}

function collectBraceArray(
  st: MoFlattenerState,
  pathId: PathId,
  env: ModEnv,
  aaId: CstId,
  outExprs: ptr<ExprId>,
  maxElems: i32,
  cntBox: ptr<i32>,
  outRowsBox: ptr<i32>,
  outColsBox: ptr<i32>
): void {
  let mark: usize = scratchMark();
  defer scratchReset(mark);
  let arena: CstArena = st.arena;
  let rows: i32 = 0;
  let cols: i32 = 1;
  let ch: CstId = cstFirstChild(arena, aaId);
  while (ch >= 0 && cntBox[0] < maxElems) {
    if (moIsRule(arena, ch, CST_R_EXPRESSION)) {
      let item: CstId = moUnwrapExpr(arena, ch);
      if (moIsRule(arena, item, CST_R_PRIMARY) && (moIsTok(arena, cstFirstChild(arena, item), TOK_LBRACE) || moIsTok(arena, cstFirstChild(arena, item), TOK_LBRACK))) {
        let before: i32 = cntBox[0];
        let subArr: ptr<ExprId> = scratchAlloc((maxElems - before) * 4) as ptr<ExprId>;
        let sCnt: i32 = moEvalArrayExpr(st, pathId, env, item, subArr, maxElems - before, 0 as ptr<i32>, 0 as ptr<i32>);
        if (sCnt > 0) {
          for (let j: i32 = 0; j < sCnt; j += 1) {
            outExprs[cntBox[0]] = subArr[j];
            cntBox[0] += 1;
          }
          cols = sCnt;
          rows += 1;
          ch = cstNextSibling(arena, ch);
          continue;
        }
      }
      outExprs[cntBox[0]] = moLowerExpr(st, pathId, env, item);
      cntBox[0] += 1;
      rows += 1;
    }
    ch = cstNextSibling(arena, ch);
  }
  if ((outRowsBox as usize) != 0) outRowsBox[0] = rows;
  if ((outColsBox as usize) != 0) outColsBox[0] = cols if cols > 0 else 1;
}

export function moProbeScalarizedShapeVars(
  st: MoFlattenerState,
  pathId: PathId,
  bp: usize,
  bl: i32,
  outVars: ptr<VarId>,
  maxVars: i32,
  outRowsBox: ptr<i32>,
  outColsBox: ptr<i32>
): i32 {
  let cnt: i32 = 0;
  let idx: i32 = 1;
  while (cnt < maxVars && idx <= 4096) {
    let sb: StdBuf = stdBufNew(bl + 16) as StdBuf;
    stdBufSlice(sb as usize, bp, bl);
    stdBufByte(sb as usize, 91);
    stdBufI32(sb as usize, idx);
    stdBufByte(sb as usize, 93);
    let vid: VarId = moResolveVarId(st, pathId, stdBufDataPtr(sb as usize), stdBufLen(sb as usize));
    if (vid < 0) break;
    outVars[cnt] = vid;
    cnt += 1;
    idx += 1;
  }
  if (cnt > 0) {
    if ((outRowsBox as usize) != 0) outRowsBox[0] = cnt;
    if ((outColsBox as usize) != 0) outColsBox[0] = 1;
    return cnt;
  }
  let r: i32 = 1;
  let cols: i32 = 0;
  while (cnt < maxVars && r <= 256) {
    let c: i32 = 1;
    while (cnt < maxVars && c <= 256) {
      let sb: StdBuf = stdBufNew(bl + 24) as StdBuf;
      stdBufSlice(sb as usize, bp, bl);
      stdBufByte(sb as usize, 91);
      stdBufI32(sb as usize, r);
      stdBufByte(sb as usize, 44);
      stdBufI32(sb as usize, c);
      stdBufByte(sb as usize, 93);
      let vid: VarId = moResolveVarId(st, pathId, stdBufDataPtr(sb as usize), stdBufLen(sb as usize));
      if (vid < 0) break;
      outVars[cnt] = vid;
      cnt += 1;
      c += 1;
    }
    if (c == 1) break;
    cols = c - 1;
    r += 1;
  }
  if ((outRowsBox as usize) != 0) outRowsBox[0] = r - 1;
  if ((outColsBox as usize) != 0) outColsBox[0] = cols if cols > 0 else 1;
  return cnt;
}

// Helper: apply one binary op between array/scalar operands into `outExprs`
function combineArrayBinOp(
  st: MoFlattenerState,
  opK: TokKind,
  lArr: ptr<ExprId>,
  lCnt: i32,
  lRows: i32,
  lCols: i32,
  lScalarCst: CstId,
  rArr: ptr<ExprId>,
  rCnt: i32,
  rRows: i32,
  rCols: i32,
  rScalarCst: CstId,
  pathId: PathId,
  env: ModEnv,
  outExprs: ptr<ExprId>,
  maxElems: i32,
  outRowsBox: ptr<i32>,
  outColsBox: ptr<i32>
): i32 {
  if (lCnt <= 0 && rCnt <= 0) return -1;
  let daePtr: usize = st.dae as usize;
  let op: i32 = tokToDbOp(opK);
  if (op == DB_OP_MUL && lCnt > 0 && rCnt > 0 && opK != GLR_OP_DOT_STAR) {
    let rowsA: i32 = lRows if lRows > 0 else lCnt;
    let colsA: i32 = lCols if lCols > 0 else 1;
    let rowsB: i32 = rRows if rRows > 0 else rCnt;
    let colsB: i32 = rCols if rCols > 0 else 1;
    if (colsA == 1 && colsB == 1 && rowsA == rowsB) {
      let acc: ExprId = dbExprBin(daePtr, DB_OP_MUL, lArr[0], rArr[0]);
      for (let i: i32 = 1; i < rowsA; i += 1) {
        acc = dbExprBin(daePtr, DB_OP_ADD, acc, dbExprBin(daePtr, DB_OP_MUL, lArr[i], rArr[i]));
      }
      outExprs[0] = acc;
      if ((outRowsBox as usize) != 0) outRowsBox[0] = 1;
      if ((outColsBox as usize) != 0) outColsBox[0] = 1;
      return 1;
    }
    if (colsA == rowsB) {
      let outIdx: i32 = 0;
      for (let i: i32 = 0; i < rowsA && outIdx < maxElems; i += 1) {
        for (let j: i32 = 0; j < colsB && outIdx < maxElems; j += 1) {
          let acc: ExprId = dbExprBin(daePtr, DB_OP_MUL, lArr[i * colsA], rArr[j]);
          for (let kk: i32 = 1; kk < colsA; kk += 1) {
            acc = dbExprBin(daePtr, DB_OP_ADD, acc, dbExprBin(daePtr, DB_OP_MUL, lArr[i * colsA + kk], rArr[kk * colsB + j]));
          }
          outExprs[outIdx] = acc;
          outIdx += 1;
        }
      }
      if ((outRowsBox as usize) != 0) outRowsBox[0] = rowsA;
      if ((outColsBox as usize) != 0) outColsBox[0] = colsB;
      return outIdx;
    }
  }
  if (lCnt > 0 && rCnt > 0) {
    let n: i32 = lCnt if lCnt < rCnt else rCnt;
    for (let i: i32 = 0; i < n; i += 1) outExprs[i] = dbExprBin(daePtr, op, lArr[i], rArr[i]);
    if ((outRowsBox as usize) != 0) outRowsBox[0] = lRows;
    if ((outColsBox as usize) != 0) outColsBox[0] = lCols;
    return n;
  }
  if (lCnt > 0) {
    let sc: ExprId = moLowerExpr(st, pathId, env, rScalarCst);
    for (let i: i32 = 0; i < lCnt; i += 1) outExprs[i] = dbExprBin(daePtr, op, lArr[i], sc);
    if ((outRowsBox as usize) != 0) outRowsBox[0] = lRows;
    if ((outColsBox as usize) != 0) outColsBox[0] = lCols;
    return lCnt;
  }
  let sc: ExprId = moLowerExpr(st, pathId, env, lScalarCst);
  for (let i: i32 = 0; i < rCnt; i += 1) outExprs[i] = dbExprBin(daePtr, op, sc, rArr[i]);
  if ((outRowsBox as usize) != 0) outRowsBox[0] = rRows;
  if ((outColsBox as usize) != 0) outColsBox[0] = rCols;
  return rCnt;
}

// Unified array & matrix expression evaluator (literals, comprehensions, slices, array ctors, algebra).
export function moEvalArrayExpr(
  st: MoFlattenerState,
  pathId: PathId,
  env: ModEnv,
  rawNodeId: CstId,
  outExprs: ptr<ExprId>,
  maxElems: i32,
  outRowsBox: ptr<i32>,
  outColsBox: ptr<i32>
): i32 {
  let mark: usize = scratchMark();
  defer scratchReset(mark);
  let arena: CstArena = st.arena;
  let daePtr: usize = st.dae as usize;
  let nodeId: CstId = moUnwrapExpr(arena, rawNodeId);
  if (nodeId < 0) return -1;

  if (moIsRule(arena, nodeId, CST_R_PRIMARY)) {
    let fc: CstId = cstFirstChild(arena, nodeId);
    // Matrix [...]
    if (moIsTok(arena, fc, TOK_LBRACK)) {
      let mr: CstId = moFindChildRule(arena, nodeId, CST_R_MATRIX_ROWS);
      if (mr < 0) {
        if ((outRowsBox as usize) != 0) outRowsBox[0] = 0;
        if ((outColsBox as usize) != 0) outColsBox[0] = 1;
        return 0;
      }
      let rowCnt: i32 = 0;
      let cols: i32 = 1;
      let cnt: i32 = 0;
      let rc: CstId = cstFirstChild(arena, mr);
      while (rc >= 0 && cnt < maxElems) {
        if (moIsRule(arena, rc, CST_R_EXPRESSION_LIST)) {
          let before: i32 = cnt;
          let ec: CstId = cstFirstChild(arena, rc);
          while (ec >= 0 && cnt < maxElems) {
            if (moIsRule(arena, ec, CST_R_EXPRESSION)) {
              outExprs[cnt] = moLowerExpr(st, pathId, env, ec);
              cnt += 1;
            }
            ec = cstNextSibling(arena, ec);
          }
          cols = cnt - before;
          rowCnt += 1;
        }
        rc = cstNextSibling(arena, rc);
      }
      if ((outRowsBox as usize) != 0) outRowsBox[0] = cnt if rowCnt == 1 else rowCnt;
      if ((outColsBox as usize) != 0) outColsBox[0] = 1 if rowCnt == 1 else (cols if cols > 0 else 1);
      return cnt;
    }

    // Brace array {...} or comprehension {expr for i in ...}
    if (moIsTok(arena, fc, TOK_LBRACE)) {
      let aa: CstId = moFindChildRule(arena, nodeId, CST_R_ARRAY_ARGUMENTS);
      if (aa < 0) {
        if ((outRowsBox as usize) != 0) outRowsBox[0] = 0;
        if ((outColsBox as usize) != 0) outColsBox[0] = 1;
        return 0;
      }
      if (moHasChildTok(arena, aa, TOK_KW_FOR)) {
        let bodyExprCst: CstId = moFindChildRule(arena, aa, CST_R_EXPRESSION);
        let fis: CstId = moFindChildRule(arena, aa, CST_R_FOR_INDICES);
        let idxN: CstId = moFindChildRule(arena, fis, CST_R_FOR_INDEX) if fis >= 0 else CST_NONE;
        if (bodyExprCst < 0 || idxN < 0) return -1;
        let loopIdentN: CstId = cstField_name(arena as usize, idxN);
        if (loopIdentN < 0) loopIdentN = moFindChildTok(arena, idxN, LEX_IDENT);
        if (loopIdentN < 0) return -1;
        let loopNameId: NameId = moIntern(st, cstTextPtr(arena, loopIdentN), cstTextLen(arena, loopIdentN));
        let rangeRaw: CstId = moFindChildRule(arena, idxN, CST_R_EXPRESSION);
        let startV: i32 = 1;
        let stepV: i32 = 1;
        let stopV: i32 = 0;
        if (rangeRaw >= 0) {
          let rU: CstId = moUnwrapExpr(arena, rangeRaw);
          if (moIsRule(arena, rU, CST_R_SIMPLE_EXPRESSION)) {
            let r0: CstId = CST_NONE;
            let r1: CstId = CST_NONE;
            let r2: CstId = CST_NONE;
            let rScan: CstId = cstFirstChild(arena, rU);
            while (rScan >= 0) {
              if (moIsRule(arena, rScan, CST_R_LOGICAL_EXPR)) {
                if (r0 < 0) r0 = rScan;
                else if (r1 < 0) r1 = rScan;
                else if (r2 < 0) r2 = rScan;
              }
              rScan = cstNextSibling(arena, rScan);
            }
            startV = moEvalExpr(st.dae, moLowerExpr(st, pathId, env, r0), st.evalOkBox) as i32;
            if (r2 >= 0) {
              stepV = moEvalExpr(st.dae, moLowerExpr(st, pathId, env, r1), st.evalOkBox) as i32;
              stopV = moEvalExpr(st.dae, moLowerExpr(st, pathId, env, r2), st.evalOkBox) as i32;
            } else if (r1 >= 0) {
              stopV = moEvalExpr(st.dae, moLowerExpr(st, pathId, env, r1), st.evalOkBox) as i32;
            } else {
              stopV = startV;
            }
          } else {
            let eCnt: i32 = moEnumLiteralCount(st, env, rU);
            if (eCnt > 0) {
              startV = 1;
              stepV = 1;
              stopV = eCnt;
            }
          }
        }
        let cnt: i32 = 0;
        let cur: i32 = startV;
        while ((stepV > 0 && cur <= stopV) || (stepV < 0 && cur >= stopV)) {
          if (cnt >= maxElems) break;
          moSetLoopVar(st, loopNameId, cur, true);
          outExprs[cnt] = moLowerExpr(st, pathId, env, bodyExprCst);
          cnt += 1;
          cur += stepV;
        }
        moSetLoopVar(st, loopNameId, 0, false);
        if ((outRowsBox as usize) != 0) outRowsBox[0] = cnt;
        if ((outColsBox as usize) != 0) outColsBox[0] = 1;
        return cnt;
      }
      let cBox: ptr<i32> = scratchAlloc(4) as ptr<i32>;
      collectBraceArray(st, pathId, env, aa, outExprs, maxElems, cBox, outRowsBox, outColsBox);
      return cBox[0];
    }
  }

  // Slice / Component reference
  if (moIsRule(arena, nodeId, CST_R_COMPONENT_REFERENCE) ||
      (moIsRule(arena, nodeId, CST_R_PRIMARY) && moIsTok(arena, cstFirstChild(arena, nodeId), TOK_LPAREN) && moFindChildRule(arena, nodeId, CST_R_ARRAY_SUBSCRIPTS) >= 0)) {
    let sv: ptr<VarId> = scratchAlloc(maxElems * 4) as ptr<VarId>;
    let sc: i32 = moExpandSliceVars(st, pathId, env, nodeId, sv, maxElems);
    if (sc > 1) {
      for (let i: i32 = 0; i < sc; i += 1) outExprs[i] = dbExprVar(daePtr, sv[i]);
      if ((outRowsBox as usize) != 0) outRowsBox[0] = sc;
      if ((outColsBox as usize) != 0) outColsBox[0] = 1;
      return sc;
    }
    let rb: StdBuf = stdBufNew(64) as StdBuf;
    if (moBuildRefBuf(st, pathId, env, nodeId, rb)) {
      let pv: ptr<VarId> = scratchAlloc(maxElems * 4) as ptr<VarId>;
      let pc: i32 = moProbeScalarizedShapeVars(st, pathId, stdBufDataPtr(rb as usize), stdBufLen(rb as usize), pv, maxElems, outRowsBox, outColsBox);
      if (pc > 0) {
        for (let i: i32 = 0; i < pc; i += 1) outExprs[i] = dbExprVar(daePtr, pv[i]);
        return pc;
      }
    }
    return -1;
  }

  if (moIsRule(arena, nodeId, CST_R_NAME) || moIsRule(arena, nodeId, CST_R_CLASS_IDENT) || moIsTok(arena, nodeId, LEX_IDENT)) {
    let pv: ptr<VarId> = scratchAlloc(maxElems * 4) as ptr<VarId>;
    let pc: i32 = moProbeScalarizedShapeVars(st, pathId, cstTextPtr(arena, nodeId), cstTextLen(arena, nodeId), pv, maxElems, outRowsBox, outColsBox);
    if (pc > 0) {
      for (let i: i32 = 0; i < pc; i += 1) outExprs[i] = dbExprVar(daePtr, pv[i]);
      return pc;
    }
    return -1;
  }

  if (moIsRule(arena, nodeId, CST_R_ARITHMETIC_EXPR) || moIsRule(arena, nodeId, CST_R_TERM) || moIsRule(arena, nodeId, CST_R_FACTOR) ||
      moIsRule(arena, nodeId, CST_R_RELATION) || moIsRule(arena, nodeId, CST_R_LOGICAL_TERM) || moIsRule(arena, nodeId, CST_R_LOGICAL_EXPR)) {
    let items: ptr<CstId> = scratchAlloc(64 * 4) as ptr<CstId>;
    let cnt: i32 = 0;
    let ch: CstId = cstFirstChild(arena, nodeId);
    while (ch >= 0 && cnt < 64) {
      items[cnt] = ch;
      cnt += 1;
      ch = cstNextSibling(arena, ch);
    }
    if (cnt <= 0) return -1;

    let accArr: ptr<ExprId> = scratchAlloc(maxElems * 4) as ptr<ExprId>;
    let accR: ptr<i32> = scratchAlloc(4) as ptr<i32>;
    let accC: ptr<i32> = scratchAlloc(4) as ptr<i32>;
    let idx: i32 = 0;
    let accCnt: i32 = -1;
    let accScalarCst: CstId = items[0];

    if (moIsRule(arena, nodeId, CST_R_ARITHMETIC_EXPR) && cnt >= 2 && moIsRule(arena, items[0], CST_R_ADD_OP)) {
      let uop: TokKind = moFirstLeafKind(arena, items[0]);
      accScalarCst = items[1];
      accCnt = moEvalArrayExpr(st, pathId, env, items[1], accArr, maxElems, accR, accC);
      if (accCnt > 0 && uop == TOK_MINUS) {
        for (let i: i32 = 0; i < accCnt; i += 1) accArr[i] = dbExprNeg(daePtr, accArr[i]);
      }
      if (cnt == 2) {
        if (accCnt > 0) {
          for (let i: i32 = 0; i < accCnt; i += 1) outExprs[i] = accArr[i];
          if ((outRowsBox as usize) != 0) outRowsBox[0] = accR[0];
          if ((outColsBox as usize) != 0) outColsBox[0] = accC[0];
        }
        return accCnt;
      }
      idx = 2;
    } else {
      accCnt = moEvalArrayExpr(st, pathId, env, items[0], accArr, maxElems, accR, accC);
      idx = 1;
    }

    let rArr: ptr<ExprId> = scratchAlloc(maxElems * 4) as ptr<ExprId>;
    let rR: ptr<i32> = scratchAlloc(4) as ptr<i32>;
    let rC: ptr<i32> = scratchAlloc(4) as ptr<i32>;
    let tmpOut: ptr<ExprId> = scratchAlloc(maxElems * 4) as ptr<ExprId>;
    while (idx + 1 < cnt) {
      let opK: TokKind = moFirstLeafKind(arena, items[idx]);
      let rhsNode: CstId = items[idx + 1];
      let rCnt: i32 = moEvalArrayExpr(st, pathId, env, rhsNode, rArr, maxElems, rR, rC);
      let nextCnt: i32 = combineArrayBinOp(
        st, opK, accArr, accCnt, accR[0], accC[0], accScalarCst,
        rArr, rCnt, rR[0], rC[0], rhsNode, pathId, env, tmpOut, maxElems, accR, accC
      );
      if (nextCnt <= 0) return -1;
      for (let i: i32 = 0; i < nextCnt; i += 1) accArr[i] = tmpOut[i];
      accCnt = nextCnt;
      idx += 2;
    }
    if (accCnt > 0) {
      for (let i: i32 = 0; i < accCnt; i += 1) outExprs[i] = accArr[i];
      if ((outRowsBox as usize) != 0) outRowsBox[0] = accR[0];
      if ((outColsBox as usize) != 0) outColsBox[0] = accC[0];
    }
    return accCnt;
  }

  let ci: CallInfo = moCallExtract(arena, nodeId);
  if (ci.isCall) {
    let cp: usize = cstTextPtr(arena, ci.callee);
    let cl: i32 = cstTextLen(arena, ci.callee);

    if (moLookupClassWithRedecl(st, st.curScopeClassId, env, cp, cl) < 0) {
      let impPBox: ptr<usize> = scratchAlloc(8) as ptr<usize>;
      let impLBox: ptr<i32> = scratchAlloc(4) as ptr<i32>;
      if (moResolveImportAliasSlice(st.tbl, st.curScopeClassId, cp, cl, impPBox, impLBox)) {
        cp = impPBox[0];
        cl = impLBox[0];
      }
    }
    let aVals: ptr<CstId> = scratchAlloc(16 * 4) as ptr<CstId>;
    let aNames: ptr<CstId> = scratchAlloc(16 * 4) as ptr<CstId>;
    let ac: i32 = moCollectCallArgs(arena, ci.argCont, aVals, aNames, 16) if ci.hasArgs() else 0;
    if (ac > 0) {
      let arg0: CstId = aVals[0];
      if (stdSliceEq(cp, cl, "identity" as usize, 8)) {
        let n: i32 = moEvalExpr(st.dae, moLowerExpr(st, pathId, env, arg0), st.evalOkBox) as i32;
        if (st.evalOkBox[0] != 0 && n > 0 && n * n <= maxElems) {
          let zE: ExprId = dbExprReal(daePtr, 0.0);
          let oE: ExprId = dbExprReal(daePtr, 1.0);
          for (let r: i32 = 0; r < n; r += 1) {
            for (let c: i32 = 0; c < n; c += 1) outExprs[r * n + c] = oE if r == c else zE;
          }
          if ((outRowsBox as usize) != 0) outRowsBox[0] = n;
          if ((outColsBox as usize) != 0) outColsBox[0] = n;
          return n * n;
        }
      }
      if (stdSliceEq(cp, cl, "diagonal" as usize, 8)) {
        let vArr: ptr<ExprId> = scratchAlloc(maxElems * 4) as ptr<ExprId>;
        let n: i32 = moEvalArrayExpr(st, pathId, env, arg0, vArr, maxElems, 0 as ptr<i32>, 0 as ptr<i32>);
        if (n > 0 && n * n <= maxElems) {
          let zE: ExprId = dbExprReal(daePtr, 0.0);
          for (let r: i32 = 0; r < n; r += 1) {
            for (let c: i32 = 0; c < n; c += 1) outExprs[r * n + c] = vArr[r] if r == c else zE;
          }
          if ((outRowsBox as usize) != 0) outRowsBox[0] = n;
          if ((outColsBox as usize) != 0) outColsBox[0] = n;
          return n * n;
        }
      }
      if (stdSliceEq(cp, cl, "transpose" as usize, 9)) {
        let aArr: ptr<ExprId> = scratchAlloc(maxElems * 4) as ptr<ExprId>;
        let aR: ptr<i32> = scratchAlloc(4) as ptr<i32>;
        let aC: ptr<i32> = scratchAlloc(4) as ptr<i32>;
        let cnt: i32 = moEvalArrayExpr(st, pathId, env, arg0, aArr, maxElems, aR, aC);
        if (cnt > 0) {
          let rA: i32 = aR[0] if aR[0] > 0 else cnt;
          let cA: i32 = aC[0] if aC[0] > 0 else 1;
          for (let r: i32 = 0; r < rA; r += 1) {
            for (let c: i32 = 0; c < cA; c += 1) outExprs[c * rA + r] = aArr[r * cA + c];
          }
          if ((outRowsBox as usize) != 0) outRowsBox[0] = cA;
          if ((outColsBox as usize) != 0) outColsBox[0] = rA;
          return cnt;
        }
      }
      if (stdSliceEq(cp, cl, "vector" as usize, 6) || stdSliceEq(cp, cl, "noClock" as usize, 7)) {
        let cnt: i32 = moEvalArrayExpr(st, pathId, env, arg0, outExprs, maxElems, 0 as ptr<i32>, 0 as ptr<i32>);
        if (cnt > 0) {
          if ((outRowsBox as usize) != 0) outRowsBox[0] = cnt;
          if ((outColsBox as usize) != 0) outColsBox[0] = 1;
          return cnt;
        }
      }
      if (stdSliceEq(cp, cl, "cross" as usize, 5) && ac >= 2 && maxElems >= 3) {
        let aArr: ptr<ExprId> = scratchAlloc(16) as ptr<ExprId>;
        let bArr: ptr<ExprId> = scratchAlloc(16) as ptr<ExprId>;
        let ca: i32 = moEvalArrayExpr(st, pathId, env, aVals[0], aArr, 4, 0 as ptr<i32>, 0 as ptr<i32>);
        let cb: i32 = moEvalArrayExpr(st, pathId, env, aVals[1], bArr, 4, 0 as ptr<i32>, 0 as ptr<i32>);
        if (ca == 3 && cb == 3) {
          outExprs[0] = dbExprBin(daePtr, DB_OP_SUB, dbExprBin(daePtr, DB_OP_MUL, aArr[1], bArr[2]), dbExprBin(daePtr, DB_OP_MUL, aArr[2], bArr[1]));
          outExprs[1] = dbExprBin(daePtr, DB_OP_SUB, dbExprBin(daePtr, DB_OP_MUL, aArr[2], bArr[0]), dbExprBin(daePtr, DB_OP_MUL, aArr[0], bArr[2]));
          outExprs[2] = dbExprBin(daePtr, DB_OP_SUB, dbExprBin(daePtr, DB_OP_MUL, aArr[0], bArr[1]), dbExprBin(daePtr, DB_OP_MUL, aArr[1], bArr[0]));
          if ((outRowsBox as usize) != 0) outRowsBox[0] = 3;
          if ((outColsBox as usize) != 0) outColsBox[0] = 1;
          return 3;
        }
      }
      if (stdSliceEq(cp, cl, "cat" as usize, 3) && ac >= 3) {
        let aArr: ptr<ExprId> = scratchAlloc(maxElems * 4) as ptr<ExprId>;
        let ca: i32 = moEvalArrayExpr(st, pathId, env, aVals[1], aArr, maxElems, 0 as ptr<i32>, 0 as ptr<i32>);
        let bArr: ptr<ExprId> = scratchAlloc(maxElems * 4) as ptr<ExprId>;
        let cb: i32 = moEvalArrayExpr(st, pathId, env, aVals[2], bArr, maxElems, 0 as ptr<i32>, 0 as ptr<i32>);
        if (ca > 0 && cb > 0) {
          let outN: i32 = 0;
          for (let i: i32 = 0; i < ca && outN < maxElems; i += 1) { outExprs[outN] = aArr[i]; outN += 1; }
          for (let i: i32 = 0; i < cb && outN < maxElems; i += 1) { outExprs[outN] = bArr[i]; outN += 1; }
          if ((outRowsBox as usize) != 0) outRowsBox[0] = outN;
          if ((outColsBox as usize) != 0) outColsBox[0] = 1;
          return outN;
        }
      }
      let cc: i32 = moEvalArrayCtorElems(st, pathId, env, nodeId, outExprs, maxElems);
      if (cc > 0) {
        if ((outRowsBox as usize) != 0) outRowsBox[0] = cc;
        if ((outColsBox as usize) != 0) outColsBox[0] = 1;
        return cc;
      }
      if (ac == 1) {
        let subArr: ptr<ExprId> = scratchAlloc(maxElems * 4) as ptr<ExprId>;
        let sR: ptr<i32> = scratchAlloc(4) as ptr<i32>;
        let sC: ptr<i32> = scratchAlloc(4) as ptr<i32>;
        let sCnt: i32 = moEvalArrayExpr(st, pathId, env, arg0, subArr, maxElems, sR, sC);
        if (sCnt > 0) {
          let matchedAny: bool = false;
          for (let i: i32 = 0; i < sCnt; i += 1) {
            let callE: ExprId = lowerBuiltinMathByName(st.dae, cp, cl, subArr[i], EXPR_NONE);
            if (callE < 0) break;
            outExprs[i] = callE;
            matchedAny = true;
          }
          if (matchedAny) {
            if ((outRowsBox as usize) != 0) outRowsBox[0] = sR[0];
            if ((outColsBox as usize) != 0) outColsBox[0] = sC[0];
            return sCnt;
          }
        }
      }
    }
  }

  if (moIsRule(arena, nodeId, CST_R_IF_EXPRESSION)) {
    let condN: CstId = moFindChildRule(arena, nodeId, CST_R_EXPRESSION);
    let thenN: CstId = CST_NONE;
    let elseN: CstId = CST_NONE;
    let ec: CstId = cstFirstChild(arena, nodeId);
    while (ec >= 0) {
      if (moIsRule(arena, ec, CST_R_EXPRESSION) && ec != condN) {
        if (thenN < 0) thenN = ec;
        else elseN = ec;
      }
      ec = cstNextSibling(arena, ec);
    }
    if (condN >= 0 && thenN >= 0 && elseN >= 0) {
      let cE: ExprId = moLowerExpr(st, pathId, env, condN);
      let cv: f64 = moEvalExpr(st.dae, cE, st.evalOkBox);
      if (st.evalOkBox[0] != 0) {
        return moEvalArrayExpr(st, pathId, env, thenN if cv != 0.0 else elseN, outExprs, maxElems, outRowsBox, outColsBox);
      }
      let tArr: ptr<ExprId> = scratchAlloc(maxElems * 4) as ptr<ExprId>;
      let eArr: ptr<ExprId> = scratchAlloc(maxElems * 4) as ptr<ExprId>;
      let tR: ptr<i32> = scratchAlloc(4) as ptr<i32>;
      let tC: ptr<i32> = scratchAlloc(4) as ptr<i32>;
      let eR: ptr<i32> = scratchAlloc(4) as ptr<i32>;
      let eC: ptr<i32> = scratchAlloc(4) as ptr<i32>;
      let tCnt: i32 = moEvalArrayExpr(st, pathId, env, thenN, tArr, maxElems, tR, tC);
      let eCnt: i32 = moEvalArrayExpr(st, pathId, env, elseN, eArr, maxElems, eR, eC);
      if (tCnt > 0 && eCnt > 0) {
        let tNdim: i32 = inferArrayNdim(st, pathId, env, thenN, tC[0]);
        let eNdim: i32 = inferArrayNdim(st, pathId, env, elseN, eC[0]);
        if (tNdim != eNdim || tR[0] != eR[0] || (tNdim >= 2 && tC[0] != eC[0])) {
          diagBufEmit(st.dae.diagBufPtr, 3001, cstStart(arena, nodeId), cstEnd(arena, nodeId), "Type mismatch in if-expression." as usize, 31);
          return -1;
        }
        for (let i: i32 = 0; i < tCnt; i += 1) {
          outExprs[i] = dbExprIf(daePtr, cE, tArr[i], eArr[i]);
        }
        if ((outRowsBox as usize) != 0) outRowsBox[0] = tR[0];
        if ((outColsBox as usize) != 0) outColsBox[0] = tC[0];
        return tCnt;
      }
    }
  }
  return -1;
}

function inferArrayNdim(st: MoFlattenerState, pathId: PathId, env: ModEnv, rawNId: CstId, colsVal: i32): i32 {
  let arena: CstArena = st.arena;
  let nId: CstId = moUnwrapExpr(arena, rawNId);
  if (moIsRule(arena, nId, CST_R_PRIMARY)) {
    let fc: CstId = cstFirstChild(arena, nId);
    if (moIsTok(arena, fc, TOK_LBRACK)) {
      let mr: CstId = moFindChildRule(arena, nId, CST_R_MATRIX_ROWS);
      if (mr >= 0) {
        let rowCnt: i32 = 0;
        let rc: CstId = cstFirstChild(arena, mr);
        while (rc >= 0) {
          if (moIsRule(arena, rc, CST_R_EXPRESSION_LIST)) rowCnt += 1;
          rc = cstNextSibling(arena, rc);
        }
        if (rowCnt >= 2) return 2;
      }
      return 1;
    }
    if (moIsTok(arena, fc, TOK_LBRACE)) {
      let aa: CstId = moFindChildRule(arena, nId, CST_R_ARRAY_ARGUMENTS);
      if (aa >= 0) {
        let firstE: CstId = moFindChildRule(arena, aa, CST_R_EXPRESSION);
        if (firstE >= 0) {
          let u: CstId = moUnwrapExpr(arena, firstE);
          if (moIsRule(arena, u, CST_R_PRIMARY) && (moIsTok(arena, cstFirstChild(arena, u), TOK_LBRACE) || moIsTok(arena, cstFirstChild(arena, u), TOK_LBRACK))) {
            return 2;
          }
        }
      }
      return 1;
    }
  }
  if (moIsRule(arena, nId, CST_R_COMPONENT_REFERENCE) || moIsRule(arena, nId, CST_R_NAME) || moIsTok(arena, nId, LEX_IDENT)) {
    let rb: StdBuf = stdBufNew(64) as StdBuf;
    if (moBuildRefBuf(st, pathId, env, nId, rb)) {
      let bl: i32 = stdBufLen(rb as usize);
      let sb: StdBuf = stdBufNew(bl + 8) as StdBuf;
      stdBufSlice(sb as usize, stdBufDataPtr(rb as usize), bl);
      stdBufStr(sb as usize, "[1]" as ptr<u8>);
      if (moResolveVarId(st, pathId, stdBufDataPtr(sb as usize), stdBufLen(sb as usize)) >= 0) return 1;
      let sb2: StdBuf = stdBufNew(bl + 12) as StdBuf;
      stdBufSlice(sb2 as usize, stdBufDataPtr(rb as usize), bl);
      stdBufStr(sb2 as usize, "[1,1]" as ptr<u8>);
      if (moResolveVarId(st, pathId, stdBufDataPtr(sb2 as usize), stdBufLen(sb2 as usize)) >= 0) return 2;
    }
  }
  return 2 if colsVal > 1 else 1;
}

function appendSubscriptsToRefBuf(
  st: MoFlattenerState,
  pathId: PathId,
  env: ModEnv,
  subsId: CstId,
  outBuf: StdBuf
): bool {
  let arena: CstArena = st.arena;
  stdBufByte(outBuf as usize, 91); // '['
  let sub: CstId = cstFirstChild(arena, subsId);
  let first: bool = true;
  while (sub >= 0) {
    if (moIsRule(arena, sub, CST_R_SUBSCRIPT)) {
      let sub0: CstId = cstFirstChild(arena, sub);
      if (moIsTok(arena, sub0, TOK_COLON)) return false;
      let u: CstId = moUnwrapExpr(arena, sub);
      if (moIsRule(arena, u, CST_R_SIMPLE_EXPRESSION)) return false;
      let idxE: ExprId = moLowerExpr(st, pathId, env, sub);
      let idxVal: i32 = moEvalExpr(st.dae, idxE, st.evalOkBox) as i32;
      if (st.evalOkBox[0] == 0) return false;
      if (!first) stdBufByte(outBuf as usize, 44); // ','
      stdBufI32(outBuf as usize, idxVal);
      first = false;
    }
    sub = cstNextSibling(arena, sub);
  }
  stdBufByte(outBuf as usize, 93); // ']'
  return true;
}

export function moBuildRefBuf(
  st: MoFlattenerState,
  pathId: PathId,
  env: ModEnv,
  rawNodeId: CstId,
  outBuf: StdBuf
): bool {
  let arena: CstArena = st.arena;
  let nodeId: CstId = moUnwrapExpr(arena, rawNodeId);
  if (nodeId < 0) return false;

  if (moIsTok(arena, nodeId, LEX_IDENT) || moIsRule(arena, nodeId, CST_R_NAME) || moIsRule(arena, nodeId, CST_R_CLASS_IDENT)) {
    stdBufSlice(outBuf as usize, cstTextPtr(arena, nodeId), cstTextLen(arena, nodeId));
    return true;
  }

  if (moIsRule(arena, nodeId, CST_R_COMPONENT_REFERENCE)) {
    let ch: CstId = cstFirstChild(arena, nodeId);
    let anySeg: bool = false;
    while (ch >= 0) {
      if (moIsTok(arena, ch, TOK_DOT) && !anySeg) {
        stdBufByte(outBuf as usize, 46);
      } else if (moIsRule(arena, ch, CST_R_COMP_REF_SEG)) {
        if (anySeg) stdBufByte(outBuf as usize, 46);
        anySeg = true;
        let cid: CstId = moFindChildRule(arena, ch, CST_R_CLASS_IDENT);
        if (cid < 0) return false;
        stdBufSlice(outBuf as usize, cstTextPtr(arena, cid), cstTextLen(arena, cid));
        let subs: CstId = moFindChildRule(arena, ch, CST_R_ARRAY_SUBSCRIPTS);
        if (subs >= 0 && !appendSubscriptsToRefBuf(st, pathId, env, subs, outBuf)) return false;
      }
      ch = cstNextSibling(arena, ch);
    }
    return anySeg;
  }

  if (moIsRule(arena, nodeId, CST_R_PRIMARY) && moIsTok(arena, cstFirstChild(arena, nodeId), TOK_LPAREN)) {
    let oel: CstId = moFindChildRule(arena, nodeId, CST_R_OUTPUT_EXPRESSION_LIST);
    let subs: CstId = moFindChildRule(arena, nodeId, CST_R_ARRAY_SUBSCRIPTS);
    let memTok: CstId = moFindChildTok(arena, nodeId, LEX_IDENT);
    if (oel >= 0 && (subs >= 0 || memTok >= 0)) {
      let optE: CstId = moFindChildRule(arena, oel, CST_R_OPT_EXPR);
      let innerE: CstId = moFindChildRule(arena, optE, CST_R_EXPRESSION) if optE >= 0 else CST_NONE;
      if (innerE < 0 || !moBuildRefBuf(st, pathId, env, innerE, outBuf)) return false;
      if (subs >= 0) return appendSubscriptsToRefBuf(st, pathId, env, subs, outBuf);
      if (memTok >= 0) {
        stdBufByte(outBuf as usize, 46);
        stdBufSlice(outBuf as usize, cstTextPtr(arena, memTok), cstTextLen(arena, memTok));
        return true;
      }
    }
  }
  return false;
}

function enumSliceAxis(
  st: MoFlattenerState,
  pathId: PathId,
  bp: usize,
  bl: i32,
  ndim: i32,
  axis: i32,
  loArr: ptr<i32>,
  hiArr: ptr<i32>,
  curIdx: ptr<i32>,
  outVars: ptr<VarId>,
  maxVars: i32,
  cntBox: ptr<i32>
): void {
  if (cntBox[0] >= maxVars) return;
  if (axis == ndim) {
    let sb: StdBuf = stdBufNew(bl + 32) as StdBuf;
    stdBufSlice(sb as usize, bp, bl);
    stdBufByte(sb as usize, 91);
    for (let i: i32 = 0; i < ndim; i += 1) {
      if (i > 0) stdBufByte(sb as usize, 44);
      stdBufI32(sb as usize, curIdx[i]);
    }
    stdBufByte(sb as usize, 93);
    let vid: VarId = moResolveVarId(st, pathId, stdBufDataPtr(sb as usize), stdBufLen(sb as usize));
    if (vid >= 0) {
      outVars[cntBox[0]] = vid;
      cntBox[0] += 1;
    }
    return;
  }
  let lo: i32 = loArr[axis];
  let hi: i32 = hiArr[axis];
  if (hi < 0) {
    let v: i32 = 1;
    while (cntBox[0] < maxVars && v <= 4096) {
      let prevCnt: i32 = cntBox[0];
      curIdx[axis] = v;
      enumSliceAxis(st, pathId, bp, bl, ndim, axis + 1, loArr, hiArr, curIdx, outVars, maxVars, cntBox);
      if (cntBox[0] == prevCnt) break;
      v += 1;
    }
  } else {
    for (let v: i32 = lo; v <= hi && cntBox[0] < maxVars; v += 1) {
      curIdx[axis] = v;
      enumSliceAxis(st, pathId, bp, bl, ndim, axis + 1, loArr, hiArr, curIdx, outVars, maxVars, cntBox);
    }
  }
}

export function moExpandSliceVars(
  st: MoFlattenerState,
  pathId: PathId,
  env: ModEnv,
  rawSubNodeId: CstId,
  outVars: ptr<VarId>,
  maxVars: i32
): i32 {
  let mark: usize = scratchMark();
  defer scratchReset(mark);
  let arena: CstArena = st.arena;
  let subNodeId: CstId = moUnwrapExpr(arena, rawSubNodeId);
  if (subNodeId < 0) return 0;

  let baseBuf: StdBuf = stdBufNew(64) as StdBuf;
  let dimsN: CstId = CST_NONE;

  if (moIsRule(arena, subNodeId, CST_R_COMPONENT_REFERENCE)) {
    let lastSeg: CstId = CST_NONE;
    let ch: CstId = cstFirstChild(arena, subNodeId);
    while (ch >= 0) {
      if (moIsRule(arena, ch, CST_R_COMP_REF_SEG)) lastSeg = ch;
      ch = cstNextSibling(arena, ch);
    }
    if (lastSeg < 0) return 0;
    dimsN = moFindChildRule(arena, lastSeg, CST_R_ARRAY_SUBSCRIPTS);
    if (dimsN < 0) return 0;

    let anySeg: bool = false;
    ch = cstFirstChild(arena, subNodeId);
    while (ch >= 0) {
      if (moIsTok(arena, ch, TOK_DOT) && !anySeg) stdBufByte(baseBuf as usize, 46);
      else if (moIsRule(arena, ch, CST_R_COMP_REF_SEG)) {
        if (anySeg) stdBufByte(baseBuf as usize, 46);
        anySeg = true;
        let cid: CstId = moFindChildRule(arena, ch, CST_R_CLASS_IDENT);
        if (cid < 0) return 0;
        stdBufSlice(baseBuf as usize, cstTextPtr(arena, cid), cstTextLen(arena, cid));
        if (ch != lastSeg) {
          let segSubs: CstId = moFindChildRule(arena, ch, CST_R_ARRAY_SUBSCRIPTS);
          if (segSubs >= 0 && !appendSubscriptsToRefBuf(st, pathId, env, segSubs, baseBuf)) return 0;
        }
      }
      ch = cstNextSibling(arena, ch);
    }
  } else if (moIsRule(arena, subNodeId, CST_R_PRIMARY) && moIsTok(arena, cstFirstChild(arena, subNodeId), TOK_LPAREN)) {
    dimsN = moFindChildRule(arena, subNodeId, CST_R_ARRAY_SUBSCRIPTS);
    let oel: CstId = moFindChildRule(arena, subNodeId, CST_R_OUTPUT_EXPRESSION_LIST);
    let optE: CstId = moFindChildRule(arena, oel, CST_R_OPT_EXPR) if oel >= 0 else CST_NONE;
    let innerE: CstId = moFindChildRule(arena, optE, CST_R_EXPRESSION) if optE >= 0 else CST_NONE;
    if (dimsN < 0 || innerE < 0 || !moBuildRefBuf(st, pathId, env, innerE, baseBuf)) return 0;
  } else {
    return 0;
  }

  let loArr: ptr<i32> = scratchAlloc(16) as ptr<i32>;
  let hiArr: ptr<i32> = scratchAlloc(16) as ptr<i32>;
  let curIdx: ptr<i32> = scratchAlloc(16) as ptr<i32>;
  let ndim: i32 = 0;
  let dCh: CstId = cstFirstChild(arena, dimsN);
  let daePtr: usize = st.dae as usize;
  while (dCh >= 0 && ndim < 4) {
    if (moIsRule(arena, dCh, CST_R_SUBSCRIPT)) {
      let sub0: CstId = cstFirstChild(arena, dCh);
      if (moIsTok(arena, sub0, TOK_COLON)) {
        loArr[ndim] = 1;
        hiArr[ndim] = -1;
      } else {
        let u: CstId = moUnwrapExpr(arena, dCh);
        if (moIsRule(arena, u, CST_R_SIMPLE_EXPRESSION)) {
          let r0: CstId = CST_NONE;
          let r1: CstId = CST_NONE;
          let r2: CstId = CST_NONE;
          let rScan: CstId = cstFirstChild(arena, u);
          while (rScan >= 0) {
            if (moIsRule(arena, rScan, CST_R_LOGICAL_EXPR)) {
              if (r0 < 0) r0 = rScan;
              else if (r1 < 0) r1 = rScan;
              else if (r2 < 0) r2 = rScan;
            }
            rScan = cstNextSibling(arena, rScan);
          }
          let stopNode: CstId = r2 if r2 >= 0 else r1;
          let v0: i32 = moEvalExpr(st.dae, moLowerExpr(st, pathId, env, r0), st.evalOkBox) as i32;
          let v1: i32 = (moEvalExpr(st.dae, moLowerExpr(st, pathId, env, stopNode), st.evalOkBox) as i32) if stopNode >= 0 else v0;
          loArr[ndim] = v0;
          hiArr[ndim] = v1;
        } else {
          let v: i32 = moEvalExpr(st.dae, moLowerExpr(st, pathId, env, dCh), st.evalOkBox) as i32;
          if (st.evalOkBox[0] == 0) return 0;
          loArr[ndim] = v;
          hiArr[ndim] = v;
        }
      }
      ndim += 1;
    }
    dCh = cstNextSibling(arena, dCh);
  }
  if (ndim == 0) return 0;
  let cntBox: ptr<i32> = scratchAlloc(4) as ptr<i32>;
  cntBox[0] = 0;
  enumSliceAxis(
    st, pathId, stdBufDataPtr(baseBuf as usize), stdBufLen(baseBuf as usize),
    ndim, 0, loArr, hiArr, curIdx, outVars, maxVars, cntBox
  );
  return cntBox[0];
}

export function moEvalArrayCtorElems(
  st: MoFlattenerState,
  pathId: PathId,
  env: ModEnv,
  rawCallNodeId: CstId,
  outExprs: ptr<ExprId>,
  maxElems: i32
): i32 {
  let mark: usize = scratchMark();
  defer scratchReset(mark);
  let arena: CstArena = st.arena;
  let daePtr: usize = st.dae as usize;
  let callNodeId: CstId = moUnwrapExpr(arena, rawCallNodeId);
  let ci: CallInfo = moCallExtract(arena, callNodeId);
  if (!ci.hasArgs()) return -1;
  let aVals: ptr<CstId> = scratchAlloc(16 * 4) as ptr<CstId>;
  let aNames: ptr<CstId> = scratchAlloc(16 * 4) as ptr<CstId>;
  let ac: i32 = moCollectCallArgs(arena, ci.argCont, aVals, aNames, 16);
  if (ac <= 0) return -1;
  let cp: usize = cstTextPtr(arena, ci.callee);
  let cl: i32 = cstTextLen(arena, ci.callee);

  if (stdSliceEq(cp, cl, "zeros" as usize, 5) || stdSliceEq(cp, cl, "ones" as usize, 4)) {
    let valE: ExprId = dbExprReal(daePtr, 1.0 if stdSliceEq(cp, cl, "ones" as usize, 4) else 0.0);
    let total: i32 = 1;
    for (let i: i32 = 0; i < ac; i += 1) {
      let d: i32 = moEvalExpr(st.dae, moLowerExpr(st, pathId, env, aVals[i]), st.evalOkBox) as i32;
      if (st.evalOkBox[0] == 0 || d <= 0) return -1;
      total *= d;
    }
    let cnt: i32 = total if total < maxElems else maxElems;
    for (let i: i32 = 0; i < cnt; i += 1) outExprs[i] = valE;
    return cnt;
  }

  if (stdSliceEq(cp, cl, "fill" as usize, 4) && ac >= 2) {
    let valE: ExprId = moLowerExpr(st, pathId, env, aVals[0]);
    let total: i32 = 1;
    for (let i: i32 = 1; i < ac; i += 1) {
      let d: i32 = moEvalExpr(st.dae, moLowerExpr(st, pathId, env, aVals[i]), st.evalOkBox) as i32;
      if (st.evalOkBox[0] == 0 || d <= 0) return -1;
      total *= d;
    }
    let cnt: i32 = total if total < maxElems else maxElems;
    for (let i: i32 = 0; i < cnt; i += 1) outExprs[i] = valE;
    return cnt;
  }

  if (stdSliceEq(cp, cl, "linspace" as usize, 8) && ac >= 3) {
    let aE: ExprId = moLowerExpr(st, pathId, env, aVals[0]);
    let bE: ExprId = moLowerExpr(st, pathId, env, aVals[1]);
    let n: i32 = moEvalExpr(st.dae, moLowerExpr(st, pathId, env, aVals[2]), st.evalOkBox) as i32;
    if (st.evalOkBox[0] == 0 || n <= 0) return -1;
    let aVal: f64 = moEvalExpr(st.dae, aE, st.evalOkBox);
    let aConst: bool = st.evalOkBox[0] != 0;
    let bVal: f64 = moEvalExpr(st.dae, bE, st.evalOkBox);
    let bConst: bool = st.evalOkBox[0] != 0;
    let cnt: i32 = n if n < maxElems else maxElems;
    for (let i: i32 = 0; i < cnt; i += 1) {
      let frac: f64 = 0.0 if n == 1 else (i as f64) / ((n - 1) as f64);
      if (aConst && bConst) {
        outExprs[i] = dbExprReal(daePtr, aVal + (bVal - aVal) * frac);
      } else {
        let span: ExprId = dbExprBin(daePtr, DB_OP_SUB, bE, aE);
        outExprs[i] = dbExprBin(daePtr, DB_OP_ADD, aE, dbExprBin(daePtr, DB_OP_MUL, span, dbExprReal(daePtr, frac)));
      }
    }
    return cnt;
  }
  return -1;
}

export function moEnumLiteralCount(st: MoFlattenerState, env: ModEnv, rawRangeCstId: CstId): i32 {
  let arena: CstArena = st.arena;
  let rangeCstId: CstId = moUnwrapExpr(arena, rawRangeCstId);
  if (rangeCstId < 0) return -1;
  if (!moIsRule(arena, rangeCstId, CST_R_COMPONENT_REFERENCE) && !moIsRule(arena, rangeCstId, CST_R_NAME) && !moIsTok(arena, rangeCstId, LEX_IDENT)) return -1;
  let clsId: ClassId = moLookupClassWithRedecl(st, st.curScopeClassId, env, cstTextPtr(arena, rangeCstId), cstTextLen(arena, rangeCstId));
  if (clsId < 0) return -1;
  clsId = moResolveClassAlias(st.tbl, clsId);
  let ce: MoClassEntry = moClassEntry(st.tbl, clsId);
  if ((ce as usize) == 0) return -1;
  let spec: CstId = moClassSpec(arena, ce.cstNodeId);
  if (spec >= 0 && moIsRule(arena, spec, CST_R_SHORT_CLASS_SPECIFIER) && moHasChildTok(arena, spec, TOK_KW_ENUMERATION)) {
    let el: CstId = moFindChildRule(arena, spec, CST_R_ENUM_LIST);
    if (el >= 0) {
      let cnt: i32 = 0;
      let lit: CstId = cstFirstChild(arena, el);
      while (lit >= 0) {
        if (moIsRule(arena, lit, CST_R_ENUMERATION_LITERAL)) cnt += 1;
        lit = cstNextSibling(arena, lit);
      }
      return cnt;
    }
  }
  return -1;
}

function collectRecordLeafFieldsRec(
  st: MoFlattenerState,
  recClsId: ClassId,
  prefixBuf: StdBuf,
  outNameIds: ptr<NameId>,
  outCompCsts: ptr<CstId>,
  outFieldClsIds: ptr<ClassId>,
  maxFields: i32,
  cntBox: ptr<i32>,
  depth: i32
): void {
  if (depth > 6 || recClsId < 0 || cntBox[0] >= maxFields) return;
  let mark: usize = scratchMark();
  defer scratchReset(mark);
  let arena: CstArena = st.arena;
  let rc: ClassId = moResolveClassAlias(st.tbl, recClsId);
  let ce: MoClassEntry = moClassEntry(st.tbl, rc);
  if ((ce as usize) == 0) return;

  let sec: ClassSections = moCollectClassSections(arena, ce.cstNodeId, 16);

  // Extends first
  for (let li: i32 = 0; li < sec.elCount; li += 1) {
    let ch: CstId = cstFirstChild(arena, sec.elLists[li]);
    while (ch >= 0) {
      if (moIsRule(arena, ch, CST_R_ELEMENT)) {
        let ext: CstId = moFindChildRule(arena, ch, CST_R_EXTENDS_CLAUSE);
        if (ext >= 0) {
          let bRef: CstId = cstField_type(arena as usize, ext);
          if (bRef < 0) bRef = moFindChildRule(arena, ext, CST_R_TYPE_SPECIFIER);
          if (bRef >= 0) {
            let bCls: ClassId = moLookupClass(st.tbl, rc, cstTextPtr(arena, bRef), cstTextLen(arena, bRef));
            if (bCls >= 0) {
              collectRecordLeafFieldsRec(st, bCls, prefixBuf, outNameIds, outCompCsts, outFieldClsIds, maxFields, cntBox, depth + 1);
            }
          }
        }
      }
      ch = cstNextSibling(arena, ch);
    }
  }

  // Own components
  for (let li: i32 = 0; li < sec.elCount && cntBox[0] < maxFields; li += 1) {
    let ch: CstId = cstFirstChild(arena, sec.elLists[li]);
    while (ch >= 0 && cntBox[0] < maxFields) {
      if (moIsRule(arena, ch, CST_R_ELEMENT)) {
        let cc: CstId = moFindChildRule(arena, ch, CST_R_COMPONENT_CLAUSE);
        if (cc >= 0) {
          let ftN: CstId = moCompClauseType(arena, cc);
          let cList: CstId = moFindChildRule(arena, cc, CST_R_COMPONENT_LIST);
          let cd: CstId = cstFirstChild(arena, cList) if cList >= 0 else CST_NONE;
          while (cd >= 0 && cntBox[0] < maxFields) {
            if (moIsRule(arena, cd, CST_R_COMPONENT_DECLARATION) && ftN >= 0) {
              let fnN: CstId = moDeclNameNode(arena, cd);
              if (fnN >= 0) {
                let fp: usize = cstTextPtr(arena, fnN);
                let fl: i32 = cstTextLen(arena, fnN);
                let pfxLen: i32 = stdBufLen(prefixBuf as usize);
                let subBuf: StdBuf = stdBufNew(pfxLen + fl + 2) as StdBuf;
                if (pfxLen > 0) {
                  stdBufSlice(subBuf as usize, stdBufDataPtr(prefixBuf as usize), pfxLen);
                  stdBufByte(subBuf as usize, 46);
                }
                stdBufSlice(subBuf as usize, fp, fl);
                let fCls: ClassId = moLookupClass(st.tbl, rc, cstTextPtr(arena, ftN), cstTextLen(arena, ftN));
                if (fCls >= 0 && moIsRecordClass(st.tbl, fCls)) {
                  collectRecordLeafFieldsRec(st, fCls, subBuf, outNameIds, outCompCsts, outFieldClsIds, maxFields, cntBox, depth + 1);
                } else {
                  let idx: i32 = cntBox[0];
                  outNameIds[idx] = moIntern(st, stdBufDataPtr(subBuf as usize), stdBufLen(subBuf as usize));
                  if ((outCompCsts as usize) != 0) outCompCsts[idx] = cd;
                  if ((outFieldClsIds as usize) != 0) outFieldClsIds[idx] = fCls;
                  cntBox[0] = idx + 1;
                }
              }
            }
            cd = cstNextSibling(arena, cd);
          }
        }
      }
      ch = cstNextSibling(arena, ch);
    }
  }
}

export function moCollectRecordFields(
  st: MoFlattenerState,
  recClsId: ClassId,
  outNameIds: ptr<NameId>,
  outCompCsts: ptr<CstId>,
  outFieldClsIds: ptr<ClassId>,
  maxFields: i32
): i32 {
  let mark: usize = scratchMark();
  defer scratchReset(mark);
  let cntBox: ptr<i32> = scratchAlloc(4) as ptr<i32>;
  cntBox[0] = 0;
  let emptyBuf: StdBuf = stdBufNew(8) as StdBuf;
  collectRecordLeafFieldsRec(st, recClsId, emptyBuf, outNameIds, outCompCsts, outFieldClsIds, maxFields, cntBox, 0);
  return cntBox[0];
}

function findCompClassInScope(st: MoFlattenerState, scopeClsId: ClassId, env: ModEnv, namePtr: usize, nameLen: i32, depth: i32): ClassId {
  if (depth > 8 || scopeClsId < 0 || nameLen <= 0) return CLASS_NONE;
  let mark: usize = scratchMark();
  defer scratchReset(mark);
  let arena: CstArena = st.arena;
  let ce: MoClassEntry = moClassEntry(st.tbl, scopeClsId);
  if ((ce as usize) == 0) return CLASS_NONE;

  // Split first segment before '.' and strip '[...]'
  let dotPos: i32 = -1;
  for (let i: i32 = 0; i < nameLen; i += 1) {
    if (load<u8>(namePtr + (i as usize)) == (46u8)) { dotPos = i; break; }
  }
  let segLen: i32 = dotPos if dotPos >= 0 else nameLen;
  let brPos: i32 = -1;
  for (let i: i32 = 0; i < segLen; i += 1) {
    if (load<u8>(namePtr + (i as usize)) == (91u8)) { brPos = i; break; }
  }
  let cleanLen: i32 = brPos if brPos >= 0 else segLen;

  let sec: ClassSections = moCollectClassSections(arena, ce.cstNodeId, 16);

  for (let li: i32 = 0; li < sec.elCount; li += 1) {
    let ch: CstId = cstFirstChild(arena, sec.elLists[li]);
    while (ch >= 0) {
      if (moIsRule(arena, ch, CST_R_ELEMENT)) {
        let cc: CstId = moFindChildRule(arena, ch, CST_R_COMPONENT_CLAUSE);
        if (cc >= 0) {
          let tN: CstId = moCompClauseType(arena, cc);
          let cList: CstId = moFindChildRule(arena, cc, CST_R_COMPONENT_LIST);
          let cd: CstId = cstFirstChild(arena, cList) if cList >= 0 else CST_NONE;
          while (cd >= 0) {
            if (moIsRule(arena, cd, CST_R_COMPONENT_DECLARATION) && tN >= 0) {
              let nN: CstId = moDeclNameNode(arena, cd);
              if (nN >= 0 && stdSliceEq(cstTextPtr(arena, nN), cstTextLen(arena, nN), namePtr, cleanLen)) {
                let compNameId: NameId = moIntern(st, namePtr, cleanLen);
                let cCls: ClassId = CLASS_NONE;
                if ((env as usize) != 0) {
                  let me: ModEntry = modEnvLookup(env as usize, compNameId) as ModEntry;
                  if ((me as usize) != 0 && me.redeclareClassId >= 0) {
                    cCls = me.redeclareClassId;
                  }
                }
                if (cCls < 0) {
                  cCls = moLookupClassWithRedecl(st, scopeClsId, env, cstTextPtr(arena, tN), cstTextLen(arena, tN));
                }
                if (cCls >= 0) cCls = moResolveClassAlias(st.tbl, cCls);
                if (dotPos < 0) return cCls;
                if (cCls >= 0) return findCompClassInScope(st, cCls, 0 as ModEnv, namePtr + ((dotPos + 1) as usize), nameLen - dotPos - 1, depth + 1);
                return CLASS_NONE;
              }
            }
            cd = cstNextSibling(arena, cd);
          }
        }
      }
      ch = cstNextSibling(arena, ch);
    }
  }
  for (let li: i32 = 0; li < sec.elCount; li += 1) {
    let ch: CstId = cstFirstChild(arena, sec.elLists[li]);
    while (ch >= 0) {
      if (moIsRule(arena, ch, CST_R_ELEMENT)) {
        let ext: CstId = moFindChildRule(arena, ch, CST_R_EXTENDS_CLAUSE);
        if (ext >= 0) {
          let bRef: CstId = cstField_type(arena as usize, ext);
          if (bRef < 0) bRef = moFindChildRule(arena, ext, CST_R_TYPE_SPECIFIER);
          if (bRef >= 0) {
            let bCls: ClassId = moLookupClass(st.tbl, scopeClsId, cstTextPtr(arena, bRef), cstTextLen(arena, bRef));
            if (bCls >= 0) {
              let hit: ClassId = findCompClassInScope(st, bCls, env, namePtr, nameLen, depth + 1);
              if (hit >= 0) return hit;
            }
          }
        }
      }
      ch = cstNextSibling(arena, ch);
    }
  }
  return CLASS_NONE;
}

export function moInferExprRecordClass(st: MoFlattenerState, pathId: PathId, env: ModEnv, rawNodeId: CstId): ClassId {
  let mark: usize = scratchMark();
  defer scratchReset(mark);
  let arena: CstArena = st.arena;
  let nodeId: CstId = moUnwrapExpr(arena, rawNodeId);
  if (nodeId < 0) return CLASS_NONE;

  if (moIsRule(arena, nodeId, CST_R_COMPONENT_REFERENCE) || moIsRule(arena, nodeId, CST_R_NAME) || moIsTok(arena, nodeId, LEX_IDENT)) {
    let rb: StdBuf = stdBufNew(64) as StdBuf;
    if (moBuildRefBuf(st, pathId, env, nodeId, rb)) {
      let cCls: ClassId = findCompClassInScope(st, st.curScopeClassId, env, stdBufDataPtr(rb as usize), stdBufLen(rb as usize), 0);
      if (cCls >= 0 && moIsRecordClass(st.tbl, cCls)) return moResolveClassAlias(st.tbl, cCls);
    }
    return CLASS_NONE;
  }

  let ci: CallInfo = moCallExtract(arena, nodeId);
  if (ci.isCall) {
    let clsId: ClassId = moLookupClassWithRedecl(st, st.curScopeClassId, env, cstTextPtr(arena, ci.callee), cstTextLen(arena, ci.callee));
    if (clsId < 0) return CLASS_NONE;
    clsId = moResolveClassAlias(st.tbl, clsId);
    if (moIsRecordClass(st.tbl, clsId)) return clsId;
    if (moIsFunctionClass(st.tbl, clsId)) {
      let ce: MoClassEntry = moClassEntry(st.tbl, clsId);
      if ((ce as usize) == 0) return CLASS_NONE;
      let sec: ClassSections = moCollectClassSections(arena, ce.cstNodeId, 16);
      for (let li: i32 = 0; li < sec.elCount; li += 1) {
        let ch: CstId = cstFirstChild(arena, sec.elLists[li]);
        while (ch >= 0) {
          if (moIsRule(arena, ch, CST_R_ELEMENT)) {
            let cc: CstId = moFindChildRule(arena, ch, CST_R_COMPONENT_CLAUSE);
            if (cc >= 0 && (moCompClauseFlags(arena, cc, ch, sec.elProt[li]) & MO_PFX_OUTPUT) != 0) {
              let tN: CstId = moCompClauseType(arena, cc);
              if (tN >= 0) {
                let outCls: ClassId = moLookupClassWithRedecl(st, clsId, env, cstTextPtr(arena, tN), cstTextLen(arena, tN));
                if (outCls >= 0 && moIsRecordClass(st.tbl, outCls)) return moResolveClassAlias(st.tbl, outCls);
              }
              return CLASS_NONE;
            }
          }
          ch = cstNextSibling(arena, ch);
        }
      }
    }
    return CLASS_NONE;
  }

  if (moIsRule(arena, nodeId, CST_R_ARITHMETIC_EXPR) || moIsRule(arena, nodeId, CST_R_TERM) || moIsRule(arena, nodeId, CST_R_FACTOR)) {
    let ch: CstId = cstFirstChild(arena, nodeId);
    while (ch >= 0) {
      if (cstFirstChild(arena, ch) >= 0 && !moIsRule(arena, ch, CST_R_ADD_OP)) {
        let r: ClassId = moInferExprRecordClass(st, pathId, env, ch);
        if (r >= 0) return r;
      }
      ch = cstNextSibling(arena, ch);
    }
    return CLASS_NONE;
  }

  if (moIsRule(arena, nodeId, CST_R_IF_EXPRESSION)) {
    let condN: CstId = moFindChildRule(arena, nodeId, CST_R_EXPRESSION);
    let ec: CstId = cstFirstChild(arena, nodeId);
    while (ec >= 0) {
      if (moIsRule(arena, ec, CST_R_EXPRESSION) && ec != condN) {
        let rT: ClassId = moInferExprRecordClass(st, pathId, env, ec);
        if (rT >= 0) return rT;
      }
      ec = cstNextSibling(arena, ec);
    }
    return CLASS_NONE;
  }
  return CLASS_NONE;
}

function opTokToQuotedStr(opK: TokKind, outLenBox: ptr<i32>): usize {
  if (opK == TOK_PLUS) { outLenBox[0] = 3; return "'+'"; }
  if (opK == TOK_MINUS) { outLenBox[0] = 3; return "'-'"; }
  if (opK == TOK_STAR) { outLenBox[0] = 3; return "'*'"; }
  if (opK == TOK_SLASH) { outLenBox[0] = 3; return "'/'"; }
  if (opK == TOK_CARET) { outLenBox[0] = 3; return "'^'"; }
  if (opK == GLR_OP_EQEQ) { outLenBox[0] = 4; return "'=='"; }
  if (opK == GLR_OP_NEQ) { outLenBox[0] = 4; return "'<>'"; }
  outLenBox[0] = 0;
  return 0;
}

function lookupOperatorEnclosingRec(st: MoFlattenerState, fnClsId: ClassId, tp: usize, tl: i32): ClassId {
  let fce: MoClassEntry = moClassEntry(st.tbl, fnClsId);
  if ((fce as usize) == 0 || (fce.kindFlags & MO_CLS_OPERATOR_FLAG) == 0) return CLASS_NONE;
  let cur: ClassId = fce.parentClassId;
  for (let hop: i32 = 0; hop < 3 && cur >= 0; hop += 1) {
    let pce: MoClassEntry = moClassEntry(st.tbl, cur);
    if ((pce as usize) == 0) break;
    if ((pce.kindFlags & 255) == MO_CLS_RECORD && (pce.kindFlags & MO_CLS_OPERATOR_FLAG) != 0) {
      let pn: CstId = moClassNameNode(st.arena, pce.cstNodeId);
      if (pn >= 0 && stdSliceEq(cstTextPtr(st.arena, pn), cstTextLen(st.arena, pn), tp, tl)) {
        return cur;
      }
    }
    cur = pce.parentClassId;
  }
  return CLASS_NONE;
}

function matchOperatorFnCandidate(st: MoFlattenerState, fnClsId: ClassId, arity: i32, arg0Rec: ClassId, arg1Rec: ClassId): i32 {
  let mark: usize = scratchMark();
  defer scratchReset(mark);
  let arena: CstArena = st.arena;
  let ce: MoClassEntry = moClassEntry(st.tbl, fnClsId);
  if ((ce as usize) == 0) return -1;
  let inCnt: i32 = 0;
  let reqCnt: i32 = 0;
  let score: i32 = 0;

  let sec: ClassSections = moCollectClassSections(arena, ce.cstNodeId, 16);

  for (let li: i32 = 0; li < sec.elCount; li += 1) {
    let elem: CstId = cstFirstChild(arena, sec.elLists[li]);
    while (elem >= 0) {
      if (moIsRule(arena, elem, CST_R_ELEMENT)) {
        let cc: CstId = moFindChildRule(arena, elem, CST_R_COMPONENT_CLAUSE);
        if (cc >= 0 && (moCompClauseFlags(arena, cc, elem, sec.elProt[li]) & MO_PFX_INPUT) != 0) {
          let tN: CstId = moCompClauseType(arena, cc);
          let pCls: ClassId = moLookupClass(st.tbl, fnClsId, cstTextPtr(arena, tN), cstTextLen(arena, tN)) if tN >= 0 else CLASS_NONE;
          if (pCls < 0 && tN >= 0) pCls = lookupOperatorEnclosingRec(st, fnClsId, cstTextPtr(arena, tN), cstTextLen(arena, tN));
          if (pCls >= 0) pCls = moResolveClassAlias(st.tbl, pCls);
          let pIsRec: bool = pCls >= 0 && moIsRecordClass(st.tbl, pCls);
          let cl: CstId = moFindChildRule(arena, cc, CST_R_COMPONENT_LIST);
          let cd: CstId = cstFirstChild(arena, cl) if cl >= 0 else CST_NONE;
          while (cd >= 0) {
            if (moIsRule(arena, cd, CST_R_COMPONENT_DECLARATION)) {
              let hasDef: bool = moModBindingExpr(arena, moDeclMod(arena, cd)) >= 0;
              if (inCnt == 0) {
                if ((arg0Rec >= 0) != pIsRec) return -1;
                if (arg0Rec >= 0 && pCls == arg0Rec) score += 2;
              } else if (inCnt == 1 && arity == 2) {
                if ((arg1Rec >= 0) != pIsRec) return -1;
                if (arg1Rec >= 0 && pCls == arg1Rec) score += 2;
              }
              inCnt += 1;
              if (!hasDef) reqCnt += 1;
            }
            cd = cstNextSibling(arena, cd);
          }
        }
      }
      elem = cstNextSibling(arena, elem);
    }
  }
  if (arity < reqCnt || arity > inCnt) return -1;
  if (inCnt == arity) score += 1;
  return score;
}

function findOperatorFunction(st: MoFlattenerState, recClsId: ClassId, opK: TokKind, arity: i32, arg0Rec: ClassId, arg1Rec: ClassId): ClassId {
  let mark: usize = scratchMark();
  defer scratchReset(mark);
  let lenBox: ptr<i32> = scratchAlloc(4) as ptr<i32>;
  let opPtr: usize = opTokToQuotedStr(opK, lenBox);
  let opLen: i32 = lenBox[0];
  if (opLen <= 0) return CLASS_NONE;
  let arena: CstArena = st.arena;
  let rc: ClassId = moResolveClassAlias(st.tbl, recClsId);
  let ce: MoClassEntry = moClassEntry(st.tbl, rc);
  if ((ce as usize) == 0) return CLASS_NONE;
  let bestFn: ClassId = CLASS_NONE;
  let bestScore: i32 = -1;

  // Walk nested CST_R_CLASS_DEFINITION inside operator record `rc`
  let opClsId: ClassId = moLookupClass(st.tbl, rc, opPtr, opLen);
  if (opClsId >= 0) {
    let oce: MoClassEntry = moClassEntry(st.tbl, opClsId);
    let directScore: i32 = matchOperatorFnCandidate(st, opClsId, arity, arg0Rec, arg1Rec);
    if (directScore >= 0) {
      bestFn = opClsId;
      bestScore = directScore;
    }
    if ((oce as usize) != 0) {
      let sec: ClassSections = moCollectClassSections(arena, oce.cstNodeId, 16);
      for (let li: i32 = 0; li < sec.elCount; li += 1) {
        let elem: CstId = cstFirstChild(arena, sec.elLists[li]);
        while (elem >= 0) {
          if (moIsRule(arena, elem, CST_R_ELEMENT)) {
            let subCls: CstId = moFindChildRule(arena, elem, CST_R_CLASS_DEFINITION);
            if (subCls >= 0) {
              let fnIdN: CstId = moClassNameNode(arena, subCls);
              if (fnIdN >= 0) {
                let subFnCls: ClassId = moLookupClass(st.tbl, opClsId, cstTextPtr(arena, fnIdN), cstTextLen(arena, fnIdN));
                if (subFnCls >= 0) {
                  let sc: i32 = matchOperatorFnCandidate(st, subFnCls, arity, arg0Rec, arg1Rec);
                  if (sc > bestScore) {
                    bestScore = sc;
                    bestFn = subFnCls;
                  }
                }
              }
            }
          }
          elem = cstNextSibling(arena, elem);
        }
      }
    }
  }
  return bestFn;
}

function appendInternedFieldName(dae: DaeBuilder, fieldNameId: NameId, outBuf: StdBuf): void {
  let daePtr: usize = dae as usize;
  let fp: usize = dbStrPtr(daePtr, fieldNameId);
  let fl: i32 = dbStrLen(daePtr, fieldNameId);
  stdBufSlice(outBuf as usize, fp, fl);
}

function evalRecordCtorFields(
  st: MoFlattenerState,
  pathId: PathId,
  env: ModEnv,
  rc: ClassId,
  callCstId: CstId,
  outFieldNameIds: ptr<NameId>,
  outFieldExprs: ptr<ExprId>,
  maxFields: i32
): i32 {
  let mark: usize = scratchMark();
  defer scratchReset(mark);
  let arena: CstArena = st.arena;
  let daePtr: usize = st.dae as usize;
  let rce: MoClassEntry = moClassEntry(st.tbl, rc);
  if ((rce as usize) == 0) return 0;
  let ci: CallInfo = moCallExtract(arena, callCstId);
  let aVals: ptr<CstId> = scratchAlloc(64 * 4) as ptr<CstId>;
  let aNames: ptr<CstId> = scratchAlloc(64 * 4) as ptr<CstId>;
  let argCnt: i32 = moCollectCallArgs(arena, ci.argCont, aVals, aNames, 64) if ci.hasArgs() else 0;
  let posIdx: i32 = 0;
  let outCnt: i32 = 0;

  let sec: ClassSections = moCollectClassSections(arena, rce.cstNodeId, 16);

  for (let li: i32 = 0; li < sec.elCount && outCnt < maxFields; li += 1) {
    let elem: CstId = cstFirstChild(arena, sec.elLists[li]);
    while (elem >= 0 && outCnt < maxFields) {
      if (moIsRule(arena, elem, CST_R_ELEMENT)) {
        let cc: CstId = moFindChildRule(arena, elem, CST_R_COMPONENT_CLAUSE);
        if (cc >= 0) {
          let ftN: CstId = moCompClauseType(arena, cc);
          let cl: CstId = moFindChildRule(arena, cc, CST_R_COMPONENT_LIST);
          let cd: CstId = cstFirstChild(arena, cl) if cl >= 0 else CST_NONE;
          while (cd >= 0 && outCnt < maxFields) {
            if (moIsRule(arena, cd, CST_R_COMPONENT_DECLARATION)) {
              let fnN: CstId = moDeclNameNode(arena, cd);
              if (fnN >= 0) {
                let fp: usize = cstTextPtr(arena, fnN);
                let fl: i32 = cstTextLen(arena, fnN);
                let valCst: CstId = CST_NONE;
                for (let ai: i32 = 0; ai < argCnt; ai += 1) {
                  if (aNames[ai] >= 0 && stdSliceEq(cstTextPtr(arena, aNames[ai]), cstTextLen(arena, aNames[ai]), fp, fl)) {
                    valCst = aVals[ai];
                    break;
                  }
                }
                if (valCst < 0) {
                  while (posIdx < argCnt && aNames[posIdx] >= 0) posIdx += 1;
                  if (posIdx < argCnt) {
                    valCst = aVals[posIdx];
                    posIdx += 1;
                  }
                }
                let fCls: ClassId = moLookupClass(st.tbl, rc, cstTextPtr(arena, ftN), cstTextLen(arena, ftN)) if ftN >= 0 else CLASS_NONE;
                if (fCls >= 0 && moIsRecordClass(st.tbl, fCls)) {
                  let subNIds: ptr<NameId> = scratchAlloc(64 * 4) as ptr<NameId>;
                  let subExprs: ptr<ExprId> = scratchAlloc(64 * 4) as ptr<ExprId>;
                  let subCnt: i32 = moEvalRecordExpr(st, pathId, env, valCst, fCls, subNIds, subExprs, 64) if valCst >= 0 else moCollectRecordFields(st, fCls, subNIds, 0 as ptr<CstId>, 0 as ptr<ClassId>, 64);
                  for (let j: i32 = 0; j < subCnt && outCnt < maxFields; j += 1) {
                    let qb: StdBuf = stdBufNew(fl + 32) as StdBuf;
                    stdBufSlice(qb as usize, fp, fl);
                    stdBufByte(qb as usize, 46);
                    appendInternedFieldName(st.dae, subNIds[j], qb);
                    outFieldNameIds[outCnt] = moIntern(st, stdBufDataPtr(qb as usize), stdBufLen(qb as usize));
                    outFieldExprs[outCnt] = subExprs[j] if valCst >= 0 else dbExprReal(daePtr, 0.0);
                    outCnt += 1;
                  }
                } else {
                  outFieldNameIds[outCnt] = moIntern(st, fp, fl);
                  if (valCst >= 0) {
                    outFieldExprs[outCnt] = moLowerExpr(st, pathId, env, valCst);
                  } else {
                    let bCh: CstId = moModBindingExpr(arena, moDeclMod(arena, cd));
                    outFieldExprs[outCnt] = moLowerExpr(st, PATH_NONE, 0 as ModEnv, bCh) if bCh >= 0 else dbExprReal(daePtr, 0.0);
                  }
                  outCnt += 1;
                }
              }
            }
            cd = cstNextSibling(arena, cd);
          }
        }
      }
      elem = cstNextSibling(arena, elem);
    }
  }
  return outCnt;
}

export function moEvalRecordExpr(
  st: MoFlattenerState,
  pathId: PathId,
  env: ModEnv,
  rawNodeId: CstId,
  recClsId: ClassId,
  outFieldNameIds: ptr<NameId>,
  outFieldExprs: ptr<ExprId>,
  maxFields: i32
): i32 {
  if (rawNodeId < 0 || recClsId < 0) return 0;
  let mark: usize = scratchMark();
  defer scratchReset(mark);
  let arena: CstArena = st.arena;
  let daePtr: usize = st.dae as usize;
  let rc: ClassId = moResolveClassAlias(st.tbl, recClsId);
  let nodeId: CstId = moUnwrapExpr(arena, rawNodeId);
  if (nodeId < 0) return 0;

  let ci: CallInfo = moCallExtract(arena, nodeId);
  if (ci.isCall) {
    let calCls: ClassId = moLookupClassWithRedecl(st, st.curScopeClassId, env, cstTextPtr(arena, ci.callee), cstTextLen(arena, ci.callee));
    if (calCls < 0) return 0;
    calCls = moResolveClassAlias(st.tbl, calCls);
    if (moIsRecordClass(st.tbl, calCls)) {
      return evalRecordCtorFields(st, pathId, env, calCls, nodeId, outFieldNameIds, outFieldExprs, maxFields);
    }
    if (moIsFunctionClass(st.tbl, calCls)) {
      return evalUserFunctionRecord(st, pathId, env, calCls, ci.argCont, rc, outFieldNameIds, outFieldExprs, maxFields);
    }
    return 0;
  }

  if (
    moIsTok(arena, nodeId, LEX_IDENT) ||
    moIsRule(arena, nodeId, CST_R_NAME) ||
    moIsRule(arena, nodeId, CST_R_CLASS_IDENT) ||
    moIsRule(arena, nodeId, CST_R_COMPONENT_REFERENCE) ||
    (moIsRule(arena, nodeId, CST_R_PRIMARY) && moIsTok(arena, cstFirstChild(arena, nodeId), TOK_LPAREN))
  ) {
    let nFields: i32 = moCollectRecordFields(st, rc, outFieldNameIds, 0 as ptr<CstId>, 0 as ptr<ClassId>, maxFields);
    if (nFields <= 0) return 0;
    let rb: StdBuf = stdBufNew(64) as StdBuf;
    if (!moBuildRefBuf(st, pathId, env, nodeId, rb)) return 0;
    let rbLen: i32 = stdBufLen(rb as usize);
    let rbPtr: usize = stdBufDataPtr(rb as usize);
    for (let i: i32 = 0; i < nFields; i += 1) {
      let fnId: NameId = outFieldNameIds[i];
      let fq: StdBuf = stdBufNew(rbLen + 32) as StdBuf;
      stdBufSlice(fq as usize, rbPtr, rbLen);
      stdBufByte(fq as usize, 46);
      appendInternedFieldName(st.dae, fnId, fq);
      let foundE: ExprId = EXPR_NONE;
      let fqPtr: usize = stdBufDataPtr(fq as usize);
      let fqLen: i32 = stdBufLen(fq as usize);
      if ((env as usize) != 0) {
        let me: ModEntry = modEnvLookup(env as usize, moIntern(st, fqPtr, fqLen)) as ModEntry;
        if ((me as usize) != 0) {
          if (me.valExprId >= 0) foundE = me.valExprId;
          else if (me.hasVal != 0) foundE = dbExprReal(daePtr, me.valF64);
        }
      }
      if (foundE < 0) {
        let vid: VarId = moResolveVarId(st, pathId, fqPtr, fqLen);
        foundE = dbExprVar(daePtr, vid) if vid >= 0 else dbExprReal(daePtr, 0.0);
      }
      outFieldExprs[i] = foundE;
    }
    return nFields;
  }

  if (moIsRule(arena, nodeId, CST_R_IF_EXPRESSION)) {
    let conds: ptr<CstId> = scratchAlloc(32 * 4) as ptr<CstId>;
    let thens: ptr<CstId> = scratchAlloc(32 * 4) as ptr<CstId>;
    let nB: i32 = 0;
    let dExpr0: CstId = CST_NONE;
    let dExpr1: CstId = CST_NONE;
    let elseNode: CstId = CST_NONE;
    let ch: CstId = cstFirstChild(arena, nodeId);
    while (ch >= 0) {
      if (moIsRule(arena, ch, CST_R_EXPRESSION)) {
        if (dExpr0 < 0) dExpr0 = ch;
        else if (dExpr1 < 0) {
          dExpr1 = ch;
          conds[0] = dExpr0;
          thens[0] = dExpr1;
          nB = 1;
        } else {
          elseNode = ch;
        }
      } else if (moIsRule(arena, ch, CST_R_ELSEIF_EXPR) && nB < 32) {
        let ec: CstId = CST_NONE;
        let et: CstId = CST_NONE;
        let sb: CstId = cstFirstChild(arena, ch);
        while (sb >= 0) {
          if (moIsRule(arena, sb, CST_R_EXPRESSION)) {
            if (ec < 0) ec = sb;
            else if (et < 0) et = sb;
          }
          sb = cstNextSibling(arena, sb);
        }
        if (ec >= 0 && et >= 0) {
          conds[nB] = ec;
          thens[nB] = et;
          nB += 1;
        }
      }
      ch = cstNextSibling(arena, ch);
    }
    let startIdx: i32 = 0;
    let condExprs: ptr<ExprId> = scratchAlloc(32 * 4) as ptr<ExprId>;
    while (startIdx < nB) {
      let ce: ExprId = moLowerExpr(st, pathId, env, conds[startIdx]);
      condExprs[startIdx] = ce;
      let cv: f64 = moEvalExpr(st.dae, ce, st.evalOkBox);
      if (st.evalOkBox[0] == 0) break;
      if (cv != 0.0) {
        return moEvalRecordExpr(st, pathId, env, thens[startIdx], rc, outFieldNameIds, outFieldExprs, maxFields);
      }
      startIdx += 1;
    }
    if (startIdx == nB) {
      return moEvalRecordExpr(st, pathId, env, elseNode, rc, outFieldNameIds, outFieldExprs, maxFields) if elseNode >= 0 else 0;
    }
    let accNames: ptr<NameId> = scratchAlloc(maxFields * 4) as ptr<NameId>;
    let accExprs: ptr<ExprId> = scratchAlloc(maxFields * 4) as ptr<ExprId>;
    let accCnt: i32 = moEvalRecordExpr(st, pathId, env, elseNode, rc, accNames, accExprs, maxFields) if elseNode >= 0 else 0;
    let tNames: ptr<NameId> = scratchAlloc(maxFields * 4) as ptr<NameId>;
    let tExprs: ptr<ExprId> = scratchAlloc(maxFields * 4) as ptr<ExprId>;
    let bi: i32 = nB - 1;
    while (bi >= startIdx) {
      let tc: i32 = moEvalRecordExpr(st, pathId, env, thens[bi], rc, tNames, tExprs, maxFields);
      let cnt: i32 = (tc if tc < accCnt else accCnt) if accCnt > 0 else tc;
      let ce: ExprId = condExprs[bi] if bi == startIdx else moLowerExpr(st, pathId, env, conds[bi]);
      for (let i: i32 = 0; i < cnt; i += 1) {
        accNames[i] = tNames[i];
        accExprs[i] = dbExprIf(daePtr, ce, tExprs[i], accExprs[i] if accCnt > i else dbExprReal(daePtr, 0.0));
      }
      accCnt = cnt;
      bi -= 1;
    }
    for (let i: i32 = 0; i < accCnt; i += 1) {
      outFieldNameIds[i] = accNames[i];
      outFieldExprs[i] = accExprs[i];
    }
    return accCnt;
  }

  if (moIsRule(arena, nodeId, CST_R_ARITHMETIC_EXPR) || moIsRule(arena, nodeId, CST_R_TERM) || moIsRule(arena, nodeId, CST_R_FACTOR)) {
    let ch: CstId = cstFirstChild(arena, nodeId);
    if (moIsRule(arena, nodeId, CST_R_ARITHMETIC_EXPR) && moIsRule(arena, ch, CST_R_ADD_OP)) {
      let innerN: CstId = cstNextSibling(arena, ch);
      if (innerN >= 0 && cstNextSibling(arena, innerN) < 0) {
        let opK: TokKind = moFirstLeafKind(arena, ch);
        if (opK == TOK_PLUS) {
          return moEvalRecordExpr(st, pathId, env, innerN, rc, outFieldNameIds, outFieldExprs, maxFields);
        }
        if (opK == TOK_MINUS) {
          let r0: ClassId = moInferExprRecordClass(st, pathId, env, innerN);
          let opFn: ClassId = findOperatorFunction(st, rc, opK, 1, r0, CLASS_NONE);
          if (opFn >= 0) {
            let aVals: ptr<CstId> = scratchAlloc(8) as ptr<CstId>;
            let aNames: ptr<CstId> = scratchAlloc(8) as ptr<CstId>;
            aVals[0] = innerN;
            aNames[0] = CST_NONE;
            return evalUserFunctionRecordArgs(st, pathId, env, opFn, aVals, aNames, 1, rc, outFieldNameIds, outFieldExprs, maxFields);
          }
        }
        return 0;
      }
    }
    let c0: CstId = ch;
    let opN: CstId = cstNextSibling(arena, c0) if c0 >= 0 else CST_NONE;
    let c1: CstId = cstNextSibling(arena, opN) if opN >= 0 else CST_NONE;
    if (c0 >= 0 && opN >= 0 && c1 >= 0) {
      let opK: TokKind = moFirstLeafKind(arena, opN);
      let r0: ClassId = moInferExprRecordClass(st, pathId, env, c0);
      let r1: ClassId = moInferExprRecordClass(st, pathId, env, c1);
      let opFn: ClassId = findOperatorFunction(st, rc, opK, 2, r0, r1);
      if (opFn >= 0) {
        let aVals: ptr<CstId> = scratchAlloc(8) as ptr<CstId>;
        let aNames: ptr<CstId> = scratchAlloc(8) as ptr<CstId>;
        aVals[0] = c0;
        aVals[1] = c1;
        aNames[0] = CST_NONE;
        aNames[1] = CST_NONE;
        return evalUserFunctionRecordArgs(st, pathId, env, opFn, aVals, aNames, 2, rc, outFieldNameIds, outFieldExprs, maxFields);
      }
    }
    return 0;
  }
  return 0;
}

function evalUserFunctionRecordArgs(
  st: MoFlattenerState,
  callerPathId: PathId,
  callerEnv: ModEnv,
  fnClsId: ClassId,
  aVals: ptr<CstId>,
  aNames: ptr<CstId>,
  argCnt: i32,
  expectedRecClsId: ClassId,
  outFieldNameIds: ptr<NameId>,
  outFieldExprs: ptr<ExprId>,
  maxFields: i32
): i32 {
  let mark: usize = scratchMark();
  defer scratchReset(mark);
  let flatBox: ptr<ExprId> = scratchAlloc(maxFields * 4) as ptr<ExprId>;
  let n: i32 = evalUserFnArgsMulti(st, callerPathId, callerEnv, fnClsId, aVals, aNames, argCnt, flatBox, maxFields);
  let nFields: i32 = moCollectRecordFields(st, expectedRecClsId, outFieldNameIds, 0 as ptr<CstId>, 0 as ptr<ClassId>, maxFields);
  let cnt: i32 = n if n < nFields else nFields;
  for (let i: i32 = 0; i < cnt; i += 1) {
    outFieldExprs[i] = flatBox[i];
  }
  return cnt;
}

function evalUserFunctionRecord(
  st: MoFlattenerState,
  callerPathId: PathId,
  callerEnv: ModEnv,
  fnClsId: ClassId,
  argContCstId: CstId,
  expectedRecClsId: ClassId,
  outFieldNameIds: ptr<NameId>,
  outFieldExprs: ptr<ExprId>,
  maxFields: i32
): i32 {
  let mark: usize = scratchMark();
  defer scratchReset(mark);
  let aVals: ptr<CstId> = scratchAlloc(64 * 4) as ptr<CstId>;
  let aNames: ptr<CstId> = scratchAlloc(64 * 4) as ptr<CstId>;
  let argCnt: i32 = moCollectCallArgs(st.arena, argContCstId, aVals, aNames, 64) if argContCstId >= 0 else 0;
  return evalUserFunctionRecordArgs(st, callerPathId, callerEnv, fnClsId, aVals, aNames, argCnt, expectedRecClsId, outFieldNameIds, outFieldExprs, maxFields);
}

function bindRecordFieldsToEnv(
  st: MoFlattenerState,
  env: ModEnv,
  prefixPtr: usize,
  prefixLen: i32,
  fieldNameIds: ptr<NameId>,
  fieldExprs: ptr<ExprId>,
  cnt: i32
): void {
  let daePtr: usize = st.dae as usize;
  for (let i: i32 = 0; i < cnt; i += 1) {
    let qb: StdBuf = stdBufNew(prefixLen + 32) as StdBuf;
    stdBufSlice(qb as usize, prefixPtr, prefixLen);
    stdBufByte(qb as usize, 46);
    appendInternedFieldName(st.dae, fieldNameIds[i], qb);
    let fid: NameId = moIntern(st, stdBufDataPtr(qb as usize), stdBufLen(qb as usize));
    let ve: ExprId = fieldExprs[i];
    let vf: f64 = moEvalExpr(st.dae, ve, st.evalOkBox);
    modEnvSet(env as usize, fid, 0, st.evalOkBox[0], vf, ve, CLASS_NONE, 0);
  }
}

function recordAssignedVar(
  vid: VarId,
  nameId: NameId,
  assignedVids: ptr<VarId>,
  assignedNameIds: ptr<NameId>,
  assignedCntBox: ptr<i32>
): void {
  if ((assignedVids as usize) == 0 || (assignedCntBox as usize) == 0 || vid < 0) return;
  let n: i32 = assignedCntBox[0];
  for (let i: i32 = 0; i < n; i += 1) {
    if (assignedVids[i] == vid) {
      assignedNameIds[i] = nameId;
      return;
    }
  }
  if (n < 512) {
    assignedVids[n] = vid;
    assignedNameIds[n] = nameId;
    assignedCntBox[0] = n + 1;
  }
}

function collectBranchModifiedNames(
  branchEnv: ModEnv,
  seenMap: usize,
  outNames: ptr<NameId>,
  cntBox: ptr<i32>,
  maxNames: i32
): void {
  if ((branchEnv as usize) == 0) return;
  let cur: ModEntry = branchEnv.headPtr as ModEntry;
  while ((cur as usize) != 0) {
    if (hashMapU64Get(seenMap, cur.nameId as u64, 0i64) == 0) {
      hashMapU64Set(seenMap, cur.nameId as u64, 1i64);
      if (cntBox[0] < maxNames) {
        outNames[cntBox[0]] = cur.nameId;
        cntBox[0] += 1;
      }
    }
    cur = cur.nextPtr as ModEntry;
  }
}

function emitWhenStmtAction(st: MoFlattenerState, pathId: PathId, env: ModEnv, condExpr: ExprId, stmtId: CstId): void {
  let mark: usize = scratchMark();
  defer scratchReset(mark);
  let arena: CstArena = st.arena;
  let daePtr: usize = st.dae as usize;
  let ifS: CstId = moFindChildRule(arena, stmtId, CST_R_IF_STATEMENT);
  if (ifS >= 0) {
    let condNodes: ptr<CstId> = scratchAlloc(32 * 4) as ptr<CstId>;
    let brNodes: ptr<CstId> = scratchAlloc(32 * 4) as ptr<CstId>;
    let brKinds: ptr<i32> = scratchAlloc(32 * 4) as ptr<i32>;
    let nBranches: i32 = 0;
    let hasElse: bool = false;
    let ch: CstId = cstFirstChild(arena, ifS);
    while (ch >= 0 && nBranches < 32) {
      if (moIsRule(arena, ch, CST_R_EXPRESSION) && nBranches == 0) {
        condNodes[0] = ch;
        brNodes[0] = ifS;
        brKinds[0] = 0;
        nBranches = 1;
      } else if (moIsRule(arena, ch, CST_R_ELSEIF_STMT_BRANCH)) {
        let cN: CstId = moFindChildRule(arena, ch, CST_R_EXPRESSION);
        if (cN >= 0) {
          condNodes[nBranches] = cN;
          brNodes[nBranches] = ch;
          brKinds[nBranches] = 1;
          nBranches += 1;
        }
      } else if (moIsTok(arena, ch, TOK_KW_ELSE)) {
        hasElse = true;
      }
      ch = cstNextSibling(arena, ch);
    }

    let startIdx: i32 = 0;
    let condExprs: ptr<ExprId> = scratchAlloc(32 * 4) as ptr<ExprId>;
    while (startIdx < nBranches) {
      let ce: ExprId = moLowerExpr(st, pathId, env, condNodes[startIdx]);
      condExprs[startIdx] = ce;
      let cv: f64 = moEvalExpr(st.dae, ce, st.evalOkBox);
      if (st.evalOkBox[0] == 0) break;
      if (cv != 0.0) {
        if (brKinds[startIdx] == 0) {
          let s: CstId = cstFirstChild(arena, ifS);
          while (s >= 0) {
            if (moIsRule(arena, s, CST_R_ELSEIF_STMT_BRANCH) || moIsTok(arena, s, TOK_KW_ELSE)) break;
            if (moIsRule(arena, s, CST_R_STATEMENT)) emitWhenStmtAction(st, pathId, env, condExpr, s);
            s = cstNextSibling(arena, s);
          }
        } else {
          let s: CstId = cstFirstChild(arena, brNodes[startIdx]);
          while (s >= 0) {
            if (moIsRule(arena, s, CST_R_STATEMENT)) emitWhenStmtAction(st, pathId, env, condExpr, s);
            s = cstNextSibling(arena, s);
          }
        }
        return;
      }
      startIdx += 1;
    }
    if (startIdx == nBranches) {
      if (hasElse) {
        let s: CstId = cstFirstChild(arena, ifS);
        let inElse: bool = false;
        while (s >= 0) {
          if (moIsTok(arena, s, TOK_KW_ELSE)) inElse = true;
          else if (inElse && moIsRule(arena, s, CST_R_STATEMENT)) emitWhenStmtAction(st, pathId, env, condExpr, s);
          s = cstNextSibling(arena, s);
        }
      }
      return;
    }

    let branchEnvs: ptr<usize> = scratchAlloc(32 * 8) as ptr<usize>;
    let seenNames: usize = hashMapU64New(0, 32);
    let modNames: ptr<NameId> = scratchAlloc(128 * 4) as ptr<NameId>;
    let modCntBox: ptr<i32> = scratchAlloc(4) as ptr<i32>;
    modCntBox[0] = 0;
    let dummyCtrl: ptr<i32> = scratchAlloc(4) as ptr<i32>;

    for (let bi: i32 = startIdx; bi < nBranches; bi += 1) {
      if (bi > startIdx) condExprs[bi] = moLowerExpr(st, pathId, env, condNodes[bi]);
      let bEnv: ModEnv = modEnvNew(env as usize) as ModEnv;
      branchEnvs[bi] = bEnv as usize;
      dummyCtrl[0] = 0;
      let bk: StmtBranchKind = StmtBranchKind.IfMain if brKinds[bi] == 0 else StmtBranchKind.ElseIf;
      execIfStmtBranch(st, false, pathId, bEnv, ifS, brNodes[bi], bk, 0 as ptr<VarId>, 0 as ptr<NameId>, 0 as ptr<i32>, 0, dummyCtrl);
      collectBranchModifiedNames(bEnv, seenNames, modNames, modCntBox, 128);
    }
    let elseEnv: ModEnv = modEnvNew(env as usize) as ModEnv;
    if (hasElse) {
      dummyCtrl[0] = 0;
      execIfStmtBranch(st, false, pathId, elseEnv, ifS, ifS, StmtBranchKind.ElseBranch, 0 as ptr<VarId>, 0 as ptr<NameId>, 0 as ptr<i32>, 0, dummyCtrl);
      collectBranchModifiedNames(elseEnv, seenNames, modNames, modCntBox, 128);
    }

    let nMod: i32 = modCntBox[0];
    for (let mi: i32 = 0; mi < nMod; mi += 1) {
      let nid: NameId = modNames[mi];
      let vid: VarId = moResolveVarId(st, pathId, dbStrPtr(daePtr, nid), dbStrLen(daePtr, nid));
      if (vid < 0) continue;
      let accExpr: ExprId = EXPR_NONE;
      let ee: ModEntry = modEnvLookup(elseEnv as usize, nid) as ModEntry;
      if ((ee as usize) != 0) {
        accExpr = ee.valExprId if ee.valExprId >= 0 else dbExprReal(daePtr, ee.valF64 if ee.hasVal != 0 else 0.0);
      } else {
        accExpr = dbExprCall(daePtr, DB_FN_PRE, dbExprVar(daePtr, vid), -1);
      }
      let bi: i32 = nBranches - 1;
      while (bi >= startIdx) {
        let be: ModEntry = modEnvLookup(branchEnvs[bi], nid) as ModEntry;
        let bExpr: ExprId = accExpr;
        if ((be as usize) != 0) {
          bExpr = be.valExprId if be.valExprId >= 0 else dbExprReal(daePtr, be.valF64 if be.hasVal != 0 else 0.0);
        }
        accExpr = dbExprIf(daePtr, condExprs[bi], bExpr, accExpr);
        bi -= 1;
      }
      let actE: ExprId = dbExprBin(daePtr, DB_OP_EQ, dbExprVar(daePtr, vid), accExpr);
      dbAddEq(daePtr, DB_EQ_WHEN, condExpr, actE, 0);
    }
    return;
  }

  let ci: CallInfo = moCallExtract(arena, stmtId);
  if (ci.isCall) {
    if (stdSliceEq(cstTextPtr(arena, ci.callee), cstTextLen(arena, ci.callee), "reinit" as usize, 6) && ci.hasArgs()) {
      let aVals: ptr<CstId> = scratchAlloc(32) as ptr<CstId>;
      let aNames: ptr<CstId> = scratchAlloc(32) as ptr<CstId>;
      if (moCollectCallArgs(arena, ci.argCont, aVals, aNames, 8) >= 2) {
        let lhsE: ExprId = moLowerExpr(st, pathId, env, aVals[0]);
        let rhsE: ExprId = moLowerExpr(st, pathId, env, aVals[1]);
        let actE: ExprId = dbExprCall(daePtr, DB_FN_REINIT, lhsE, rhsE);
        dbAddEq(daePtr, DB_EQ_WHEN, condExpr, actE, 0);
      }
    }
    return;
  }
  let b0: CstId = moFindChildRule(arena, stmtId, CST_R_COMPONENT_REFERENCE);
  let b1: CstId = moFindChildRule(arena, stmtId, CST_R_EXPRESSION);
  if (b0 >= 0 && b1 >= 0) {
    let lhsE: ExprId = moLowerExpr(st, pathId, env, b0);
    if (moHasChildTok(arena, stmtId, TOK_KW_DER)) {
      lhsE = dbExprDer(daePtr, lhsE);
    }
    let actE: ExprId = dbExprBin(daePtr, DB_OP_EQ, lhsE, moLowerExpr(st, pathId, env, b1));
    dbAddEq(daePtr, DB_EQ_WHEN, condExpr, actE, 0);
  }
}

function execAlgWhenNode(st: MoFlattenerState, pathId: PathId, env: ModEnv, whenCstId: CstId): void {
  let arena: CstArena = st.arena;
  let daePtr: usize = st.dae as usize;
  let cond0: CstId = moFindChildRule(arena, whenCstId, CST_R_EXPRESSION);
  if (cond0 < 0) return;
  let rawCond0: ExprId = moLowerExpr(st, pathId, env, cond0);
  let priorCondExpr: ExprId = rawCond0;

  let ch: CstId = cstFirstChild(arena, whenCstId);
  while (ch >= 0) {
    if (moIsRule(arena, ch, CST_R_STATEMENT)) {
      emitWhenStmtAction(st, pathId, env, rawCond0, ch);
    } else if (moIsRule(arena, ch, CST_R_ELSEWHEN_STMT_BRANCH)) {
      let cN: CstId = moFindChildRule(arena, ch, CST_R_EXPRESSION);
      if (cN >= 0) {
        let rawCond: ExprId = moLowerExpr(st, pathId, env, cN);
        let condExpr: ExprId = dbExprIf(daePtr, priorCondExpr, dbExprInt(daePtr, 0), rawCond);
        priorCondExpr = dbExprIf(daePtr, priorCondExpr, dbExprInt(daePtr, 1), rawCond);
        let sb: CstId = cstFirstChild(arena, ch);
        while (sb >= 0) {
          if (moIsRule(arena, sb, CST_R_STATEMENT)) {
            emitWhenStmtAction(st, pathId, env, condExpr, sb);
          }
          sb = cstNextSibling(arena, sb);
        }
      }
    }
    ch = cstNextSibling(arena, ch);
  }
}

function execIfStmtBranch(
  st: MoFlattenerState,
  isModel: bool,
  pathId: PathId,
  env: ModEnv,
  ifStmtId: CstId,
  branchNodeId: CstId,
  branchKind: StmtBranchKind,
  assignedVids: ptr<VarId>,
  assignedNameIds: ptr<NameId>,
  assignedCntBox: ptr<i32>,
  nameToVidMap: usize,
  ctrlBox: ptr<i32>
): void {
  let arena: CstArena = st.arena;
  switch (branchKind) {
    IfMain => {
      let s: CstId = cstFirstChild(arena, ifStmtId);
      while (s >= 0) {
        if (moIsRule(arena, s, CST_R_ELSEIF_STMT_BRANCH) || moIsTok(arena, s, TOK_KW_ELSE)) break;
        if (moIsRule(arena, s, CST_R_STATEMENT)) {
          execAlgStmtCore(st, isModel, pathId, env, s, assignedVids, assignedNameIds, assignedCntBox, nameToVidMap, ctrlBox);
          if (ctrlBox[0] != 0) break;
        }
        s = cstNextSibling(arena, s);
      }
    },
    ElseIf => {
      if (branchNodeId >= 0) {
        let s: CstId = cstFirstChild(arena, branchNodeId);
        while (s >= 0) {
          if (moIsRule(arena, s, CST_R_STATEMENT)) {
            execAlgStmtCore(st, isModel, pathId, env, s, assignedVids, assignedNameIds, assignedCntBox, nameToVidMap, ctrlBox);
            if (ctrlBox[0] != 0) break;
          }
          s = cstNextSibling(arena, s);
        }
      }
    },
    ElseBranch => {
      let s: CstId = cstFirstChild(arena, ifStmtId);
      let inElse: bool = false;
      while (s >= 0) {
        if (moIsTok(arena, s, TOK_KW_ELSE)) {
          inElse = true;
        } else if (inElse && moIsRule(arena, s, CST_R_STATEMENT)) {
          execAlgStmtCore(st, isModel, pathId, env, s, assignedVids, assignedNameIds, assignedCntBox, nameToVidMap, ctrlBox);
          if (ctrlBox[0] != 0) break;
        }
        s = cstNextSibling(arena, s);
      }
    },
    _ => {}
  }
}

function execAlgStmtCore(
  st: MoFlattenerState,
  isModel: bool,
  pathId: PathId,
  env: ModEnv,
  stmtCstId: CstId,
  assignedVids: ptr<VarId>,
  assignedNameIds: ptr<NameId>,
  assignedCntBox: ptr<i32>,
  nameToVidMap: usize,
  ctrlBox: ptr<i32>
): void {
  if (ctrlBox[0] != 0 || stmtCstId < 0) return;
  let mark: usize = scratchMark();
  defer scratchReset(mark);
  let arena: CstArena = st.arena;
  let daePtr: usize = st.dae as usize;

  if (moHasChildTok(arena, stmtCstId, TOK_KW_BREAK)) {
    ctrlBox[0] = 1;
    return;
  }
  if (moHasChildTok(arena, stmtCstId, TOK_KW_RETURN)) {
    ctrlBox[0] = 2;
    return;
  }

  let whenS: CstId = moFindChildRule(arena, stmtCstId, CST_R_WHEN_STATEMENT);
  if (whenS >= 0) {
    if (isModel) execAlgWhenNode(st, pathId, env, whenS);
    return;
  }

  let forS: CstId = moFindChildRule(arena, stmtCstId, CST_R_FOR_STATEMENT);
  if (forS >= 0) {
    let indicesN: CstId = moFindChildRule(arena, forS, CST_R_FOR_INDICES);
    let idxN: CstId = moFindChildRule(arena, indicesN, CST_R_FOR_INDEX) if indicesN >= 0 else CST_NONE;
    if (idxN < 0) return;
    let loopIdentN: CstId = cstField_name(arena as usize, idxN);
    if (loopIdentN < 0) loopIdentN = moFindChildTok(arena, idxN, LEX_IDENT);
    if (loopIdentN < 0) return;
    let rangeN: CstId = moFindChildRule(arena, idxN, CST_R_EXPRESSION);
    let loopNameId: NameId = moIntern(st, cstTextPtr(arena, loopIdentN), cstTextLen(arena, loopIdentN));
    let startV: i32 = 1;
    let stepV: i32 = 1;
    let stopV: i32 = 1;
    let uRange: CstId = moUnwrapExpr(arena, rangeN) if rangeN >= 0 else CST_NONE;
    if (uRange >= 0 && moIsRule(arena, uRange, CST_R_SIMPLE_EXPRESSION) && moHasChildTok(arena, uRange, TOK_COLON)) {
      let r0: CstId = moFindChildRule(arena, uRange, CST_R_LOGICAL_EXPR);
      let ch: CstId = cstNextSibling(arena, r0) if r0 >= 0 else CST_NONE;
      let r1: CstId = CST_NONE;
      let r2: CstId = CST_NONE;
      while (ch >= 0) {
        if (moIsRule(arena, ch, CST_R_LOGICAL_EXPR)) {
          if (r1 < 0) r1 = ch;
          else if (r2 < 0) r2 = ch;
        }
        ch = cstNextSibling(arena, ch);
      }
      startV = moEvalExpr(st.dae, moLowerExpr(st, pathId, env, r0), st.evalOkBox) as i32;
      if (r2 >= 0) {
        stepV = moEvalExpr(st.dae, moLowerExpr(st, pathId, env, r1), st.evalOkBox) as i32;
        stopV = moEvalExpr(st.dae, moLowerExpr(st, pathId, env, r2), st.evalOkBox) as i32;
      } else if (r1 >= 0) {
        stopV = moEvalExpr(st.dae, moLowerExpr(st, pathId, env, r1), st.evalOkBox) as i32;
      }
    } else if (rangeN >= 0) {
      let eCnt: i32 = moEnumLiteralCount(st, env, rangeN);
      if (eCnt > 0) {
        startV = 1;
        stepV = 1;
        stopV = eCnt;
      }
    }
    let cur: i32 = startV;
    let guard: i32 = 0;
    while (((stepV > 0 && cur <= stopV) || (stepV < 0 && cur >= stopV)) && guard < 4096) {
      guard += 1;
      moSetLoopVar(st, loopNameId, cur, true);
      let body: CstId = cstFirstChild(arena, forS);
      while (body >= 0) {
        if (moIsRule(arena, body, CST_R_STATEMENT)) {
          execAlgStmtCore(st, isModel, pathId, env, body, assignedVids, assignedNameIds, assignedCntBox, nameToVidMap, ctrlBox);
          if (ctrlBox[0] != 0) break;
        }
        body = cstNextSibling(arena, body);
      }
      if (ctrlBox[0] == 1) { ctrlBox[0] = 0; break; }
      if (ctrlBox[0] == 2) break;
      cur += stepV;
    }
    moSetLoopVar(st, loopNameId, 0, false);
    return;
  }

  let whileS: CstId = moFindChildRule(arena, stmtCstId, CST_R_WHILE_STATEMENT);
  if (whileS >= 0) {
    let condN: CstId = moFindChildRule(arena, whileS, CST_R_EXPRESSION);
    if (condN < 0) return;
    let iter: i32 = 0;
    while (iter < 10000) {
      iter += 1;
      let condE: ExprId = moLowerExpr(st, pathId, env, condN);
      let cv: f64 = moEvalExpr(st.dae, condE, st.evalOkBox);
      if (st.evalOkBox[0] == 0 || cv == 0.0) break;
      let body: CstId = cstFirstChild(arena, whileS);
      while (body >= 0) {
        if (moIsRule(arena, body, CST_R_STATEMENT)) {
          execAlgStmtCore(st, isModel, pathId, env, body, assignedVids, assignedNameIds, assignedCntBox, nameToVidMap, ctrlBox);
          if (ctrlBox[0] != 0) break;
        }
        body = cstNextSibling(arena, body);
      }
      if (ctrlBox[0] == 1) { ctrlBox[0] = 0; break; }
      if (ctrlBox[0] == 2) break;
    }
    return;
  }

  let ifS: CstId = moFindChildRule(arena, stmtCstId, CST_R_IF_STATEMENT);
  if (ifS >= 0) {
    let condNodes: ptr<CstId> = scratchAlloc(32 * 4) as ptr<CstId>;
    let brNodes: ptr<CstId> = scratchAlloc(32 * 4) as ptr<CstId>;
    let brKinds: ptr<i32> = scratchAlloc(32 * 4) as ptr<i32>;
    let nBranches: i32 = 0;
    let hasElse: bool = false;
    let ch: CstId = cstFirstChild(arena, ifS);
    while (ch >= 0 && nBranches < 32) {
      if (moIsRule(arena, ch, CST_R_EXPRESSION) && nBranches == 0) {
        condNodes[0] = ch;
        brNodes[0] = ifS;
        brKinds[0] = 0;
        nBranches = 1;
      } else if (moIsRule(arena, ch, CST_R_ELSEIF_STMT_BRANCH)) {
        let cN: CstId = moFindChildRule(arena, ch, CST_R_EXPRESSION);
        if (cN >= 0) {
          condNodes[nBranches] = cN;
          brNodes[nBranches] = ch;
          brKinds[nBranches] = 1;
          nBranches += 1;
        }
      } else if (moIsTok(arena, ch, TOK_KW_ELSE)) {
        hasElse = true;
      }
      ch = cstNextSibling(arena, ch);
    }

    let startIdx: i32 = 0;
    let condExprs: ptr<ExprId> = scratchAlloc(32 * 4) as ptr<ExprId>;
    while (startIdx < nBranches) {
      let ce: ExprId = moLowerExpr(st, pathId, env, condNodes[startIdx]);
      condExprs[startIdx] = ce;
      let cv: f64 = moEvalExpr(st.dae, ce, st.evalOkBox);
      if (st.evalOkBox[0] == 0) break;
      if (cv != 0.0) {
        let bk: StmtBranchKind = StmtBranchKind.IfMain if brKinds[startIdx] == 0 else StmtBranchKind.ElseIf;
        execIfStmtBranch(st, isModel, pathId, env, ifS, brNodes[startIdx], bk, assignedVids, assignedNameIds, assignedCntBox, nameToVidMap, ctrlBox);
        return;
      }
      startIdx += 1;
    }
    if (startIdx == nBranches) {
      if (hasElse) {
        execIfStmtBranch(st, isModel, pathId, env, ifS, ifS, StmtBranchKind.ElseBranch, assignedVids, assignedNameIds, assignedCntBox, nameToVidMap, ctrlBox);
      }
      return;
    }

    let branchEnvs: ptr<usize> = scratchAlloc(32 * 8) as ptr<usize>;
    let seenNames: usize = hashMapU64New(0, 32);
    let modNames: ptr<NameId> = scratchAlloc(128 * 4) as ptr<NameId>;
    let modCntBox: ptr<i32> = scratchAlloc(4) as ptr<i32>;
    modCntBox[0] = 0;
    let dummyCtrl: ptr<i32> = scratchAlloc(4) as ptr<i32>;

    for (let bi: i32 = startIdx; bi < nBranches; bi += 1) {
      if (bi > startIdx) condExprs[bi] = moLowerExpr(st, pathId, env, condNodes[bi]);
      let bEnv: ModEnv = modEnvNew(env as usize) as ModEnv;
      branchEnvs[bi] = bEnv as usize;
      dummyCtrl[0] = 0;
      let bk: StmtBranchKind = StmtBranchKind.IfMain if brKinds[bi] == 0 else StmtBranchKind.ElseIf;
      execIfStmtBranch(st, isModel, pathId, bEnv, ifS, brNodes[bi], bk, assignedVids, assignedNameIds, assignedCntBox, nameToVidMap, dummyCtrl);
      collectBranchModifiedNames(bEnv, seenNames, modNames, modCntBox, 128);
    }
    let elseEnv: ModEnv = modEnvNew(env as usize) as ModEnv;
    if (hasElse) {
      dummyCtrl[0] = 0;
      execIfStmtBranch(st, isModel, pathId, elseEnv, ifS, ifS, StmtBranchKind.ElseBranch, assignedVids, assignedNameIds, assignedCntBox, nameToVidMap, dummyCtrl);
      collectBranchModifiedNames(elseEnv, seenNames, modNames, modCntBox, 128);
    }

    let nMod: i32 = modCntBox[0];
    for (let mi: i32 = 0; mi < nMod; mi += 1) {
      let nid: NameId = modNames[mi];
      let accExpr: ExprId = EXPR_NONE;
      let ee: ModEntry = modEnvLookup(elseEnv as usize, nid) as ModEntry;
      if ((ee as usize) != 0) {
        accExpr = ee.valExprId if ee.valExprId >= 0 else dbExprReal(daePtr, ee.valF64 if ee.hasVal != 0 else 0.0);
      } else {
        let pe: ModEntry = modEnvLookup(env as usize, nid) as ModEntry;
        if ((pe as usize) != 0) {
          accExpr = pe.valExprId if pe.valExprId >= 0 else dbExprReal(daePtr, pe.valF64 if pe.hasVal != 0 else 0.0);
        } else if (isModel) {
          let mVid: VarId = hashMapU64Get(nameToVidMap, nid as u64, -1i64) as VarId;
          accExpr = dbExprVar(daePtr, mVid) if mVid >= 0 else dbExprReal(daePtr, 0.0);
        } else {
          accExpr = dbExprReal(daePtr, 0.0);
        }
      }
      let bi: i32 = nBranches - 1;
      while (bi >= startIdx) {
        let be: ModEntry = modEnvLookup(branchEnvs[bi], nid) as ModEntry;
        let bExpr: ExprId = accExpr;
        if ((be as usize) != 0) {
          bExpr = be.valExprId if be.valExprId >= 0 else dbExprReal(daePtr, be.valF64 if be.hasVal != 0 else 0.0);
        }
        accExpr = dbExprIf(daePtr, condExprs[bi], bExpr, accExpr);
        bi -= 1;
      }
      modEnvSet(env as usize, nid, 0, 0, 0.0, accExpr, CLASS_NONE, 0);
    }
    return;
  }

  // Tuple multi-output assignment `(a, b) := f(x)`
  let oelN: CstId = moFindChildRule(arena, stmtCstId, CST_R_OUTPUT_EXPRESSION_LIST);
  let fnCallN: CstId = moFindChildRule(arena, stmtCstId, CST_R_FUNCTION_CALL);
  if (oelN >= 0 && fnCallN >= 0) {
    let ci: CallInfo = moCallExtract(arena, fnCallN);
    let fnClsId: ClassId = moLookupClassWithRedecl(st, st.curScopeClassId, env, cstTextPtr(arena, ci.callee), cstTextLen(arena, ci.callee)) if ci.isCall else CLASS_NONE;
    if (fnClsId >= 0 && moIsFunctionClass(st.tbl, fnClsId)) {
      let outExprs: ptr<ExprId> = scratchAlloc(16 * 4) as ptr<ExprId>;
      let nOut: i32 = moEvalUserFunctionMulti(st, pathId, env, fnClsId, ci.argCont, outExprs, 16);
      let lc: CstId = cstFirstChild(arena, oelN);
      let idx: i32 = 0;
      while (lc >= 0 && idx < nOut) {
        if (moIsRule(arena, lc, CST_R_OPT_EXPR)) {
          let innerE: CstId = moFindChildRule(arena, lc, CST_R_EXPRESSION);
          if (innerE >= 0) {
            let lb: StdBuf = stdBufNew(64) as StdBuf;
            if (moBuildRefBuf(st, pathId, env, innerE, lb)) {
              let lbPtr: usize = stdBufDataPtr(lb as usize);
              let lbLen: i32 = stdBufLen(lb as usize);
              let lId: NameId = moIntern(st, lbPtr, lbLen);
              let ve: ExprId = outExprs[idx];
              let vf: f64 = moEvalExpr(st.dae, ve, st.evalOkBox);
              modEnvSet(env as usize, lId, 0, st.evalOkBox[0], vf, ve, CLASS_NONE, 0);
              if (isModel) {
                let vid: VarId = moResolveVarId(st, pathId, lbPtr, lbLen);
                if (vid >= 0) {
                  hashMapU64Set(nameToVidMap, lId as u64, vid as i64);
                  recordAssignedVar(vid, lId, assignedVids, assignedNameIds, assignedCntBox);
                }
              }
            }
          }
          idx += 1;
        }
        lc = cstNextSibling(arena, lc);
      }
      return;
    }
  }

  // Statement call (`comp_ref function_call_args`)
  let ci: CallInfo = moCallExtract(arena, stmtCstId);
  if (ci.isCall) {
    if (isModel && ci.hasArgs()) {
      let aVals: ptr<CstId> = scratchAlloc(32) as ptr<CstId>;
      let aNames: ptr<CstId> = scratchAlloc(32) as ptr<CstId>;
      let aCnt: i32 = moCollectCallArgs(arena, ci.argCont, aVals, aNames, 8);
      if (aCnt > 0) {
        let cp: usize = cstTextPtr(arena, ci.callee);
        let cl: i32 = cstTextLen(arena, ci.callee);
        if (stdSliceEq(cp, cl, "assert" as usize, 6)) {
          dbAddEq(daePtr, DB_EQ_ASSERT, moLowerExpr(st, pathId, env, aVals[0]), dbExprReal(daePtr, 0.0), 0);
        } else if (stdSliceEq(cp, cl, "terminate" as usize, 9)) {
          dbAddEq(daePtr, DB_EQ_ASSERT, dbExprReal(daePtr, 0.0), dbExprReal(daePtr, 0.0), 0);
        }
      }
    }
    return;
  }

  // Assignment statement (`comp_ref := expr`)
  let lhsN: CstId = moFindChildRule(arena, stmtCstId, CST_R_COMPONENT_REFERENCE);
  let rhsN: CstId = moFindChildRule(arena, stmtCstId, CST_R_EXPRESSION);
  if (lhsN < 0 || rhsN < 0) return;

  // Record / operator record assignment
  let recCls: ClassId = moInferExprRecordClass(st, pathId, env, lhsN);
  if (recCls < 0) recCls = moInferExprRecordClass(st, pathId, env, rhsN);
  if (recCls >= 0) {
    let lb: StdBuf = stdBufNew(64) as StdBuf;
    if (moBuildRefBuf(st, pathId, env, lhsN, lb)) {
      let lbLen: i32 = stdBufLen(lb as usize);
      let lbPtr: usize = stdBufDataPtr(lb as usize);
      let fNames: ptr<NameId> = scratchAlloc(64 * 4) as ptr<NameId>;
      let fExprs: ptr<ExprId> = scratchAlloc(64 * 4) as ptr<ExprId>;
      let fc: i32 = moEvalRecordExpr(st, pathId, env, rhsN, recCls, fNames, fExprs, 64);
      if (fc > 0) {
        for (let i: i32 = 0; i < fc; i += 1) {
          let qb: StdBuf = stdBufNew(lbLen + 32) as StdBuf;
          stdBufSlice(qb as usize, lbPtr, lbLen);
          stdBufByte(qb as usize, 46);
          appendInternedFieldName(st.dae, fNames[i], qb);
          let qbPtr: usize = stdBufDataPtr(qb as usize);
          let qbLen: i32 = stdBufLen(qb as usize);
          let fId: NameId = moIntern(st, qbPtr, qbLen);
          let ve: ExprId = fExprs[i];
          let vf: f64 = moEvalExpr(st.dae, ve, st.evalOkBox);
          modEnvSet(env as usize, fId, 0, st.evalOkBox[0], vf, ve, CLASS_NONE, 0);
          if (isModel) {
            let vid: VarId = moResolveVarId(st, pathId, qbPtr, qbLen);
            if (vid >= 0) {
              hashMapU64Set(nameToVidMap, fId as u64, vid as i64);
              recordAssignedVar(vid, fId, assignedVids, assignedNameIds, assignedCntBox);
            }
          }
        }
        return;
      }
    }
  }

  // Scalar / array-element / member assignment
  let lhsBuf: StdBuf = stdBufNew(64) as StdBuf;
  let lhsId: NameId = NAME_NONE;
  if (moBuildRefBuf(st, pathId, env, lhsN, lhsBuf)) {
    lhsId = moIntern(st, stdBufDataPtr(lhsBuf as usize), stdBufLen(lhsBuf as usize));
  } else {
    lhsId = moIntern(st, cstTextPtr(arena, lhsN), cstTextLen(arena, lhsN));
  }
  let rhsE: ExprId = moLowerExpr(st, pathId, env, rhsN);
  let vf: f64 = moEvalExpr(st.dae, rhsE, st.evalOkBox);
  modEnvSet(env as usize, lhsId, 0, st.evalOkBox[0], vf, rhsE, CLASS_NONE, 0);
  if (isModel) {
    let vid: VarId = moResolveVarId(st, pathId, stdBufDataPtr(lhsBuf as usize), stdBufLen(lhsBuf as usize));
    if (vid >= 0) {
      hashMapU64Set(nameToVidMap, lhsId as u64, vid as i64);
      recordAssignedVar(vid, lhsId, assignedVids, assignedNameIds, assignedCntBox);
    }
  }
}

export function moExecModelAlgSection(
  st: MoFlattenerState,
  pathId: PathId,
  env: ModEnv,
  algSecCstId: CstId,
  isInitial: i32
): void {
  let mark: usize = scratchMark();
  defer scratchReset(mark);
  let arena: CstArena = st.arena;
  let daePtr: usize = st.dae as usize;
  let algEnv: ModEnv = modEnvNew(env as usize) as ModEnv;
  let assignedVids: ptr<VarId> = scratchAlloc(512 * 4) as ptr<VarId>;
  let assignedNameIds: ptr<NameId> = scratchAlloc(512 * 4) as ptr<NameId>;
  let assignedCntBox: ptr<i32> = scratchAlloc(4) as ptr<i32>;
  assignedCntBox[0] = 0;
  let nameToVidMap: usize = hashMapU64New(0, 64);
  let ctrlBox: ptr<i32> = scratchAlloc(4) as ptr<i32>;
  ctrlBox[0] = 0;

  let stmt: CstId = cstFirstChild(arena, algSecCstId);
  while (stmt >= 0) {
    if (moIsRule(arena, stmt, CST_R_STATEMENT)) {
      execAlgStmtCore(st, true, pathId, algEnv, stmt, assignedVids, assignedNameIds, assignedCntBox, nameToVidMap, ctrlBox);
      if (ctrlBox[0] == 2) break;
    }
    stmt = cstNextSibling(arena, stmt);
  }

  let eqK: i32 = DB_EQ_INITIAL if isInitial != 0 else DB_EQ_SIMPLE;
  let nAssigned: i32 = assignedCntBox[0];
  for (let i: i32 = 0; i < nAssigned; i += 1) {
    let vid: VarId = assignedVids[i];
    let nid: NameId = assignedNameIds[i];
    let me: ModEntry = modEnvLookup(algEnv as usize, nid) as ModEntry;
    if ((me as usize) != 0) {
      let rhsE: ExprId = me.valExprId if me.valExprId >= 0 else dbExprReal(daePtr, me.valF64 if me.hasVal != 0 else 0.0);
      dbAddEq(daePtr, eqK, dbExprVar(daePtr, vid), rhsE, isInitial);
    }
  }
}

function evalUserFnArgsMulti(
  st: MoFlattenerState,
  callerPathId: PathId,
  callerEnv: ModEnv,
  fnClsId: ClassId,
  aVals: ptr<CstId>,
  aNames: ptr<CstId>,
  argCnt: i32,
  outExprs: ptr<ExprId>,
  maxOut: i32
): i32 {
  let mark: usize = scratchMark();
  defer scratchReset(mark);
  let arena: CstArena = st.arena;
  let daePtr: usize = st.dae as usize;
  let resolvedFnClsId: ClassId = moResolveClassAlias(st.tbl, fnClsId);
  let fce: MoClassEntry = moClassEntry(st.tbl, resolvedFnClsId);
  if ((fce as usize) == 0 || st.fnDepth >= 12) return 0;
  st.fnDepth += 1;
  let prevScopeCls: ClassId = st.curScopeClassId;
  st.curScopeClassId = resolvedFnClsId;

  let fnEnv: ModEnv = modEnvNew(0) as ModEnv;
  let posIdx: i32 = 0;
  let outNames: ptr<NameId> = scratchAlloc(16 * 4) as ptr<NameId>;
  let outRecCls: ptr<ClassId> = scratchAlloc(16 * 4) as ptr<ClassId>;
  let outNamePtrs: ptr<usize> = scratchAlloc(16 * 8) as ptr<usize>;
  let outNameLens: ptr<i32> = scratchAlloc(16 * 4) as ptr<i32>;
  let outCnt: i32 = 0;

  let sec: ClassSections = moCollectClassSections(arena, fce.cstNodeId, 16);
  let hasAlg: bool = sec.algCount > 0;
  let hasExternal: bool = sec.extCount > 0;

  for (let li: i32 = 0; li < sec.elCount; li += 1) {
    let elem: CstId = cstFirstChild(arena, sec.elLists[li]);
    while (elem >= 0) {
      if (moIsRule(arena, elem, CST_R_ELEMENT)) {
        let cc: CstId = moFindChildRule(arena, elem, CST_R_COMPONENT_CLAUSE);
        if (cc >= 0) {
          let pfx: CompFlags = moCompClauseFlags(arena, cc, elem, sec.elProt[li]);
          let typeN: CstId = moCompClauseType(arena, cc);
          let cl: CstId = moFindChildRule(arena, cc, CST_R_COMPONENT_LIST);
          let cd: CstId = cstFirstChild(arena, cl) if cl >= 0 else CST_NONE;
          while (cd >= 0) {
            if (moIsRule(arena, cd, CST_R_COMPONENT_DECLARATION)) {
              let nameN: CstId = moDeclNameNode(arena, cd);
              if (nameN >= 0) {
                let np: usize = cstTextPtr(arena, nameN);
                let nl: i32 = cstTextLen(arena, nameN);
                let nid: NameId = moIntern(st, np, nl);
                if ((pfx & MO_PFX_OUTPUT) != 0 && outCnt < 16) {
                  let oCls: ClassId = moLookupClassWithRedecl(st, resolvedFnClsId, callerEnv, cstTextPtr(arena, typeN), cstTextLen(arena, typeN)) if typeN >= 0 else CLASS_NONE;
                  if (oCls < 0 && typeN >= 0) oCls = lookupOperatorEnclosingRec(st, resolvedFnClsId, cstTextPtr(arena, typeN), cstTextLen(arena, typeN));
                  if (oCls >= 0) oCls = moResolveClassAlias(st.tbl, oCls);
                  outNames[outCnt] = nid;
                  outRecCls[outCnt] = oCls if (oCls >= 0 && moIsRecordClass(st.tbl, oCls)) else CLASS_NONE;
                  outNamePtrs[outCnt] = np;
                  outNameLens[outCnt] = nl;
                  outCnt += 1;
                }

                if ((pfx & MO_PFX_INPUT) != 0) {
                  let argValN: CstId = CST_NONE;
                  for (let ai: i32 = 0; ai < argCnt; ai += 1) {
                    if (aNames[ai] >= 0 && stdSliceEq(cstTextPtr(arena, aNames[ai]), cstTextLen(arena, aNames[ai]), np, nl)) {
                      argValN = aVals[ai];
                      break;
                    }
                  }
                  if (argValN < 0) {
                    while (posIdx < argCnt && aNames[posIdx] >= 0) posIdx += 1;
                    if (posIdx < argCnt) {
                      argValN = aVals[posIdx];
                      posIdx += 1;
                    }
                  }
                  if (argValN >= 0) {
                    let tp: usize = cstTextPtr(arena, typeN) if typeN >= 0 else 0;
                    let tl: i32 = cstTextLen(arena, typeN) if typeN >= 0 else 0;
                    let recCls: ClassId = moLookupClassWithRedecl(st, resolvedFnClsId, callerEnv, tp, tl) if tl > 0 else CLASS_NONE;
                    if (recCls < 0 && tl > 0) recCls = lookupOperatorEnclosingRec(st, resolvedFnClsId, tp, tl);
                    if (recCls >= 0 && moIsRecordClass(st.tbl, recCls)) {
                      st.curScopeClassId = prevScopeCls;
                      let fNames: ptr<NameId> = scratchAlloc(64 * 4) as ptr<NameId>;
                      let fExprs: ptr<ExprId> = scratchAlloc(64 * 4) as ptr<ExprId>;
                      let fc: i32 = moEvalRecordExpr(st, callerPathId, callerEnv, argValN, recCls, fNames, fExprs, 64);
                      st.curScopeClassId = resolvedFnClsId;
                      if (fc > 0) {
                        bindRecordFieldsToEnv(st, fnEnv, np, nl, fNames, fExprs, fc);
                      }
                    } else {
                      st.curScopeClassId = prevScopeCls;
                      let ve: ExprId = moLowerExpr(st, callerPathId, callerEnv, argValN);
                      st.curScopeClassId = resolvedFnClsId;
                      let vf: f64 = moEvalExpr(st.dae, ve, st.evalOkBox);
                      modEnvSet(fnEnv as usize, nid, 0, st.evalOkBox[0], vf, ve, CLASS_NONE, 0);
                    }
                  } else {
                    let bCh: CstId = moModBindingExpr(arena, moDeclMod(arena, cd));
                    if (bCh >= 0) {
                      let ve: ExprId = moLowerExpr(st, PATH_NONE, fnEnv, bCh);
                      let vf: f64 = moEvalExpr(st.dae, ve, st.evalOkBox);
                      modEnvSet(fnEnv as usize, nid, 0, st.evalOkBox[0], vf, ve, CLASS_NONE, 0);
                    }
                  }
                } else {
                  let bCh: CstId = moModBindingExpr(arena, moDeclMod(arena, cd));
                  if (bCh >= 0) {
                    let ve: ExprId = moLowerExpr(st, PATH_NONE, fnEnv, bCh);
                    let vf: f64 = moEvalExpr(st.dae, ve, st.evalOkBox);
                    modEnvSet(fnEnv as usize, nid, 0, st.evalOkBox[0], vf, ve, CLASS_NONE, 0);
                  }
                }
              }
            }
            cd = cstNextSibling(arena, cd);
          }
        }
      }
      elem = cstNextSibling(arena, elem);
    }
  }

  // Handle external builtin/C function with no algorithm section
  if (!hasAlg && hasExternal) {
    let fnNameN: CstId = moClassNameNode(arena, fce.cstNodeId);
    if (fnNameN >= 0 && argCnt > 0) {
      let fnP: usize = cstTextPtr(arena, fnNameN);
      let fnL: i32 = cstTextLen(arena, fnNameN);
      st.curScopeClassId = prevScopeCls;
      let a0E: ExprId = moLowerExpr(st, callerPathId, callerEnv, aVals[0]);
      let a1E: ExprId = moLowerExpr(st, callerPathId, callerEnv, aVals[1]) if argCnt > 1 else EXPR_NONE;
      st.curScopeClassId = resolvedFnClsId;
      let bCall: ExprId = lowerBuiltinMathByName(st.dae, fnP, fnL, a0E, a1E);
      if (bCall >= 0) {
        outExprs[0] = bCall;
        st.curScopeClassId = prevScopeCls;
        st.fnDepth -= 1;
        return 1;
      }
    }
    st.curScopeClassId = prevScopeCls;
    st.fnDepth -= 1;
    let resCnt: i32 = (outCnt if outCnt < maxOut else maxOut) if outCnt > 0 else 1;
    for (let i: i32 = 0; i < resCnt; i += 1) outExprs[i] = dbExprReal(daePtr, 0.0);
    return resCnt;
  }

  let ctrlBox: ptr<i32> = scratchAlloc(4) as ptr<i32>;
  ctrlBox[0] = 0;
  for (let ai: i32 = 0; ai < sec.algCount; ai += 1) {
    let s: CstId = cstFirstChild(arena, sec.algSecs[ai]);
    while (s >= 0) {
      if (moIsRule(arena, s, CST_R_STATEMENT)) {
        execAlgStmtCore(st, false, PATH_NONE, fnEnv, s, 0 as ptr<VarId>, 0 as ptr<NameId>, 0 as ptr<i32>, 0, ctrlBox);
        if (ctrlBox[0] == 2) break;
      }
      s = cstNextSibling(arena, s);
    }
    if (ctrlBox[0] == 2) break;
  }

  let resCnt: i32 = 0;
  for (let i: i32 = 0; i < outCnt && resCnt < maxOut; i += 1) {
    if (outRecCls[i] >= 0) {
      let fNames: ptr<NameId> = scratchAlloc(64 * 4) as ptr<NameId>;
      let fc: i32 = moCollectRecordFields(st, outRecCls[i], fNames, 0 as ptr<CstId>, 0 as ptr<ClassId>, 64);
      for (let j: i32 = 0; j < fc && resCnt < maxOut; j += 1) {
        let qb: StdBuf = stdBufNew(outNameLens[i] + 32) as StdBuf;
        stdBufSlice(qb as usize, outNamePtrs[i], outNameLens[i]);
        stdBufByte(qb as usize, 46);
        appendInternedFieldName(st.dae, fNames[j], qb);
        let oe: ModEntry = modEnvLookup(fnEnv as usize, moIntern(st, stdBufDataPtr(qb as usize), stdBufLen(qb as usize))) as ModEntry;
        if ((oe as usize) != 0) {
          outExprs[resCnt] = oe.valExprId if oe.valExprId >= 0 else dbExprReal(daePtr, oe.valF64 if oe.hasVal != 0 else 0.0);
        } else {
          outExprs[resCnt] = dbExprReal(daePtr, 0.0);
        }
        resCnt += 1;
      }
    } else {
      let oe: ModEntry = modEnvLookup(fnEnv as usize, outNames[i]) as ModEntry;
      if ((oe as usize) != 0) {
        outExprs[resCnt] = oe.valExprId if oe.valExprId >= 0 else dbExprReal(daePtr, oe.valF64 if oe.hasVal != 0 else 0.0);
      } else {
        outExprs[resCnt] = dbExprReal(daePtr, 0.0);
      }
      resCnt += 1;
    }
  }
  st.curScopeClassId = prevScopeCls;
  st.fnDepth -= 1;
  return resCnt;
}

export function moEvalUserFunctionMulti(
  st: MoFlattenerState,
  callerPathId: PathId,
  callerEnv: ModEnv,
  fnClsId: ClassId,
  argContCstId: CstId,
  outExprs: ptr<ExprId>,
  maxOut: i32
): i32 {
  let mark: usize = scratchMark();
  defer scratchReset(mark);
  let aVals: ptr<CstId> = scratchAlloc(64 * 4) as ptr<CstId>;
  let aNames: ptr<CstId> = scratchAlloc(64 * 4) as ptr<CstId>;
  let argCnt: i32 = moCollectCallArgs(st.arena, argContCstId, aVals, aNames, 64) if argContCstId >= 0 else 0;
  return evalUserFnArgsMulti(st, callerPathId, callerEnv, fnClsId, aVals, aNames, argCnt, outExprs, maxOut);
}

function lowerBuiltinMathByName(dae: DaeBuilder, cp: usize, cl: i32, a0: ExprId, a1: ExprId): ExprId {
  let daePtr: usize = dae as usize;
  if (cl > 1 && load<u8>(cp) == (46u8)) { cp += 1; cl -= 1; }
  if (stdSliceEq(cp, cl, "sin" as usize, 3)) return dbExprCall(daePtr, DB_FN_SIN, a0, -1);
  if (stdSliceEq(cp, cl, "cos" as usize, 3)) return dbExprCall(daePtr, DB_FN_COS, a0, -1);
  if (stdSliceEq(cp, cl, "tan" as usize, 3)) return dbExprCall(daePtr, DB_FN_TAN, a0, -1);
  if (stdSliceEq(cp, cl, "asin" as usize, 4)) return dbExprCall(daePtr, DB_FN_ASIN, a0, -1);
  if (stdSliceEq(cp, cl, "acos" as usize, 4)) return dbExprCall(daePtr, DB_FN_ACOS, a0, -1);
  if (stdSliceEq(cp, cl, "atan" as usize, 4)) return dbExprCall(daePtr, DB_FN_ATAN, a0, -1);
  if (stdSliceEq(cp, cl, "atan2" as usize, 5)) return dbExprCall(daePtr, DB_FN_ATAN2, a0, a1 if a1 >= 0 else dbExprReal(daePtr, 1.0));
  if (stdSliceEq(cp, cl, "sinh" as usize, 4)) return dbExprCall(daePtr, DB_FN_SINH, a0, -1);
  if (stdSliceEq(cp, cl, "cosh" as usize, 4)) return dbExprCall(daePtr, DB_FN_COSH, a0, -1);
  if (stdSliceEq(cp, cl, "tanh" as usize, 4)) return dbExprCall(daePtr, DB_FN_TANH, a0, -1);
  if (stdSliceEq(cp, cl, "exp" as usize, 3)) return dbExprCall(daePtr, DB_FN_EXP, a0, -1);
  if (stdSliceEq(cp, cl, "log" as usize, 3)) return dbExprCall(daePtr, DB_FN_LOG, a0, -1);
  if (stdSliceEq(cp, cl, "sqrt" as usize, 4)) return dbExprCall(daePtr, DB_FN_SQRT, a0, -1);
  if (stdSliceEq(cp, cl, "abs" as usize, 3)) return dbExprCall(daePtr, DB_FN_ABS, a0, -1);
  if (stdSliceEq(cp, cl, "floor" as usize, 5)) return dbExprCall(daePtr, DB_FN_FLOOR, a0, -1);
  if (stdSliceEq(cp, cl, "ceil" as usize, 4)) return dbExprCall(daePtr, DB_FN_CEIL, a0, -1);
  if (stdSliceEq(cp, cl, "sign" as usize, 4)) return dbExprCall(daePtr, DB_FN_SIGN, a0, -1);
  if (stdSliceEq(cp, cl, "mod" as usize, 3)) return dbExprCall(daePtr, DB_FN_MOD, a0, a1 if a1 >= 0 else dbExprReal(daePtr, 1.0));
  if (stdSliceEq(cp, cl, "rem" as usize, 3)) return dbExprCall(daePtr, DB_FN_REM, a0, a1 if a1 >= 0 else dbExprReal(daePtr, 1.0));
  if (stdSliceEq(cp, cl, "min" as usize, 3) && a1 >= 0) return dbExprCall(daePtr, DB_FN_MIN, a0, a1);
  if (stdSliceEq(cp, cl, "max" as usize, 3) && a1 >= 0) return dbExprCall(daePtr, DB_FN_MAX, a0, a1);
  return EXPR_NONE;
}

function evalUserFunctionCall(
  st: MoFlattenerState,
  callerPathId: PathId,
  callerEnv: ModEnv,
  fnClsId: ClassId,
  argContCstId: CstId
): ExprId {
  let mark: usize = scratchMark();
  defer scratchReset(mark);
  let outBox: ptr<ExprId> = scratchAlloc(16) as ptr<ExprId>;
  let n: i32 = moEvalUserFunctionMulti(st, callerPathId, callerEnv, fnClsId, argContCstId, outBox, 4);
  return outBox[0] if n > 0 else dbExprReal(st.dae as usize, 0.0);
}

let gConstResolveDepth: i32 = 0;
let gConstVisitCls: ptr<i32> = 0 as ptr<i32>;
let gConstVisitName: ptr<i32> = 0 as ptr<i32>;

function constResolveEnter(st: MoFlattenerState, clsId: ClassId, nameId: NameId, nodeId: CstId): bool {
  if (gConstResolveDepth >= 16) return false;
  if ((gConstVisitCls as usize) == 0) {
    gConstVisitCls = stdAlloc(16 * 4) as ptr<i32>;
    gConstVisitName = stdAlloc(16 * 4) as ptr<i32>;
  }
  for (let i: i32 = 0; i < gConstResolveDepth; i += 1) {
    if (gConstVisitCls[i] == clsId && gConstVisitName[i] == nameId) {
      diagBufEmit(
        st.dae.diagBufPtr,
        4017,
        cstStart(st.arena, nodeId),
        cstEnd(st.arena, nodeId),
        "Cyclically dependent constants or parameters found in scope." as usize,
        60
      );
      return false;
    }
  }
  gConstVisitCls[gConstResolveDepth] = clsId;
  gConstVisitName[gConstResolveDepth] = nameId;
  gConstResolveDepth += 1;
  return true;
}

function constResolveLeave(): void {
  if (gConstResolveDepth > 0) gConstResolveDepth -= 1;
}

function tryResolveCompConstInClass(
  st: MoFlattenerState,
  clsId: ClassId,
  pathId: PathId,
  env: ModEnv,
  namePtr: usize,
  nameLen: i32,
  depth: i32
): ExprId {
  if (depth > 8 || gConstResolveDepth >= 16 || clsId < 0) return EXPR_NONE;
  let mark: usize = scratchMark();
  defer scratchReset(mark);
  let arena: CstArena = st.arena;
  let ce: MoClassEntry = moClassEntry(st.tbl, clsId);
  if ((ce as usize) == 0) return EXPR_NONE;

  let sec: ClassSections = moCollectClassSections(arena, ce.cstNodeId, 16);

  for (let li: i32 = 0; li < sec.elCount; li += 1) {
    let elem: CstId = cstFirstChild(arena, sec.elLists[li]);
    while (elem >= 0) {
      if (moIsRule(arena, elem, CST_R_ELEMENT)) {
        let cc: CstId = moFindChildRule(arena, elem, CST_R_COMPONENT_CLAUSE);
        if (cc >= 0 && (moCompClauseFlags(arena, cc, elem, sec.elProt[li]) & (MO_PFX_PARAM | MO_PFX_CONST)) != 0) {
          let cl: CstId = moFindChildRule(arena, cc, CST_R_COMPONENT_LIST);
          let cd: CstId = cstFirstChild(arena, cl) if cl >= 0 else CST_NONE;
          while (cd >= 0) {
            if (moIsRule(arena, cd, CST_R_COMPONENT_DECLARATION)) {
              let fnN: CstId = moDeclNameNode(arena, cd);
              if (fnN >= 0 && stdSliceEq(cstTextPtr(arena, fnN), cstTextLen(arena, fnN), namePtr, nameLen)) {
                let bCh: CstId = moModBindingExpr(arena, moDeclMod(arena, cd));
                if (bCh >= 0) {
                  let cid: NameId = moIntern(st, namePtr, nameLen);
                  if (!constResolveEnter(st, clsId, cid, cd)) return EXPR_NONE;
                  let prevScope: ClassId = st.curScopeClassId;
                  st.curScopeClassId = clsId;
                  let res: ExprId = moLowerExpr(st, pathId, env, bCh);
                  st.curScopeClassId = prevScope;
                  constResolveLeave();
                  return res;
                }
                return EXPR_NONE;
              }
            }
            cd = cstNextSibling(arena, cd);
          }
        }
      }
      elem = cstNextSibling(arena, elem);
    }
  }

  for (let li: i32 = 0; li < sec.elCount; li += 1) {
    let elem: CstId = cstFirstChild(arena, sec.elLists[li]);
    while (elem >= 0) {
      if (moIsRule(arena, elem, CST_R_ELEMENT)) {
        let ext: CstId = moFindChildRule(arena, elem, CST_R_EXTENDS_CLAUSE);
        if (ext >= 0) {
          let bRef: CstId = cstField_type(arena as usize, ext);
          if (bRef >= 0) {
            let bCls: ClassId = moLookupClass(st.tbl, clsId, cstTextPtr(arena, bRef), cstTextLen(arena, bRef));
            if (bCls >= 0) {
              let hit: ExprId = tryResolveCompConstInClass(st, bCls, pathId, env, namePtr, nameLen, depth + 1);
              if (hit >= 0) return hit;
            }
          }
        }
      }
      elem = cstNextSibling(arena, elem);
    }
  }
  return EXPR_NONE;
}

function findCompDeclInClassRec(
  st: MoFlattenerState,
  clsId: ClassId,
  namePtr: usize,
  nameLen: i32,
  outTypeClsBox: ptr<ClassId>,
  outModBox: ptr<CstId>,
  depth: i32
): bool {
  if (depth > 8 || clsId < 0) return false;
  let arena: CstArena = st.arena;
  let ce: MoClassEntry = moClassEntry(st.tbl, clsId);
  if ((ce as usize) == 0) return false;
  let sec: ClassSections = moCollectClassSections(arena, ce.cstNodeId, 16);
  for (let li: i32 = 0; li < sec.elCount; li += 1) {
    let elem: CstId = cstFirstChild(arena, sec.elLists[li]);
    while (elem >= 0) {
      if (moIsRule(arena, elem, CST_R_ELEMENT)) {
        let cc: CstId = moFindChildRule(arena, elem, CST_R_COMPONENT_CLAUSE);
        if (cc >= 0) {
          let cl: CstId = moFindChildRule(arena, cc, CST_R_COMPONENT_LIST);
          let cd: CstId = cstFirstChild(arena, cl) if cl >= 0 else CST_NONE;
          while (cd >= 0) {
            if (moIsRule(arena, cd, CST_R_COMPONENT_DECLARATION)) {
              let fnN: CstId = moDeclNameNode(arena, cd);
              if (fnN >= 0 && stdSliceEq(cstTextPtr(arena, fnN), cstTextLen(arena, fnN), namePtr, nameLen)) {
                outModBox[0] = moDeclMod(arena, cd);
                let tId: CstId = moCompClauseType(arena, cc);
                if (tId >= 0) {
                  let tc: ClassId = moLookupClass(st.tbl, clsId, cstTextPtr(arena, tId), cstTextLen(arena, tId));
                  outTypeClsBox[0] = moResolveClassAlias(st.tbl, tc) if tc >= 0 else CLASS_NONE;
                } else {
                  outTypeClsBox[0] = CLASS_NONE;
                }
                return true;
              }
            }
            cd = cstNextSibling(arena, cd);
          }
        }
      }
      elem = cstNextSibling(arena, elem);
    }
  }
  for (let li: i32 = 0; li < sec.elCount; li += 1) {
    let elem: CstId = cstFirstChild(arena, sec.elLists[li]);
    while (elem >= 0) {
      if (moIsRule(arena, elem, CST_R_ELEMENT)) {
        let ext: CstId = moFindChildRule(arena, elem, CST_R_EXTENDS_CLAUSE);
        if (ext >= 0) {
          let bRef: CstId = cstField_type(arena as usize, ext);
          if (bRef >= 0) {
            let bCls: ClassId = moLookupClass(st.tbl, clsId, cstTextPtr(arena, bRef), cstTextLen(arena, bRef));
            if (bCls >= 0 && findCompDeclInClassRec(st, moResolveClassAlias(st.tbl, bCls), namePtr, nameLen, outTypeClsBox, outModBox, depth + 1)) {
              return true;
            }
          }
        }
      }
      elem = cstNextSibling(arena, elem);
    }
  }
  return false;
}

function findArgInClassMod(
  arena: CstArena,
  cmodId: CstId,
  namePtr: usize,
  nameLen: i32,
  outBindBox: ptr<CstId>,
  outSubModBox: ptr<CstId>
): bool {
  if (cmodId < 0) return false;
  let argList: CstId = moFindChildRule(arena, cmodId, CST_R_ARG_OR_INH_LIST);
  if (argList < 0) argList = moFindChildRule(arena, cmodId, CST_R_ARGUMENT_LIST);
  if (argList < 0) return false;
  let ch: CstId = cstFirstChild(arena, argList);
  while (ch >= 0) {
    if (moIsRule(arena, ch, CST_R_ARGUMENT) || moIsRule(arena, ch, CST_R_ARG_OR_INH)) {
      let ua: UnpackedArg = moUnpackArgument(arena, ch);
      if (ua.valid && ua.targetName >= 0 &&
          stdSliceEq(cstTextPtr(arena, ua.targetName), cstTextLen(arena, ua.targetName), namePtr, nameLen)) {
        outBindBox[0] = ua.valCst;
        outSubModBox[0] = ua.subMod;
        return true;
      }
    }
    ch = cstNextSibling(arena, ch);
  }
  return false;
}

function findArgInRecordCall(
  st: MoFlattenerState,
  callExprId: CstId,
  namePtr: usize,
  nameLen: i32
): CstId {
  if (callExprId < 0) return CST_NONE;
  let arena: CstArena = st.arena;
  let u: CstId = moUnwrapExpr(arena, callExprId);
  if (u < 0) return CST_NONE;
  let ci: CallInfo = moCallExtract(arena, u);
  if (!ci.isCall || ci.argCont < 0) return CST_NONE;
  let mark: usize = scratchMark();
  let aVals: ptr<CstId> = scratchAlloc(32 * 4) as ptr<CstId>;
  let aNames: ptr<CstId> = scratchAlloc(32 * 4) as ptr<CstId>;
  let aCnt: i32 = moCollectCallArgs(arena, ci.argCont, aVals, aNames, 32);
  let res: CstId = CST_NONE;
  for (let i: i32 = 0; i < aCnt; i += 1) {
    if (aNames[i] >= 0 && stdSliceEq(cstTextPtr(arena, aNames[i]), cstTextLen(arena, aNames[i]), namePtr, nameLen)) {
      res = aVals[i];
      break;
    }
  }
  scratchReset(mark);
  return res;
}

function tryResolvePkgRecordField(
  st: MoFlattenerState,
  env: ModEnv,
  tp: usize,
  tl: i32,
  lastDot: i32
): ExprId {
  let arena: CstArena = st.arena;
  let mark: usize = scratchMark();
  let tcBox: ptr<ClassId> = scratchAlloc(4) as ptr<ClassId>;
  let modBox: ptr<CstId> = scratchAlloc(4) as ptr<CstId>;
  let bindBox: ptr<CstId> = scratchAlloc(4) as ptr<CstId>;
  let subModBox: ptr<CstId> = scratchAlloc(4) as ptr<CstId>;

  let pkgCls: ClassId = CLASS_NONE;
  let walkStart: i32 = -1;
  let dPos: i32 = lastDot;
  while (dPos > 0) {
    if ((load<u8>(tp + (dPos as usize)) as i32) == 46) {
      let cand: ClassId = moLookupClassWithRedecl(st, st.curScopeClassId, env, tp, dPos);
      if (cand >= 0) {
        pkgCls = moResolveClassAlias(st.tbl, cand);
        walkStart = dPos + 1;
        break;
      }
    }
    dPos -= 1;
  }
  if (pkgCls < 0 || walkStart < 0 || walkStart >= tl) {
    scratchReset(mark);
    return EXPR_NONE;
  }

  let curCls: ClassId = pkgCls;
  let curCmod: CstId = CST_NONE;
  let curBind: CstId = CST_NONE;
  let pos: i32 = walkStart;
  let foundExpr: ExprId = EXPR_NONE;

  while (pos < tl) {
    let sStart: i32 = pos;
    while (pos < tl && (load<u8>(tp + (pos as usize)) as i32) != 46) pos += 1;
    let segEnd: i32 = pos;
    let brack: i32 = sStart;
    while (brack < segEnd && (load<u8>(tp + (brack as usize)) as i32) != 91) brack += 1;
    let segPtr: usize = tp + (sStart as usize);
    let segLen: i32 = brack - sStart;
    let isLast: bool = pos >= tl;
    if (pos < tl && (load<u8>(tp + (pos as usize)) as i32) == 46) pos += 1;
    if (segLen <= 0) { foundExpr = EXPR_NONE; break; }

    let nextCls: ClassId = CLASS_NONE;
    let nextCmod: CstId = CST_NONE;
    let nextBind: CstId = CST_NONE;

    if (curCls >= 0) {
      tcBox[0] = CLASS_NONE;
      modBox[0] = CST_NONE;
      if (findCompDeclInClassRec(st, curCls, segPtr, segLen, tcBox, modBox, 0)) {
        nextCls = tcBox[0];
        if (modBox[0] >= 0) {
          nextCmod = moModClassMod(arena, modBox[0]);
          nextBind = moModBindingExpr(arena, modBox[0]);
        }
      }
    }
    if (curCmod >= 0) {
      bindBox[0] = CST_NONE;
      subModBox[0] = CST_NONE;
      if (findArgInClassMod(arena, curCmod, segPtr, segLen, bindBox, subModBox)) {
        if (bindBox[0] >= 0) nextBind = bindBox[0];
        if (subModBox[0] >= 0) nextCmod = subModBox[0];
      }
    }
    if (curBind >= 0) {
      let argB: CstId = findArgInRecordCall(st, curBind, segPtr, segLen);
      if (argB >= 0) nextBind = argB;
    }

    if (isLast) {
      if (nextBind >= 0) {
        let prevScope: ClassId = st.curScopeClassId;
        st.curScopeClassId = curCls if curCls >= 0 else pkgCls;
        foundExpr = moLowerExpr(st, PATH_NONE, 0 as ModEnv, nextBind);
        st.curScopeClassId = prevScope;
      }
      break;
    }

    if (nextCls < 0 && nextCmod < 0 && nextBind < 0) break;
    curCls = nextCls if nextCls >= 0 else curCls;
    curCmod = nextCmod;
    curBind = nextBind;
  }

  scratchReset(mark);
  return foundExpr;
}

function tryResolveEnumOrPkgConstDepth(
  st: MoFlattenerState,
  pathId: PathId,
  env: ModEnv,
  tp: usize,
  tl: i32,
  depth: i32
): ExprId {
  if (depth > 8 || gConstResolveDepth >= 16 || tl <= 0) return EXPR_NONE;
  if (tl > 1 && load<u8>(tp) == (46u8)) { tp += 1; tl -= 1; }
  let mark: usize = scratchMark();
  defer scratchReset(mark);
  let arena: CstArena = st.arena;
  let daePtr: usize = st.dae as usize;
  let lastDot: i32 = -1;
  for (let i: i32 = 0; i < tl; i += 1) {
    if (load<u8>(tp + (i as usize)) == (46u8)) lastDot = i;
  }
  if (lastDot < 0) {
    let tbl: MoClassTable = st.tbl;
    let qid: NameId = stringInternerIntern(tbl.internerPtr, tp, tl);
    let cur: ClassId = st.curScopeClassId;
    while (cur >= 0) {
      let impQId: i64 = hashMapU64Get(tbl.importMap, moPairKey(cur, qid), -1i64);
      if (impQId >= 0) {
        let impP: usize = stringInternerPtr(tbl.internerPtr, impQId as i32);
        let impL: i32 = stringInternerLen(tbl.internerPtr, impQId as i32);
        let hit: ExprId = tryResolveEnumOrPkgConstDepth(st, PATH_NONE, 0 as ModEnv, impP, impL, depth + 1);
        if (hit >= 0) return hit;
      }
      let cHit: ExprId = tryResolveCompConstInClass(st, cur, pathId if cur == st.curScopeClassId else PATH_NONE, env if cur == st.curScopeClassId else (0 as ModEnv), tp, tl, depth + 1);
      if (cHit >= 0) return cHit;
      let wi: i32 = (hashMapU64Get(tbl.wildHeadMap, cur as u64, 0i64) as i32) - 1;
      while (wi >= 0) {
        let pkgQId: NameId = tbl.wildPkgPtr[wi];
        let pkgCls: i64 = hashMapU64Get(tbl.byQNameMap, pkgQId as u64, -1i64);
        if (pkgCls >= 0) {
          let wHit: ExprId = tryResolveCompConstInClass(st, pkgCls as ClassId, PATH_NONE, 0 as ModEnv, tp, tl, depth + 1);
          if (wHit >= 0) return wHit;
        }
        wi = tbl.wildNextPtr[wi];
      }
      let ce: MoClassEntry = moClassEntry(st.tbl, cur);
      if ((ce as usize) == 0 || (ce.kindFlags & MO_CLS_ENCAPSULATED_FLAG) != 0) break;
      cur = ce.parentClassId;
    }
    return EXPR_NONE;
  }
  if (lastDot == 0 || lastDot + 1 >= tl) return EXPR_NONE;
  if (stdSliceEq(tp, lastDot, "StateSelect" as usize, 11)) {
    let ssP: usize = tp + ((lastDot + 1) as usize);
    let ssL: i32 = tl - lastDot - 1;
    if (stdSliceEq(ssP, ssL, "never" as usize, 5)) return dbExprInt(daePtr, 1);
    if (stdSliceEq(ssP, ssL, "avoid" as usize, 5)) return dbExprInt(daePtr, 2);
    if (stdSliceEq(ssP, ssL, "default" as usize, 7)) return dbExprInt(daePtr, 3);
    if (stdSliceEq(ssP, ssL, "prefer" as usize, 6)) return dbExprInt(daePtr, 4);
    if (stdSliceEq(ssP, ssL, "always" as usize, 6)) return dbExprInt(daePtr, 5);
  }
  let eClsId: ClassId = moLookupClassWithRedecl(st, st.curScopeClassId, env, tp, lastDot);
  if (eClsId < 0) return tryResolvePkgRecordField(st, env, tp, tl, lastDot);
  eClsId = moResolveClassAlias(st.tbl, eClsId);
  let ce: MoClassEntry = moClassEntry(st.tbl, eClsId);
  if ((ce as usize) == 0) return EXPR_NONE;
  let memP: usize = tp + ((lastDot + 1) as usize);
  let memL: i32 = tl - lastDot - 1;

  let spec: CstId = moClassSpec(arena, ce.cstNodeId);
  if (spec >= 0 && moIsRule(arena, spec, CST_R_SHORT_CLASS_SPECIFIER) && moHasChildTok(arena, spec, TOK_KW_ENUMERATION)) {
    let enumList: CstId = moFindChildRule(arena, spec, CST_R_ENUM_LIST);
    if (enumList >= 0) {
      let lit: CstId = cstFirstChild(arena, enumList);
      let ord: i32 = 1;
      while (lit >= 0) {
        if (moIsRule(arena, lit, CST_R_ENUMERATION_LITERAL)) {
          let litN: CstId = cstField_name(arena as usize, lit);
          if (litN < 0) litN = moFindChildTok(arena, lit, LEX_IDENT);
          if (litN >= 0 && stdSliceEq(cstTextPtr(arena, litN), cstTextLen(arena, litN), memP, memL)) {
            return dbExprInt(daePtr, ord);
          }
          ord += 1;
        }
        lit = cstNextSibling(arena, lit);
      }
    }
  }

  let sec: ClassSections = moCollectClassSections(arena, ce.cstNodeId, 16);

  for (let li: i32 = 0; li < sec.elCount; li += 1) {
    let elem: CstId = cstFirstChild(arena, sec.elLists[li]);
    while (elem >= 0) {
      if (moIsRule(arena, elem, CST_R_ELEMENT)) {
        let cc: CstId = moFindChildRule(arena, elem, CST_R_COMPONENT_CLAUSE);
        if (cc >= 0) {
          let cl: CstId = moFindChildRule(arena, cc, CST_R_COMPONENT_LIST);
          let cd: CstId = cstFirstChild(arena, cl) if cl >= 0 else CST_NONE;
          while (cd >= 0) {
            if (moIsRule(arena, cd, CST_R_COMPONENT_DECLARATION)) {
              let fnN: CstId = moDeclNameNode(arena, cd);
              if (fnN >= 0 && stdSliceEq(cstTextPtr(arena, fnN), cstTextLen(arena, fnN), memP, memL)) {
                let bCh: CstId = moModBindingExpr(arena, moDeclMod(arena, cd));
                if (bCh >= 0) {
                  let memNameId: NameId = moIntern(st, memP, memL);
                  if (!constResolveEnter(st, eClsId, memNameId, cd)) return EXPR_NONE;
                  let prevScope: ClassId = st.curScopeClassId;
                  st.curScopeClassId = eClsId;
                  let res: ExprId = moLowerExpr(st, PATH_NONE, 0 as ModEnv, bCh);
                  st.curScopeClassId = prevScope;
                  constResolveLeave();
                  return res;
                }
              }
            }
            cd = cstNextSibling(arena, cd);
          }
        }
      }
      elem = cstNextSibling(arena, elem);
    }
  }
  return EXPR_NONE;
}

function tryResolveEnumOrPkgConst(st: MoFlattenerState, pathId: PathId, env: ModEnv, tp: usize, tl: i32): ExprId {
  return tryResolveEnumOrPkgConstDepth(st, pathId, env, tp, tl, 0);
}

function emitBrokenPrefixDiagIfBroken(st: MoFlattenerState, env: ModEnv, nodeId: CstId, rbp: usize, rbl: i32): void {
  if ((env as usize) == 0) return;
  let dotP: i32 = -1;
  for (let di: i32 = 0; di < rbl; di += 1) {
    if (load<u8>(rbp + (di as usize)) == (46u8)) { dotP = di; break; }
  }
  let rootLen: i32 = dotP if dotP > 0 else rbl;
  let rMe: ModEntry = modEnvLookup(env as usize, moIntern(st, rbp, rootLen)) as ModEntry;
  if ((rMe as usize) != 0 && (rMe.flags & MO_MOD_FLAG_BREAK) != 0) {
    let msgB: StdBuf = stdBufNew(rbl + 40) as StdBuf;
    stdBufStr(msgB as usize, "Variable " as ptr<u8>);
    stdBufSlice(msgB as usize, rbp, rbl);
    stdBufStr(msgB as usize, " not found in scope." as ptr<u8>);
    diagBufEmit(st.dae.diagBufPtr, 2002, cstStart(st.arena, nodeId), cstEnd(st.arena, nodeId), stdBufDataPtr(msgB as usize), stdBufLen(msgB as usize));
  }
}

export function moLowerExpr(st: MoFlattenerState, pathId: PathId, env: ModEnv, rawNodeId: CstId): ExprId {
  let daePtr: usize = st.dae as usize;
  if (rawNodeId < 0) return dbExprReal(daePtr, 0.0);
  let arena: CstArena = st.arena;
  let nodeId: CstId = moUnwrapExpr(arena, rawNodeId);
  if (nodeId < 0) return dbExprReal(daePtr, 0.0);

  if (moIsTok(arena, nodeId, LEX_INT) || moIsTok(arena, nodeId, LEX_FLOAT) || moIsRule(arena, nodeId, CST_R_TRAILING_DOT_FLOAT)) {
    let val: f64 = moParseNumber(cstTextPtr(arena, nodeId), cstTextLen(arena, nodeId), st.evalOkBox);
    return dbExprReal(daePtr, val) if st.evalOkBox[0] != 0 else dbExprInt(daePtr, val as i32);
  }
  if (moIsTok(arena, nodeId, TOK_KW_TRUE)) {
    return dbExprReal(daePtr, 1.0);
  }
  if (moIsTok(arena, nodeId, TOK_KW_FALSE)) {
    return dbExprReal(daePtr, 0.0);
  }
  if (moIsTok(arena, nodeId, TOK_KW_TIME)) {
    return dbExprTime(daePtr);
  }

  let mark: usize = scratchMark();
  defer scratchReset(mark);

  let ci: CallInfo = moCallExtract(arena, nodeId);
  if (ci.isCall) {
    let aVals: ptr<CstId> = scratchAlloc(64 * 4) as ptr<CstId>;
    let aNames: ptr<CstId> = scratchAlloc(64 * 4) as ptr<CstId>;
    let aCnt: i32 = moCollectCallArgs(arena, ci.argCont, aVals, aNames, 64) if ci.hasArgs() else 0;
    let argN: CstId = aVals[0] if aCnt > 0 else CST_NONE;
    let arg2: CstId = aVals[1] if aCnt > 1 else CST_NONE;
    let arg3: CstId = aVals[2] if aCnt > 2 else CST_NONE;
    let cp: usize = cstTextPtr(arena, ci.callee);
    let cl: i32 = cstTextLen(arena, ci.callee);

    if (moLookupClassWithRedecl(st, st.curScopeClassId, env, cp, cl) < 0) {
      let impPBox: ptr<usize> = scratchAlloc(8) as ptr<usize>;
      let impLBox: ptr<i32> = scratchAlloc(4) as ptr<i32>;
      if (moResolveImportAliasSlice(st.tbl, st.curScopeClassId, cp, cl, impPBox, impLBox)) {
        cp = impPBox[0];
        cl = impLBox[0];
      }
    }

    if (cl > 1 && load<u8>(cp) == (46u8) && argN >= 0) {
      let a0E: ExprId = moLowerExpr(st, pathId, env, argN);
      let a1E: ExprId = moLowerExpr(st, pathId, env, arg2) if arg2 >= 0 else EXPR_NONE;
      let bmCall: ExprId = lowerBuiltinMathByName(st.dae, cp + 1, cl - 1, a0E, a1E);
      if (bmCall >= 0) return bmCall;
    }
    if (stdSliceEq(cp, cl, "der" as usize, 3) && argN >= 0) {
      return dbExprDer(daePtr, moLowerExpr(st, pathId, env, argN));
    }
    if (stdSliceEq(cp, cl, "pre" as usize, 3) && argN >= 0) {
      return dbExprCall(daePtr, DB_FN_PRE, moLowerExpr(st, pathId, env, argN), -1);
    }
    if (stdSliceEq(cp, cl, "edge" as usize, 4) && argN >= 0) {
      return dbExprCall(daePtr, DB_FN_EDGE, moLowerExpr(st, pathId, env, argN), -1);
    }
    if (stdSliceEq(cp, cl, "sample" as usize, 6) && argN >= 0) {
      return dbExprCall(
        daePtr,
        DB_FN_SAMPLE,
        moLowerExpr(st, pathId, env, argN),
        moLowerExpr(st, pathId, env, arg2) if arg2 >= 0 else dbExprReal(daePtr, 1.0)
      );
    }
    if (stdSliceEq(cp, cl, "sin" as usize, 3) && argN >= 0) {
      return dbExprCall(daePtr, DB_FN_SIN, moLowerExpr(st, pathId, env, argN), -1);
    }
    if (stdSliceEq(cp, cl, "cos" as usize, 3) && argN >= 0) {
      return dbExprCall(daePtr, DB_FN_COS, moLowerExpr(st, pathId, env, argN), -1);
    }
    if (stdSliceEq(cp, cl, "exp" as usize, 3) && argN >= 0) {
      return dbExprCall(daePtr, DB_FN_EXP, moLowerExpr(st, pathId, env, argN), -1);
    }
    if (stdSliceEq(cp, cl, "log" as usize, 3) && argN >= 0) {
      return dbExprCall(daePtr, DB_FN_LOG, moLowerExpr(st, pathId, env, argN), -1);
    }
    if (stdSliceEq(cp, cl, "sqrt" as usize, 4) && argN >= 0) {
      return dbExprCall(daePtr, DB_FN_SQRT, moLowerExpr(st, pathId, env, argN), -1);
    }
    if (stdSliceEq(cp, cl, "abs" as usize, 3) && argN >= 0) {
      return dbExprCall(daePtr, DB_FN_ABS, moLowerExpr(st, pathId, env, argN), -1);
    }
    if (stdSliceEq(cp, cl, "tan" as usize, 3) && argN >= 0) {
      return dbExprCall(daePtr, DB_FN_TAN, moLowerExpr(st, pathId, env, argN), -1);
    }
    if (stdSliceEq(cp, cl, "asin" as usize, 4) && argN >= 0) {
      return dbExprCall(daePtr, DB_FN_ASIN, moLowerExpr(st, pathId, env, argN), -1);
    }
    if (stdSliceEq(cp, cl, "acos" as usize, 4) && argN >= 0) {
      return dbExprCall(daePtr, DB_FN_ACOS, moLowerExpr(st, pathId, env, argN), -1);
    }
    if (stdSliceEq(cp, cl, "atan" as usize, 4) && argN >= 0) {
      return dbExprCall(daePtr, DB_FN_ATAN, moLowerExpr(st, pathId, env, argN), -1);
    }
    if (stdSliceEq(cp, cl, "atan2" as usize, 5) && argN >= 0) {
      return dbExprCall(daePtr, DB_FN_ATAN2, moLowerExpr(st, pathId, env, argN), moLowerExpr(st, pathId, env, arg2) if arg2 >= 0 else dbExprReal(daePtr, 1.0));
    }
    if (stdSliceEq(cp, cl, "sinh" as usize, 4) && argN >= 0) {
      return dbExprCall(daePtr, DB_FN_SINH, moLowerExpr(st, pathId, env, argN), -1);
    }
    if (stdSliceEq(cp, cl, "cosh" as usize, 4) && argN >= 0) {
      return dbExprCall(daePtr, DB_FN_COSH, moLowerExpr(st, pathId, env, argN), -1);
    }
    if (stdSliceEq(cp, cl, "tanh" as usize, 4) && argN >= 0) {
      return dbExprCall(daePtr, DB_FN_TANH, moLowerExpr(st, pathId, env, argN), -1);
    }
    if (stdSliceEq(cp, cl, "floor" as usize, 5) && argN >= 0) {
      return dbExprCall(daePtr, DB_FN_FLOOR, moLowerExpr(st, pathId, env, argN), -1);
    }
    if (stdSliceEq(cp, cl, "ceil" as usize, 4) && argN >= 0) {
      return dbExprCall(daePtr, DB_FN_CEIL, moLowerExpr(st, pathId, env, argN), -1);
    }
    if (stdSliceEq(cp, cl, "mod" as usize, 3) && argN >= 0) {
      return dbExprCall(daePtr, DB_FN_MOD, moLowerExpr(st, pathId, env, argN), moLowerExpr(st, pathId, env, arg2) if arg2 >= 0 else dbExprReal(daePtr, 1.0));
    }
    if ((stdSliceEq(cp, cl, "rem" as usize, 3) || stdSliceEq(cp, cl, "div" as usize, 3)) && argN >= 0) {
      let lE: ExprId = moLowerExpr(st, pathId, env, argN);
      let rE: ExprId = moLowerExpr(st, pathId, env, arg2) if arg2 >= 0 else dbExprReal(daePtr, 1.0);
      if (stdSliceEq(cp, cl, "rem" as usize, 3)) return dbExprCall(daePtr, DB_FN_REM, lE, rE);
      return dbExprCall(daePtr, DB_FN_FLOOR, dbExprBin(daePtr, DB_OP_DIV, lE, rE), -1);
    }
    if (stdSliceEq(cp, cl, "sign" as usize, 4) && argN >= 0) {
      return dbExprCall(daePtr, DB_FN_SIGN, moLowerExpr(st, pathId, env, argN), -1);
    }
    if (stdSliceEq(cp, cl, "min" as usize, 3) && argN >= 0) {
      if (arg2 < 0) {
        let arr: ptr<ExprId> = scratchAlloc(1024 * 4) as ptr<ExprId>;
        let cnt: i32 = moEvalArrayExpr(st, pathId, env, argN, arr, 1024, 0 as ptr<i32>, 0 as ptr<i32>);
        if (cnt > 0) {
          let acc: ExprId = arr[0];
          for (let i: i32 = 1; i < cnt; i += 1) acc = dbExprCall(daePtr, DB_FN_MIN, acc, arr[i]);
          return acc;
        }
      }
      return dbExprCall(
        daePtr,
        DB_FN_MIN,
        moLowerExpr(st, pathId, env, argN),
        moLowerExpr(st, pathId, env, arg2) if arg2 >= 0 else dbExprReal(daePtr, 0.0)
      );
    }
    if (stdSliceEq(cp, cl, "max" as usize, 3) && argN >= 0) {
      if (arg2 < 0) {
        let arr: ptr<ExprId> = scratchAlloc(1024 * 4) as ptr<ExprId>;
        let cnt: i32 = moEvalArrayExpr(st, pathId, env, argN, arr, 1024, 0 as ptr<i32>, 0 as ptr<i32>);
        if (cnt > 0) {
          let acc: ExprId = arr[0];
          for (let i: i32 = 1; i < cnt; i += 1) acc = dbExprCall(daePtr, DB_FN_MAX, acc, arr[i]);
          return acc;
        }
      }
      return dbExprCall(
        daePtr,
        DB_FN_MAX,
        moLowerExpr(st, pathId, env, argN),
        moLowerExpr(st, pathId, env, arg2) if arg2 >= 0 else dbExprReal(daePtr, 0.0)
      );
    }
    if (stdSliceEq(cp, cl, "sum" as usize, 3) && argN >= 0) {
      let arr: ptr<ExprId> = scratchAlloc(1024 * 4) as ptr<ExprId>;
      let cnt: i32 = moEvalArrayExpr(st, pathId, env, argN, arr, 1024, 0 as ptr<i32>, 0 as ptr<i32>);
      if (cnt > 0) {
        let acc: ExprId = arr[0];
        for (let i: i32 = 1; i < cnt; i += 1) acc = dbExprBin(daePtr, DB_OP_ADD, acc, arr[i]);
        return acc;
      }
    }
    if (stdSliceEq(cp, cl, "product" as usize, 7) && argN >= 0) {
      let arr: ptr<ExprId> = scratchAlloc(1024 * 4) as ptr<ExprId>;
      let cnt: i32 = moEvalArrayExpr(st, pathId, env, argN, arr, 1024, 0 as ptr<i32>, 0 as ptr<i32>);
      if (cnt > 0) {
        let acc: ExprId = arr[0];
        for (let i: i32 = 1; i < cnt; i += 1) acc = dbExprBin(daePtr, DB_OP_MUL, acc, arr[i]);
        return acc;
      }
    }
    if (stdSliceEq(cp, cl, "scalar" as usize, 6) && argN >= 0) {
      let arr: ptr<ExprId> = scratchAlloc(16 * 4) as ptr<ExprId>;
      let cnt: i32 = moEvalArrayExpr(st, pathId, env, argN, arr, 16, 0 as ptr<i32>, 0 as ptr<i32>);
      if (cnt > 0) return arr[0];
    }
    if (stdSliceEq(cp, cl, "ndims" as usize, 5) && argN >= 0) {
      let rB: ptr<i32> = scratchAlloc(4) as ptr<i32>;
      let cB: ptr<i32> = scratchAlloc(4) as ptr<i32>;
      let arr: ptr<ExprId> = scratchAlloc(256 * 4) as ptr<ExprId>;
      let cnt: i32 = moEvalArrayExpr(st, pathId, env, argN, arr, 256, rB, cB);
      if (cnt > 0) return dbExprInt(daePtr, 2 if cB[0] > 1 else 1);
      let xUnw: CstId = moUnwrapExpr(arena, argN);
      let vid: VarId = moResolveVarId(st, pathId, cstTextPtr(arena, xUnw), cstTextLen(arena, xUnw));
      let sh: usize = dbVarShape(daePtr, vid) if vid >= 0 else 0;
      return dbExprInt(daePtr, 1 if sh != 0 else 0);
    }
    if ((stdSliceEq(cp, cl, "inStream" as usize, 8) || stdSliceEq(cp, cl, "actualStream" as usize, 12)) && argN >= 0) {
      let rb: StdBuf = stdBufNew(64) as StdBuf;
      if (moBuildRefBuf(st, pathId, env, argN, rb)) {
        let rp: usize = stdBufDataPtr(rb as usize);
        let rl: i32 = stdBufLen(rb as usize);
        let lastDot: i32 = -1;
        for (let i: i32 = 0; i < rl; i += 1) {
          if (load<u8>(rp + (i as usize)) == (46u8)) lastDot = i;
        }
        if (lastDot > 0) {
          let portId: i32 = moResolvePortId(st, pathId, rp, lastDot);
          let selfVar: VarId = moResolveVarId(st, pathId, rp, rl);
          if (portId >= 0 && selfVar >= 0) {
            let dk: i32 = DB_FN_DEF_INSTREAM if stdSliceEq(cp, cl, "inStream" as usize, 8) else DB_FN_DEF_ACTSTREAM;
            return dbExprCall(daePtr, dk, dbExprInt(daePtr, portId), dbExprInt(daePtr, selfVar));
          }
        }
      }
      return moLowerExpr(st, pathId, env, argN);
    }
    if (stdSliceEq(cp, cl, "Connections.isRoot" as usize, 18) && argN >= 0) {
      let rb: StdBuf = stdBufNew(64) as StdBuf;
      let pId: i32 = moResolvePortId(st, pathId, stdBufDataPtr(rb as usize), stdBufLen(rb as usize)) if moBuildRefBuf(st, pathId, env, argN, rb) else -1;
      if (pId >= 0) return dbExprCall(daePtr, DB_FN_DEF_ISROOT, dbExprInt(daePtr, pId), -1);
      return dbExprInt(daePtr, 0);
    }
    if (stdSliceEq(cp, cl, "cardinality" as usize, 11) && argN >= 0) {
      let rb: StdBuf = stdBufNew(64) as StdBuf;
      let pId: i32 = moResolvePortId(st, pathId, stdBufDataPtr(rb as usize), stdBufLen(rb as usize)) if moBuildRefBuf(st, pathId, env, argN, rb) else -1;
      if (pId >= 0) return dbExprCall(daePtr, DB_FN_DEF_CARD, dbExprInt(daePtr, pId), -1);
      return dbExprInt(daePtr, 0);
    }
    if (stdSliceEq(cp, cl, "homotopy" as usize, 8) && argN >= 0) {
      let actualArg: CstId = argN;
      for (let ai: i32 = 0; ai < aCnt; ai += 1) {
        if (aNames[ai] >= 0 && stdSliceEq(cstTextPtr(arena, aNames[ai]), cstTextLen(arena, aNames[ai]), "actual" as usize, 6)) {
          actualArg = aVals[ai];
          break;
        }
      }
      return moLowerExpr(st, pathId, env, actualArg);
    }
    if (stdSliceEq(cp, cl, "semiLinear" as usize, 10) && argN >= 0) {
      let xE: ExprId = moLowerExpr(st, pathId, env, argN);
      let pE: ExprId = moLowerExpr(st, pathId, env, arg2) if arg2 >= 0 else dbExprReal(daePtr, 1.0);
      let nE: ExprId = moLowerExpr(st, pathId, env, arg3) if arg3 >= 0 else dbExprReal(daePtr, 1.0);
      return dbExprIf(daePtr, dbExprBin(daePtr, DB_OP_GE, xE, dbExprReal(daePtr, 0.0)), dbExprBin(daePtr, DB_OP_MUL, pE, xE), dbExprBin(daePtr, DB_OP_MUL, nE, xE));
    }
    if (stdSliceEq(cp, cl, "delay" as usize, 5) && argN >= 0) {
      return dbExprCall(daePtr, DB_FN_DELAY, moLowerExpr(st, pathId, env, argN), moLowerExpr(st, pathId, env, arg2) if arg2 >= 0 else dbExprReal(daePtr, 0.0));
    }
    if (stdSliceEq(cp, cl, "initial" as usize, 7)) return dbExprCall(daePtr, DB_FN_INITIAL, -1, -1);
    if (stdSliceEq(cp, cl, "terminal" as usize, 8)) return dbExprCall(daePtr, DB_FN_TERMINAL, -1, -1);
    if (stdSliceEq(cp, cl, "Clock" as usize, 5)) {
      return dbExprCall(daePtr, DB_FN_CLOCK, moLowerExpr(st, pathId, env, argN) if argN >= 0 else dbExprReal(daePtr, 1.0), -1);
    }
    if (stdSliceEq(cp, cl, "previous" as usize, 8) && argN >= 0) {
      return dbExprCall(daePtr, DB_FN_PREVIOUS, moLowerExpr(st, pathId, env, argN), -1);
    }
    if (stdSliceEq(cp, cl, "interval" as usize, 8)) {
      return dbExprCall(daePtr, DB_FN_INTERVAL, moLowerExpr(st, pathId, env, argN) if argN >= 0 else dbExprReal(daePtr, 0.1), -1);
    }
    if (stdSliceEq(cp, cl, "hold" as usize, 4) && argN >= 0) {
      return dbExprCall(daePtr, DB_FN_HOLD, moLowerExpr(st, pathId, env, argN), -1);
    }
    if (stdSliceEq(cp, cl, "subSample" as usize, 9) && argN >= 0) {
      return dbExprCall(daePtr, DB_FN_SUBSAMPLE, moLowerExpr(st, pathId, env, argN), moLowerExpr(st, pathId, env, arg2) if arg2 >= 0 else dbExprInt(daePtr, 2));
    }
    if (stdSliceEq(cp, cl, "superSample" as usize, 11) && argN >= 0) {
      return dbExprCall(daePtr, DB_FN_SUPERSAMPLE, moLowerExpr(st, pathId, env, argN), moLowerExpr(st, pathId, env, arg2) if arg2 >= 0 else dbExprInt(daePtr, 2));
    }
    if (
      (stdSliceEq(cp, cl, "noEvent" as usize, 7) ||
        stdSliceEq(cp, cl, "noClock" as usize, 7) ||
        stdSliceEq(cp, cl, "shiftSample" as usize, 11) ||
        stdSliceEq(cp, cl, "backSample" as usize, 10) ||
        stdSliceEq(cp, cl, "activeState" as usize, 11)) &&
      argN >= 0
    ) {
      return moLowerExpr(st, pathId, env, argN);
    }
    if (stdSliceEq(cp, cl, "size" as usize, 4) && argN >= 0) {
      let xUnw: CstId = moUnwrapExpr(arena, argN);
      let xp: usize = cstTextPtr(arena, xUnw);
      let xl: i32 = cstTextLen(arena, xUnw);
      let vid: VarId = moResolveVarId(st, pathId, xp, xl);
      let shPtr: usize = dbVarShape(daePtr, vid) if vid >= 0 else 0;
      if (shPtr != 0) {
        let axis: i32 = 0;
        if (arg2 >= 0) {
          let axVal: i32 = moEvalExpr(st.dae, moLowerExpr(st, pathId, env, arg2), st.evalOkBox) as i32;
          if (st.evalOkBox[0] != 0 && axVal >= 1) axis = axVal - 1;
        }
        return dbExprInt(daePtr, shapeGetDim(shPtr, axis));
      }
      let count: i32 = 0;
      let probeIdx: i32 = 1;
      while (probeIdx <= 1024) {
        let sb: StdBuf = stdBufNew(xl + 16) as StdBuf;
        stdBufSlice(sb as usize, xp, xl);
        stdBufByte(sb as usize, 91);
        stdBufI32(sb as usize, probeIdx);
        stdBufByte(sb as usize, 93);
        if (moResolveVarId(st, pathId, stdBufDataPtr(sb as usize), stdBufLen(sb as usize)) < 0) break;
        count += 1;
        probeIdx += 1;
      }
      return dbExprInt(daePtr, count if count > 0 else 1);
    }
    if (stdSliceEq(cp, cl, "smooth" as usize, 6) && argN >= 0) {
      if (arg2 >= 0) return moLowerExpr(st, pathId, env, arg2);
    }
    if ((stdSliceEq(cp, cl, "Integer" as usize, 7) || stdSliceEq(cp, cl, "integer" as usize, 7)) && argN >= 0) {
      let innerE: ExprId = moLowerExpr(st, pathId, env, argN);
      let iv: f64 = moEvalExpr(st.dae, innerE, st.evalOkBox);
      if (st.evalOkBox[0] != 0) return dbExprInt(daePtr, iv as i32);
      return dbExprCall(daePtr, DB_FN_FLOOR, innerE, -1) if stdSliceEq(cp, cl, "integer" as usize, 7) else innerE;
    }
    if (stdSliceEq(cp, cl, "Real" as usize, 4) && argN >= 0) {
      return moLowerExpr(st, pathId, env, argN);
    }
    let fnClsId: ClassId = moLookupClassWithRedecl(st, st.curScopeClassId, env, cp, cl);
    if (fnClsId >= 0 && moIsEnumClass(st.tbl, fnClsId) && argN >= 0) {
      return moLowerExpr(st, pathId, env, argN);
    }
    if (fnClsId >= 0 && moIsFunctionClass(st.tbl, fnClsId)) {
      let outBox: ptr<ExprId> = scratchAlloc(16) as ptr<ExprId>;
      let nOut: i32 = evalUserFnArgsMulti(st, pathId, env, fnClsId, aVals, aNames, aCnt, outBox, 4);
      return outBox[0] if nOut > 0 else dbExprReal(daePtr, 0.0);
    }
    if (argN >= 0) return moLowerExpr(st, pathId, env, argN);
    return dbExprReal(daePtr, 0.0);
  }

  if (moIsTok(arena, nodeId, LEX_IDENT) || moIsRule(arena, nodeId, CST_R_NAME) || moIsRule(arena, nodeId, CST_R_CLASS_IDENT)) {
    let tp: usize = cstTextPtr(arena, nodeId);
    let tl: i32 = cstTextLen(arena, nodeId);
    if (stdSliceEq(tp, tl, "time" as usize, 4)) return dbExprTime(daePtr);
    let nameId: NameId = moIntern(st, tp, tl);
    if (hashMapU64Get(st.loopActiveMap, nameId as u64, 0i64) != 0) {
      return dbExprInt(daePtr, hashMapU64Get(st.loopVarMap, nameId as u64, 0i64) as i32);
    }
    if ((env as usize) != 0) {
      let me: ModEntry = modEnvLookup(env as usize, nameId) as ModEntry;
      if ((me as usize) != 0) {
        if (me.valExprId >= 0) return me.valExprId;
        if (me.hasVal != 0) return dbExprReal(daePtr, me.valF64);
      }
    }
    let vid: VarId = moResolveVarId(st, pathId, tp, tl);
    if (vid >= 0) return dbExprVar(daePtr, vid);
    let eHit: ExprId = tryResolveEnumOrPkgConst(st, pathId, env, tp, tl);
    if (eHit >= 0) return eHit;
    emitBrokenPrefixDiagIfBroken(st, env, nodeId, tp, tl);
    return dbExprReal(daePtr, 0.0);
  }

  if (
    moIsRule(arena, nodeId, CST_R_COMPONENT_REFERENCE) ||
    (moIsRule(arena, nodeId, CST_R_PRIMARY) && moIsTok(arena, cstFirstChild(arena, nodeId), TOK_LPAREN))
  ) {
    let rb: StdBuf = stdBufNew(64) as StdBuf;
    if (moBuildRefBuf(st, pathId, env, nodeId, rb)) {
      let rbPtr: usize = stdBufDataPtr(rb as usize);
      let rbLen: i32 = stdBufLen(rb as usize);
      let refNameId: NameId = moIntern(st, rbPtr, rbLen);
      if (hashMapU64Get(st.loopActiveMap, refNameId as u64, 0i64) != 0) {
        return dbExprInt(daePtr, hashMapU64Get(st.loopVarMap, refNameId as u64, 0i64) as i32);
      }
      if ((env as usize) != 0) {
        let me: ModEntry = modEnvLookup(env as usize, refNameId) as ModEntry;
        if ((me as usize) != 0) {
          if (me.valExprId >= 0) return me.valExprId;
          if (me.hasVal != 0) return dbExprReal(daePtr, me.valF64);
        }
      }
      let vid: VarId = moResolveVarId(st, pathId, rbPtr, rbLen);
      if (vid >= 0) return dbExprVar(daePtr, vid);
      let eHit: ExprId = tryResolveEnumOrPkgConst(st, pathId, env, rbPtr, rbLen);
      if (eHit >= 0) return eHit;
      emitBrokenPrefixDiagIfBroken(st, env, nodeId, rbPtr, rbLen);
    }
    let firstSeg: CstId = moFindChildRule(arena, nodeId, CST_R_COMP_REF_SEG);
    if (firstSeg >= 0 && moFindChildRule(arena, firstSeg, CST_R_ARRAY_SUBSCRIPTS) >= 0) {
      let baseIdent: CstId = moFindChildRule(arena, firstSeg, CST_R_CLASS_IDENT);
      if (baseIdent >= 0) {
        let arrVid: VarId = moResolveVarId(st, pathId, cstTextPtr(arena, baseIdent), cstTextLen(arena, baseIdent));
        if (arrVid >= 0) return dbExprVar(daePtr, arrVid);
      }
    }
    return dbExprReal(daePtr, 0.0);
  }

  if (moIsRule(arena, nodeId, CST_R_POSTFIX_EXPR)) {
    return moLowerExpr(st, pathId, env, cstFirstChild(arena, nodeId));
  }

  if (moIsRule(arena, nodeId, CST_R_LOGICAL_FACTOR)) {
    let innerN: CstId = moFindChildRule(arena, nodeId, CST_R_RELATION);
    if (innerN < 0) return dbExprReal(daePtr, 0.0);
    let innerE: ExprId = moLowerExpr(st, pathId, env, innerN);
    if (moHasChildTok(arena, nodeId, TOK_KW_NOT)) {
      return dbExprBin(daePtr, DB_OP_EQ, innerE, dbExprReal(daePtr, 0.0));
    }
    return innerE;
  }

  if (moIsRule(arena, nodeId, CST_R_ARITHMETIC_EXPR)) {
    let ch: CstId = cstFirstChild(arena, nodeId);
    if (ch < 0) return dbExprReal(daePtr, 0.0);
    let leadOp: TokKind = -1;
    if (moIsRule(arena, ch, CST_R_ADD_OP)) {
      leadOp = moFirstLeafKind(arena, ch);
      ch = cstNextSibling(arena, ch);
      if (ch < 0) return dbExprReal(daePtr, 0.0);
    }
    let acc: ExprId = moLowerExpr(st, pathId, env, ch);
    if (leadOp == TOK_MINUS) acc = dbExprNeg(daePtr, acc);
    ch = cstNextSibling(arena, ch);
    while (ch >= 0) {
      let rhsN: CstId = cstNextSibling(arena, ch);
      if (rhsN < 0) break;
      let opK: TokKind = moFirstLeafKind(arena, ch);
      let rE: ExprId = moLowerExpr(st, pathId, env, rhsN);
      acc = dbExprBin(daePtr, tokToDbOp(opK), acc, rE);
      ch = cstNextSibling(arena, rhsN);
    }
    return acc;
  }

  if (moIsRule(arena, nodeId, CST_R_TERM)) {
    let c0: CstId = cstFirstChild(arena, nodeId);
    let opN: CstId = cstNextSibling(arena, c0) if c0 >= 0 else CST_NONE;
    let c1: CstId = cstNextSibling(arena, opN) if opN >= 0 else CST_NONE;
    if (c0 < 0) return dbExprReal(daePtr, 0.0);
    if (opN >= 0 && c1 >= 0 && cstNextSibling(arena, c1) < 0 && moFirstLeafKind(arena, opN) == TOK_STAR) {
      let dotArr: ptr<ExprId> = scratchAlloc(16) as ptr<ExprId>;
      let rB: ptr<i32> = scratchAlloc(4) as ptr<i32>;
      let cB: ptr<i32> = scratchAlloc(4) as ptr<i32>;
      if (moEvalArrayExpr(st, pathId, env, nodeId, dotArr, 4, rB, cB) == 1) {
        return dotArr[0];
      }
    }
    let acc: ExprId = moLowerExpr(st, pathId, env, c0);
    let ch: CstId = opN;
    while (ch >= 0) {
      let rhsN: CstId = cstNextSibling(arena, ch);
      if (rhsN < 0) break;
      let opK: TokKind = moFirstLeafKind(arena, ch);
      let rE: ExprId = moLowerExpr(st, pathId, env, rhsN);
      acc = dbExprBin(daePtr, tokToDbOp(opK), acc, rE);
      ch = cstNextSibling(arena, rhsN);
    }
    return acc;
  }

  if (moIsRule(arena, nodeId, CST_R_FACTOR) || moIsRule(arena, nodeId, CST_R_RELATION)) {
    let c0: CstId = cstFirstChild(arena, nodeId);
    let opN: CstId = cstNextSibling(arena, c0) if c0 >= 0 else CST_NONE;
    let c1: CstId = cstNextSibling(arena, opN) if opN >= 0 else CST_NONE;
    if (c0 < 0) return dbExprReal(daePtr, 0.0);
    let l: ExprId = moLowerExpr(st, pathId, env, c0);
    if (opN < 0 || c1 < 0) return l;
    let r: ExprId = moLowerExpr(st, pathId, env, c1);
    return dbExprBin(daePtr, tokToDbOp(moFirstLeafKind(arena, opN)), l, r);
  }

  if (moIsRule(arena, nodeId, CST_R_LOGICAL_TERM)) {
    let ch: CstId = cstFirstChild(arena, nodeId);
    if (ch < 0) return dbExprReal(daePtr, 0.0);
    let acc: ExprId = moLowerExpr(st, pathId, env, ch);
    ch = cstNextSibling(arena, ch);
    while (ch >= 0) {
      let rhsN: CstId = cstNextSibling(arena, ch);
      if (rhsN < 0) break;
      let lb: ExprId = dbExprBin(daePtr, DB_OP_NE, acc, dbExprReal(daePtr, 0.0));
      let rb: ExprId = dbExprBin(daePtr, DB_OP_NE, moLowerExpr(st, pathId, env, rhsN), dbExprReal(daePtr, 0.0));
      acc = dbExprBin(daePtr, DB_OP_MUL, lb, rb);
      ch = cstNextSibling(arena, rhsN);
    }
    return acc;
  }

  if (moIsRule(arena, nodeId, CST_R_LOGICAL_EXPR)) {
    let ch: CstId = cstFirstChild(arena, nodeId);
    if (ch < 0) return dbExprReal(daePtr, 0.0);
    let acc: ExprId = moLowerExpr(st, pathId, env, ch);
    ch = cstNextSibling(arena, ch);
    while (ch >= 0) {
      let rhsN: CstId = cstNextSibling(arena, ch);
      if (rhsN < 0) break;
      let lb: ExprId = dbExprBin(daePtr, DB_OP_NE, acc, dbExprReal(daePtr, 0.0));
      let rb: ExprId = dbExprBin(daePtr, DB_OP_NE, moLowerExpr(st, pathId, env, rhsN), dbExprReal(daePtr, 0.0));
      acc = dbExprBin(daePtr, DB_OP_NE, dbExprBin(daePtr, DB_OP_ADD, lb, rb), dbExprReal(daePtr, 0.0));
      ch = cstNextSibling(arena, rhsN);
    }
    return acc;
  }

  if (moIsRule(arena, nodeId, CST_R_IF_EXPRESSION)) {
    let conds: ptr<CstId> = scratchAlloc(32 * 4) as ptr<CstId>;
    let thens: ptr<CstId> = scratchAlloc(32 * 4) as ptr<CstId>;
    let nB: i32 = 0;
    let dExpr0: CstId = CST_NONE;
    let dExpr1: CstId = CST_NONE;
    let elseNode: CstId = CST_NONE;
    let ch: CstId = cstFirstChild(arena, nodeId);
    while (ch >= 0) {
      if (moIsRule(arena, ch, CST_R_EXPRESSION)) {
        if (dExpr0 < 0) dExpr0 = ch;
        else if (dExpr1 < 0) {
          dExpr1 = ch;
          conds[0] = dExpr0;
          thens[0] = dExpr1;
          nB = 1;
        } else {
          elseNode = ch;
        }
      } else if (moIsRule(arena, ch, CST_R_ELSEIF_EXPR) && nB < 32) {
        let ec: CstId = CST_NONE;
        let et: CstId = CST_NONE;
        let sb: CstId = cstFirstChild(arena, ch);
        while (sb >= 0) {
          if (moIsRule(arena, sb, CST_R_EXPRESSION)) {
            if (ec < 0) ec = sb;
            else if (et < 0) et = sb;
          }
          sb = cstNextSibling(arena, sb);
        }
        if (ec >= 0 && et >= 0) {
          conds[nB] = ec;
          thens[nB] = et;
          nB += 1;
        }
      }
      ch = cstNextSibling(arena, ch);
    }
    let startIdx: i32 = 0;
    let condExprs: ptr<ExprId> = scratchAlloc(32 * 4) as ptr<ExprId>;
    while (startIdx < nB) {
      let ce: ExprId = moLowerExpr(st, pathId, env, conds[startIdx]);
      condExprs[startIdx] = ce;
      let cv: f64 = moEvalExpr(st.dae, ce, st.evalOkBox);
      if (st.evalOkBox[0] == 0) break;
      if (cv != 0.0) return moLowerExpr(st, pathId, env, thens[startIdx]);
      startIdx += 1;
    }
    if (startIdx == nB) {
      return moLowerExpr(st, pathId, env, elseNode) if elseNode >= 0 else dbExprReal(daePtr, 0.0);
    }
    let acc: ExprId = moLowerExpr(st, pathId, env, elseNode) if elseNode >= 0 else dbExprReal(daePtr, 0.0);
    let bi: i32 = nB - 1;
    while (bi >= startIdx) {
      if (elseNode >= 0) {
        let tArr: ptr<ExprId> = scratchAlloc(64 * 4) as ptr<ExprId>;
        let eArr: ptr<ExprId> = scratchAlloc(64 * 4) as ptr<ExprId>;
        let tR: ptr<i32> = scratchAlloc(4) as ptr<i32>;
        let tC: ptr<i32> = scratchAlloc(4) as ptr<i32>;
        let eR: ptr<i32> = scratchAlloc(4) as ptr<i32>;
        let eC: ptr<i32> = scratchAlloc(4) as ptr<i32>;
        let tCnt: i32 = moEvalArrayExpr(st, pathId, env, thens[bi], tArr, 64, tR, tC);
        let eCnt: i32 = moEvalArrayExpr(st, pathId, env, elseNode, eArr, 64, eR, eC);
        if (tCnt > 0 || eCnt > 0) {
          if (tCnt <= 0 || eCnt <= 0) {
            diagBufEmit(st.dae.diagBufPtr, 3001, cstStart(arena, nodeId), cstEnd(arena, nodeId), "Type mismatch in if-expression." as usize, 31);
          } else {
            let tNdim: i32 = inferArrayNdim(st, pathId, env, thens[bi], tC[0]);
            let eNdim: i32 = inferArrayNdim(st, pathId, env, elseNode, eC[0]);
            if (tNdim != eNdim || tR[0] != eR[0] || (tNdim >= 2 && tC[0] != eC[0])) {
              diagBufEmit(st.dae.diagBufPtr, 3001, cstStart(arena, nodeId), cstEnd(arena, nodeId), "Type mismatch in if-expression." as usize, 31);
            }
          }
        }
      }
      let ce: ExprId = condExprs[bi] if bi == startIdx else moLowerExpr(st, pathId, env, conds[bi]);
      acc = dbExprIf(daePtr, ce, moLowerExpr(st, pathId, env, thens[bi]), acc);
      bi -= 1;
    }
    return acc;
  }

  return dbExprReal(daePtr, 0.0);
}
