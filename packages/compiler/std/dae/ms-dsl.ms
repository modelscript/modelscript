// SPDX-License-Identifier: AGPL-3.0-or-later
// Declarative ModelScript Modeling Frontend (`msDslCompile`) with compile-time
// dimensional unit compatibility (`std/units/units.ms`) and polyglot `.mo` import.

import { stdAlloc, stdSliceEq } from "../alloc/arena";
import {
  dslAddKeyword,
  dslAddLineComment,
  dslAddOp,
  dslNewLexer,
  dslSetDefaultComments,
  dslTokAt,
  dslTokenize,
  DslLexer,
  DslTok,
  LEX_EOF,
  LEX_FLOAT,
  LEX_IDENT,
  LEX_INT,
  LEX_STR,
} from "../../dsl/automata";
import { unitCompatible, unitLookup } from "../units/units";
import { stdBufDataPtr, stdBufLen, stdBufNew, stdBufSlice } from "../text/buf";
import { diagBufEmit } from "../text/buf";
import {
  DAE_TYPE_BOOL,
  DAE_TYPE_REAL,
  DAE_VAR_CONTINUOUS,
  DAE_VAR_DISCRETE,
  DAE_VAR_PARAM,
  daeActiveVarCount,
  daeSolve,
  daeStructuralSimplify,
} from "./dae-model";
import {
  DAE_CAUS_LOCAL,
  DAE_VFLAG_FLOW,
  DAE_VFLAG_NONE,
  DAE_VFLAG_STREAM,
  DB_EQ_ASSERT,
  DB_EQ_INITIAL,
  DB_EQ_SIMPLE,
  DB_EQ_WHEN,
  DB_FN_ABS,
  DB_FN_CHANGE,
  DB_FN_CLOCK,
  DB_FN_COS,
  DB_FN_COSH,
  DB_FN_EDGE,
  DB_FN_EXP,
  DB_FN_HOLD,
  DB_FN_INITIAL,
  DB_FN_INTERVAL,
  DB_FN_LOG,
  DB_FN_MAX,
  DB_FN_MIN,
  DB_FN_PRE,
  DB_FN_PREVIOUS,
  DB_FN_REINIT,
  DB_FN_SAMPLE,
  DB_FN_SIGN,
  DB_FN_SIN,
  DB_FN_SINH,
  DB_FN_SQRT,
  DB_FN_TAN,
  DB_FN_TANH,
  DB_FN_TERMINAL,
  DB_FN_TERMINATE,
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
  daeBuilderNew,
  daeBuilderToModel,
  daeFormatCsv,
  dbAddEq,
  dbAddVar,
  dbComposeInto,
  dbExprBin,
  dbExprCall,
  dbExprDer,
  dbExprIf,
  dbExprInt,
  dbExprNeg,
  dbExprReal,
  dbExprTime,
  dbExprVar,
  dbFindVar,
  dbSetVarBind,
  DaeBuilder,
} from "./dae-builder";
import { dbEvalExpr } from "./const-eval";
import { daeEmitFmuXml } from "./fmu";
import { daeEmitC99Hil } from "./hil-codegen";
import { dbSimplify } from "./simplify";
import { moFlattenClass } from "../../languages/modelica/flattener/flattener";
import { MO_ARRAY_SCALARIZE } from "../../languages/modelica/flattener/state";

const MS_KW_MODEL: i32 = 100;
const MS_KW_PARAM: i32 = 101;
const MS_KW_REAL: i32 = 102;
const MS_KW_EQUATION: i32 = 103;
const MS_KW_END: i32 = 104;
const MS_KW_USE: i32 = 105;
const MS_KW_MODELICA: i32 = 106;
const MS_KW_AS: i32 = 107;
const MS_KW_DER: i32 = 108;
const MS_KW_STREAM: i32 = 109;
const MS_KW_FLOW: i32 = 110;
const MS_KW_DISCRETE: i32 = 111;
const MS_KW_WHEN: i32 = 112;
const MS_KW_THEN: i32 = 113;
const MS_KW_IF: i32 = 114;
const MS_KW_ELSE: i32 = 115;

const MS_OP_LE: i32 = 501;
const MS_OP_GE: i32 = 502;
const MS_OP_EQEQ: i32 = 503;
const MS_OP_NE: i32 = 504;

const MS_LPAREN: i32 = 1040;
const MS_RPAREN: i32 = 1041;
const MS_STAR: i32 = 1042;
const MS_PLUS: i32 = 1043;
const MS_COMMA: i32 = 1044;
const MS_MINUS: i32 = 1045;
const MS_DOT: i32 = 1046;
const MS_SLASH: i32 = 1047;
const MS_SEMI: i32 = 1059;
const MS_LT: i32 = 1060;
const MS_EQ: i32 = 1061;
const MS_GT: i32 = 1062;
const MS_LBRACK: i32 = 1091;
const MS_RBRACK: i32 = 1093;
const MS_CARET: i32 = 1094;

fn cstrLen(p: usize): i32 {
  let n: i32 = 0;
  while (load<u8>(p + (n as usize)) != (0 as u8)) n += 1;
  return n;
}

function addKw(lp: usize, s: ptr<u8>, kind: i32): void {
  dslAddKeyword(lp, s as usize, cstrLen(s as usize), kind);
}

function addOpTok(lp: usize, s: ptr<u8>, kind: i32): void {
  dslAddOp(lp, s as usize, cstrLen(s as usize), kind);
}

export fn msDslCheckUnits(u1Ptr: usize, u1Len: i32, u2Ptr: usize, u2Len: i32): bool {
  let u1: usize = unitLookup(u1Ptr, u1Len);
  let u2: usize = unitLookup(u2Ptr, u2Len);
  if (u1 == 0 || u2 == 0) return false;
  return unitCompatible(u1, u2);
}

struct MsDslParser {
  srcPtr: usize;
  lexPtr: usize;
  pos: i32;
  tokCount: i32;
  bp: usize;
  evalBox: ptr<i32>;
}

function tokKind(p: MsDslParser): i32 {
  if (p.pos >= p.tokCount) return LEX_EOF;
  return changetype<DslTok>(dslTokAt(p.lexPtr, p.pos)).kind;
}

function tokPtr(p: MsDslParser): usize {
  return dslTokAt(p.lexPtr, p.pos);
}

function adv(p: MsDslParser): usize {
  let tp: usize = dslTokAt(p.lexPtr, p.pos);
  if (p.pos < p.tokCount - 1) p.pos += 1;
  return tp;
}

function tokTextPtr(p: MsDslParser, tp: usize): usize {
  let t: DslTok = changetype<DslTok>(tp);
  return p.srcPtr + (t.start as usize);
}

function tokTextLen(tp: usize): i32 {
  let t: DslTok = changetype<DslTok>(tp);
  return t.end - t.start;
}

function parseDslNum(p: usize, len: i32, outFloat: ptr<i32>): f64 {
  let i: i32 = 0;
  let intP: f64 = 0.0;
  let fracP: f64 = 0.0;
  let divF: f64 = 1.0;
  outFloat[0] = 0;
  while (i < len) {
    let c: i32 = load<u8>(p + (i as usize)) as i32;
    if (c >= 48 && c <= 57) { intP = intP * 10.0 + ((c - 48) as f64); i += 1; } else break;
  }
  if (i < len && (load<u8>(p + (i as usize)) as i32) == 46) {
    outFloat[0] = 1;
    i += 1;
    while (i < len) {
      let c: i32 = load<u8>(p + (i as usize)) as i32;
      if (c >= 48 && c <= 57) { divF *= 10.0; fracP += ((c - 48) as f64) / divF; i += 1; } else break;
    }
  }
  return intP + fracP;
}

function parseDottedIdent(p: MsDslParser): usize {
  let t0: usize = adv(p);
  let b: usize = stdBufNew(64);
  stdBufSlice(b, tokTextPtr(p, t0), tokTextLen(t0));
  while (tokKind(p) == MS_DOT) {
    adv(p);
    if (tokKind(p) == LEX_IDENT) {
      let tn: usize = adv(p);
      stdBufSlice(b, "." as usize, 1);
      stdBufSlice(b, tokTextPtr(p, tn), tokTextLen(tn));
    }
  }
  return b;
}

function resolveDslFnId(np: usize, nl: i32): i32 {
  if (stdSliceEq(np, nl, "pre" as usize, 3)) return DB_FN_PRE;
  if (stdSliceEq(np, nl, "edge" as usize, 4)) return DB_FN_EDGE;
  if (stdSliceEq(np, nl, "change" as usize, 6)) return DB_FN_CHANGE;
  if (stdSliceEq(np, nl, "sample" as usize, 6)) return DB_FN_SAMPLE;
  if (stdSliceEq(np, nl, "Clock" as usize, 5)) return DB_FN_CLOCK;
  if (stdSliceEq(np, nl, "hold" as usize, 4)) return DB_FN_HOLD;
  if (stdSliceEq(np, nl, "previous" as usize, 8)) return DB_FN_PREVIOUS;
  if (stdSliceEq(np, nl, "interval" as usize, 8)) return DB_FN_INTERVAL;
  if (stdSliceEq(np, nl, "initial" as usize, 7)) return DB_FN_INITIAL;
  if (stdSliceEq(np, nl, "terminal" as usize, 8)) return DB_FN_TERMINAL;
  if (stdSliceEq(np, nl, "sin" as usize, 3)) return DB_FN_SIN;
  if (stdSliceEq(np, nl, "cos" as usize, 3)) return DB_FN_COS;
  if (stdSliceEq(np, nl, "tan" as usize, 3)) return DB_FN_TAN;
  if (stdSliceEq(np, nl, "exp" as usize, 3)) return DB_FN_EXP;
  if (stdSliceEq(np, nl, "log" as usize, 3)) return DB_FN_LOG;
  if (stdSliceEq(np, nl, "sqrt" as usize, 4)) return DB_FN_SQRT;
  if (stdSliceEq(np, nl, "abs" as usize, 3)) return DB_FN_ABS;
  if (stdSliceEq(np, nl, "min" as usize, 3)) return DB_FN_MIN;
  if (stdSliceEq(np, nl, "max" as usize, 3)) return DB_FN_MAX;
  if (stdSliceEq(np, nl, "sinh" as usize, 4)) return DB_FN_SINH;
  if (stdSliceEq(np, nl, "cosh" as usize, 4)) return DB_FN_COSH;
  if (stdSliceEq(np, nl, "tanh" as usize, 4)) return DB_FN_TANH;
  if (stdSliceEq(np, nl, "sign" as usize, 4)) return DB_FN_SIGN;
  return -1;
}

function parsePrimaryExpr(p: MsDslParser): i32 {
  let k: i32 = tokKind(p);
  if (k == MS_MINUS) {
    adv(p);
    return dbExprNeg(p.bp, parsePrimaryExpr(p));
  }
  if (k == MS_KW_IF) {
    adv(p);
    let cond: i32 = parseExprCmp(p);
    if (tokKind(p) == MS_KW_THEN) adv(p);
    let thenE: i32 = parseExprCmp(p);
    if (tokKind(p) == MS_KW_ELSE) adv(p);
    let elseE: i32 = parseExprCmp(p);
    return dbExprIf(p.bp, cond, thenE, elseE);
  }
  if (k == MS_LPAREN) {
    adv(p);
    let e: i32 = parseExprCmp(p);
    if (tokKind(p) == MS_RPAREN) adv(p);
    return e;
  }
  if (k == LEX_INT || k == LEX_FLOAT) {
    let tp: usize = adv(p);
    let v: f64 = parseDslNum(tokTextPtr(p, tp), tokTextLen(tp), p.evalBox);
    return (k == LEX_FLOAT || p.evalBox[0] != 0) ? dbExprReal(p.bp, v) : dbExprInt(p.bp, v as i32);
  }
  if (k == MS_KW_DER) {
    adv(p);
    if (tokKind(p) == MS_LPAREN) adv(p);
    let inner: i32 = parseExprCmp(p);
    if (tokKind(p) == MS_RPAREN) adv(p);
    return dbExprDer(p.bp, inner);
  }
  if (k == LEX_IDENT) {
    let nb: usize = parseDottedIdent(p);
    let np: usize = stdBufDataPtr(nb);
    let nl: i32 = stdBufLen(nb);
    if (tokKind(p) == MS_LPAREN) {
      adv(p);
      let a0: i32 = -1;
      let a1: i32 = -1;
      if (tokKind(p) != MS_RPAREN && tokKind(p) != LEX_EOF) {
        a0 = parseExprCmp(p);
        if (tokKind(p) == MS_COMMA) {
          adv(p);
          a1 = parseExprCmp(p);
        }
      }
      if (tokKind(p) == MS_RPAREN) adv(p);
      let fnId: i32 = resolveDslFnId(np, nl);
      if (fnId >= 0) return dbExprCall(p.bp, fnId, a0, a1);
      return a0 >= 0 ? a0 : dbExprReal(p.bp, 0.0);
    }
    if (stdSliceEq(np, nl, "time" as usize, 4)) return dbExprTime(p.bp);
    if (stdSliceEq(np, nl, "true" as usize, 4)) return dbExprReal(p.bp, 1.0);
    if (stdSliceEq(np, nl, "false" as usize, 5)) return dbExprReal(p.bp, 0.0);
    let vid: i32 = dbFindVar(p.bp, np, nl);
    if (vid >= 0) return dbExprVar(p.bp, vid);
    return dbExprReal(p.bp, 0.0);
  }
  adv(p);
  return dbExprReal(p.bp, 0.0);
}

function parseExprPow(p: MsDslParser): i32 {
  let l: i32 = parsePrimaryExpr(p);
  if (tokKind(p) == MS_CARET) {
    adv(p);
    return dbExprBin(p.bp, DB_OP_POW, l, parseExprPow(p));
  }
  return l;
}

function parseExprMul(p: MsDslParser): i32 {
  let l: i32 = parseExprPow(p);
  while (tokKind(p) == MS_STAR || tokKind(p) == MS_SLASH) {
    let op: i32 = tokKind(p);
    adv(p);
    let r: i32 = parseExprPow(p);
    l = dbExprBin(p.bp, op == MS_STAR ? DB_OP_MUL : DB_OP_DIV, l, r);
  }
  return l;
}

function parseExprSum(p: MsDslParser): i32 {
  let l: i32 = parseExprMul(p);
  while (tokKind(p) == MS_PLUS || tokKind(p) == MS_MINUS) {
    let op: i32 = tokKind(p);
    adv(p);
    let r: i32 = parseExprMul(p);
    l = dbExprBin(p.bp, op == MS_PLUS ? DB_OP_ADD : DB_OP_SUB, l, r);
  }
  return l;
}

function parseExprCmp(p: MsDslParser): i32 {
  let l: i32 = parseExprSum(p);
  let k: i32 = tokKind(p);
  if (k == MS_LT || k == MS_GT || k == MS_OP_LE || k == MS_OP_GE || k == MS_OP_EQEQ || k == MS_OP_NE) {
    adv(p);
    let r: i32 = parseExprSum(p);
    let dbOp: i32 = DB_OP_LT;
    if (k == MS_OP_LE) dbOp = DB_OP_LE;
    else if (k == MS_GT) dbOp = DB_OP_GT;
    else if (k == MS_OP_GE) dbOp = DB_OP_GE;
    else if (k == MS_OP_EQEQ) dbOp = DB_OP_EQ;
    else if (k == MS_OP_NE) dbOp = DB_OP_NE;
    return dbExprBin(p.bp, dbOp, l, r);
  }
  return l;
}

function parseDslEqStmt(p: MsDslParser, isInitial: i32, inWhen: bool, whenCond: i32): void {
  let k: i32 = tokKind(p);
  if (k == MS_KW_WHEN && !inWhen) {
    adv(p);
    let condE: i32 = parseExprCmp(p);
    if (tokKind(p) == MS_KW_THEN) adv(p);
    while (tokKind(p) != MS_KW_END && tokKind(p) != LEX_EOF) {
      let beforeW: i32 = p.pos;
      parseDslEqStmt(p, isInitial, true, condE);
      if (p.pos == beforeW) adv(p);
    }
    if (tokKind(p) == MS_KW_END) {
      adv(p);
      if (tokKind(p) == MS_KW_WHEN) adv(p);
      if (tokKind(p) == MS_SEMI) adv(p);
    }
    return;
  }
  if (k == LEX_IDENT) {
    let tp: usize = tokPtr(p);
    let np: usize = tokTextPtr(p, tp);
    let nl: i32 = tokTextLen(tp);
    if (stdSliceEq(np, nl, "reinit" as usize, 6) && p.pos + 1 < p.tokCount && changetype<DslTok>(dslTokAt(p.lexPtr, p.pos + 1)).kind == MS_LPAREN) {
      adv(p);
      adv(p);
      let vExpr: i32 = parseExprCmp(p);
      if (tokKind(p) == MS_COMMA) adv(p);
      let rExpr: i32 = parseExprCmp(p);
      if (tokKind(p) == MS_RPAREN) adv(p);
      if (tokKind(p) == MS_SEMI) adv(p);
      let act: i32 = dbExprCall(p.bp, DB_FN_REINIT, vExpr, rExpr);
      if (inWhen) dbAddEq(p.bp, DB_EQ_WHEN, whenCond, act, 0);
      return;
    }
    if (stdSliceEq(np, nl, "assert" as usize, 6) && p.pos + 1 < p.tokCount && changetype<DslTok>(dslTokAt(p.lexPtr, p.pos + 1)).kind == MS_LPAREN) {
      adv(p);
      adv(p);
      let cExpr: i32 = parseExprCmp(p);
      if (tokKind(p) == MS_COMMA) {
        adv(p);
        if (tokKind(p) == LEX_STR) adv(p);
        else parseExprCmp(p);
      }
      if (tokKind(p) == MS_RPAREN) adv(p);
      if (tokKind(p) == MS_SEMI) adv(p);
      if (inWhen) {
        dbAddEq(p.bp, DB_EQ_WHEN, whenCond, dbExprCall(p.bp, DB_FN_ASSERT, cExpr, -1), 0);
      } else {
        dbAddEq(p.bp, DB_EQ_ASSERT, cExpr, dbExprReal(p.bp, 0.0), isInitial);
      }
      return;
    }
    if (stdSliceEq(np, nl, "terminate" as usize, 9) && p.pos + 1 < p.tokCount && changetype<DslTok>(dslTokAt(p.lexPtr, p.pos + 1)).kind == MS_LPAREN) {
      adv(p);
      adv(p);
      if (tokKind(p) != MS_RPAREN && tokKind(p) != LEX_EOF) {
        if (tokKind(p) == LEX_STR) adv(p);
        else parseExprCmp(p);
      }
      if (tokKind(p) == MS_RPAREN) adv(p);
      if (tokKind(p) == MS_SEMI) adv(p);
      let tAct: i32 = dbExprCall(p.bp, DB_FN_TERMINATE, -1, -1);
      if (inWhen) {
        dbAddEq(p.bp, DB_EQ_WHEN, whenCond, tAct, 0);
      } else {
        dbAddEq(p.bp, DB_EQ_ASSERT, tAct, dbExprReal(p.bp, 0.0), isInitial);
      }
      return;
    }
  }
  let lhs: i32 = parseExprCmp(p);
  if (tokKind(p) == MS_EQ) {
    adv(p);
    let rhs: i32 = parseExprCmp(p);
    if (inWhen) {
      dbAddEq(p.bp, DB_EQ_WHEN, whenCond, dbExprBin(p.bp, DB_OP_EQ, lhs, rhs), 0);
    } else {
      let eqK: i32 = isInitial != 0 ? DB_EQ_INITIAL : DB_EQ_SIMPLE;
      dbAddEq(p.bp, eqK, lhs, rhs, isInitial);
    }
  }
  if (tokKind(p) == MS_SEMI) adv(p);
}

export fn msDslCompile(
  srcPtr: usize,
  srcLen: i32,
  modelNamePtr: usize,
  modelNameLen: i32,
  extMoSrcPtr: usize,
  extMoSrcLen: i32
): usize {
  let lexPtr: usize = dslNewLexer(srcPtr, srcLen);
  dslSetDefaultComments(lexPtr, 1);
  dslAddLineComment(lexPtr, "//" as usize, 2, 0);
  addKw(lexPtr, "model" as ptr<u8>, MS_KW_MODEL);
  addKw(lexPtr, "parameter" as ptr<u8>, MS_KW_PARAM);
  addKw(lexPtr, "Real" as ptr<u8>, MS_KW_REAL);
  addKw(lexPtr, "equation" as ptr<u8>, MS_KW_EQUATION);
  addKw(lexPtr, "end" as ptr<u8>, MS_KW_END);
  addKw(lexPtr, "use" as ptr<u8>, MS_KW_USE);
  addKw(lexPtr, "modelica" as ptr<u8>, MS_KW_MODELICA);
  addKw(lexPtr, "as" as ptr<u8>, MS_KW_AS);
  addKw(lexPtr, "der" as ptr<u8>, MS_KW_DER);
  addKw(lexPtr, "stream" as ptr<u8>, MS_KW_STREAM);
  addKw(lexPtr, "flow" as ptr<u8>, MS_KW_FLOW);
  addKw(lexPtr, "discrete" as ptr<u8>, MS_KW_DISCRETE);
  addKw(lexPtr, "when" as ptr<u8>, MS_KW_WHEN);
  addKw(lexPtr, "then" as ptr<u8>, MS_KW_THEN);
  addKw(lexPtr, "if" as ptr<u8>, MS_KW_IF);
  addKw(lexPtr, "else" as ptr<u8>, MS_KW_ELSE);
  addOpTok(lexPtr, "<=" as ptr<u8>, MS_OP_LE);
  addOpTok(lexPtr, ">=" as ptr<u8>, MS_OP_GE);
  addOpTok(lexPtr, "==" as ptr<u8>, MS_OP_EQEQ);
  addOpTok(lexPtr, "!=" as ptr<u8>, MS_OP_NE);
  dslTokenize(lexPtr);

  let pPtr: usize = stdAlloc(sizeof(MsDslParser));
  let p: MsDslParser = changetype<MsDslParser>(pPtr);
  p.srcPtr = srcPtr;
  p.lexPtr = lexPtr;
  p.pos = 0;
  p.tokCount = changetype<DslLexer>(lexPtr).tokCount;
  p.bp = daeBuilderNew(modelNamePtr, modelNameLen);
  p.evalBox = stdAlloc(4) as ptr<i32>;

  let b: DaeBuilder = changetype<DaeBuilder>(p.bp);

  while (tokKind(p) != LEX_EOF) {
    let k: i32 = tokKind(p);
    if (k == MS_KW_MODEL) {
      adv(p);
      if (tokKind(p) == LEX_IDENT) adv(p);
      continue;
    }
    if (k == MS_KW_END) {
      adv(p);
      if (tokKind(p) == LEX_IDENT) adv(p);
      if (tokKind(p) == MS_SEMI) adv(p);
      continue;
    }
    if (k == MS_KW_USE) {
      adv(p);
      if (tokKind(p) == MS_KW_MODELICA) adv(p);
      if (tokKind(p) == LEX_IDENT) {
        let clsT: usize = adv(p);
        if (tokKind(p) == MS_KW_AS) adv(p);
        if (tokKind(p) == LEX_IDENT && extMoSrcPtr != 0 && extMoSrcLen > 0) {
          let instT: usize = adv(p);
          let subDae: usize = moFlattenClass(
            extMoSrcPtr, extMoSrcLen,
            tokTextPtr(p, clsT), tokTextLen(clsT),
            MO_ARRAY_SCALARIZE
          );
          dbComposeInto(p.bp, subDae, tokTextPtr(p, instT), tokTextLen(instT));
        }
      }
      if (tokKind(p) == MS_SEMI) adv(p);
      continue;
    }
    if (k == MS_KW_PARAM || k == MS_KW_REAL || k == MS_KW_STREAM || k == MS_KW_FLOW || k == MS_KW_DISCRETE) {
      let isParam: bool = k == MS_KW_PARAM;
      let isDiscrete: bool = k == MS_KW_DISCRETE;
      let vFlags: i32 = DAE_VFLAG_NONE;
      if (k == MS_KW_STREAM) vFlags = DAE_VFLAG_STREAM;
      else if (k == MS_KW_FLOW) vFlags = DAE_VFLAG_FLOW;
      adv(p);
      while (tokKind(p) == MS_KW_REAL || tokKind(p) == MS_KW_STREAM || tokKind(p) == MS_KW_FLOW || tokKind(p) == MS_KW_DISCRETE) {
        let tk2: i32 = tokKind(p);
        if (tk2 == MS_KW_STREAM) vFlags = vFlags | DAE_VFLAG_STREAM;
        else if (tk2 == MS_KW_FLOW) vFlags = vFlags | DAE_VFLAG_FLOW;
        else if (tk2 == MS_KW_DISCRETE) isDiscrete = true;
        adv(p);
      }
      if (tokKind(p) == LEX_IDENT) {
        let nameT: usize = adv(p);
        let unitPtr: usize = 0;
        let unitLen: i32 = 0;
        if (tokKind(p) == LEX_STR) {
          let ut: DslTok = changetype<DslTok>(adv(p));
          unitPtr = srcPtr + ((ut.start + 1) as usize);
          unitLen = (ut.end - ut.start) - 2;
        } else if (tokKind(p) == MS_LBRACK) {
          let lb: DslTok = changetype<DslTok>(adv(p));
          let uStart: i32 = lb.end;
          let uEnd: i32 = uStart;
          while (tokKind(p) != MS_RBRACK && tokKind(p) != LEX_EOF) {
            let ut2: DslTok = changetype<DslTok>(adv(p));
            uEnd = ut2.end;
          }
          if (tokKind(p) == MS_RBRACK) adv(p);
          unitPtr = srcPtr + (uStart as usize);
          unitLen = uEnd - uStart;
        }
        let bindExpr: i32 = -1;
        let startV: f64 = 0.0;
        if (tokKind(p) == MS_EQ) {
          adv(p);
          bindExpr = parseExprCmp(p);
          startV = dbEvalExpr(p.bp, bindExpr, p.evalBox);
        }
        let varb: i32 = isParam ? DAE_VAR_PARAM : (isDiscrete ? DAE_VAR_DISCRETE : DAE_VAR_CONTINUOUS);
        let vid: i32 = dbAddVar(
          p.bp,
          tokTextPtr(p, nameT), tokTextLen(nameT),
          DAE_TYPE_REAL,
          varb,
          DAE_CAUS_LOCAL,
          vFlags,
          startV
        );
        if (bindExpr >= 0) dbSetVarBind(p.bp, vid, bindExpr);
        if (unitLen > 0 && unitLookup(unitPtr, unitLen) == 0) {
          diagBufEmit(b.diagBufPtr, 3005, 0, 0, "Unknown unit expression." as usize, 24);
        }
      }
      if (tokKind(p) == MS_SEMI) adv(p);
      continue;
    }
    if (k == LEX_IDENT) {
      let tp0: usize = tokPtr(p);
      if (
        stdSliceEq(tokTextPtr(p, tp0), tokTextLen(tp0), "initial" as usize, 7) &&
        p.pos + 1 < p.tokCount &&
        changetype<DslTok>(dslTokAt(p.lexPtr, p.pos + 1)).kind == MS_KW_EQUATION
      ) {
        adv(p);
        adv(p);
        while (tokKind(p) != MS_KW_END && tokKind(p) != MS_KW_EQUATION && tokKind(p) != LEX_EOF) {
          let beforeI: i32 = p.pos;
          parseDslEqStmt(p, 1, false, -1);
          if (p.pos == beforeI) adv(p);
        }
        continue;
      }
    }
    if (k == MS_KW_EQUATION) {
      adv(p);
      while (tokKind(p) != MS_KW_END && tokKind(p) != LEX_EOF) {
        let before: i32 = p.pos;
        parseDslEqStmt(p, 0, false, -1);
        if (p.pos == before) adv(p);
      }
      continue;
    }
    adv(p);
  }
  return p.bp;
}

export fn msDslSolveCsv(
  srcPtr: usize,
  srcLen: i32,
  modelNamePtr: usize,
  modelNameLen: i32,
  extMoSrcPtr: usize,
  extMoSrcLen: i32,
  tEnd: f64,
  steps: i32
): usize {
  if (steps <= 0 || tEnd <= 0.0) return 0;
  let bp: usize = msDslCompile(srcPtr, srcLen, modelNamePtr, modelNameLen, extMoSrcPtr, extMoSrcLen);
  dbSimplify(bp);
  let dm: usize = daeBuilderToModel(bp);
  daeStructuralSimplify(dm);
  let n: i32 = daeActiveVarCount(dm);
  let outStates: ptr<f64> = stdAlloc(steps * (n > 0 ? n : 1) * 8) as ptr<f64>;
  let rc: i32 = daeSolve(dm, tEnd, steps, outStates);
  if (rc < 0) return 0;
  return daeFormatCsv(bp, dm, outStates, steps, tEnd / (steps as f64));
}

export fn msDslEmitFmu(
  srcPtr: usize,
  srcLen: i32,
  modelNamePtr: usize,
  modelNameLen: i32,
  extMoSrcPtr: usize,
  extMoSrcLen: i32,
  guidPtr: usize,
  guidLen: i32
): usize {
  let bp: usize = msDslCompile(srcPtr, srcLen, modelNamePtr, modelNameLen, extMoSrcPtr, extMoSrcLen);
  dbSimplify(bp);
  let gp: usize = (guidPtr != 0 && guidLen > 0) ? guidPtr : ("{ms-dsl-guid}" as usize);
  let gl: i32 = (guidPtr != 0 && guidLen > 0) ? guidLen : 13;
  return daeEmitFmuXml(bp, gp, gl);
}

export fn msDslEmitHil(
  srcPtr: usize,
  srcLen: i32,
  modelNamePtr: usize,
  modelNameLen: i32,
  extMoSrcPtr: usize,
  extMoSrcLen: i32
): usize {
  let bp: usize = msDslCompile(srcPtr, srcLen, modelNamePtr, modelNameLen, extMoSrcPtr, extMoSrcLen);
  dbSimplify(bp);
  return daeEmitC99Hil(bp);
}
