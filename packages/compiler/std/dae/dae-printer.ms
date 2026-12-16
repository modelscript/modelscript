// SPDX-License-Identifier: AGPL-3.0-or-later
// Deterministic Flat Modelica (.mo) Printer from DaeBuilder.

import { stdAlloc } from "../alloc/arena";
import { floorF64 } from "../math/ad-dual-unboxed";
import { stdBufByte, stdBufI32, stdBufNew, stdBufSlice, stdBufStr } from "../text/buf";
import {
  DAE_TYPE_BOOL,
  DAE_TYPE_INT,
  DAE_TYPE_REAL,
  DAE_TYPE_STRING,
  DAE_VAR_CONST,
  DAE_VAR_DISCRETE,
  DAE_VAR_PARAM,
} from "./dae-model";
import {
  DAE_CAUS_INPUT,
  DAE_CAUS_OUTPUT,
  DAE_VFLAG_FINAL,
  DAE_VFLAG_FLOW,
  DAE_VFLAG_PROTECTED,
  DAE_VFLAG_STREAM,
  DB_EQ_ASSERT,
  DB_EQ_INITIAL,
  DB_EQ_REMOVED,
  DB_EQ_SIMPLE,
  DB_EQ_WHEN,
  DB_EXPR_BIN,
  DB_EXPR_BOOL,
  DB_EXPR_CALL,
  DB_EXPR_DER,
  DB_EXPR_IF,
  DB_EXPR_INT,
  DB_EXPR_NEG,
  DB_EXPR_REAL,
  DB_EXPR_STR,
  DB_EXPR_VAR,
  DB_FN_ABS,
  DB_FN_ACOS,
  DB_FN_ASIN,
  DB_FN_ASSERT,
  DB_FN_ATAN,
  DB_FN_ATAN2,
  DB_FN_CEIL,
  DB_FN_CHANGE,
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
  DB_FN_TERMINATE,
  DB_FN_TIME,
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
  dbEqPtr,
  dbExprPtr,
  dbStrLen,
  dbStrPtr,
  dbVarPtr,
  DaeBuilder,
  DaeEqRec,
  DaeExprRec,
  DaeVarRec,
} from "./dae-builder";

fn bufF64Simple(buf: usize, val: f64): void {
  if (val != val) {
    stdBufStr(buf, "NaN" as ptr<u8>);
    return;
  }
  if (val > 1.0e308) {
    stdBufStr(buf, "1.0e308" as ptr<u8>);
    return;
  }
  if (val < -1.0e308) {
    stdBufStr(buf, "-1.0e308" as ptr<u8>);
    return;
  }
  if (val < 0.0) {
    stdBufByte(buf, 45);
    val = -val;
  }
  if (val == 0.0 || val < 1.0e-15) {
    stdBufStr(buf, "0.0" as ptr<u8>);
    return;
  }
  if (val >= 1.0e9 || val < 1.0e-5) {
    let exp: i32 = 0;
    let m: f64 = val;
    while (m >= 10.0 && exp < 320) {
      m *= 0.1;
      exp += 1;
    }
    while (m < 1.0 && exp > -320) {
      m *= 10.0;
      exp -= 1;
    }
    let rounded: f64 = m + 0.5e-6;
    if (rounded >= 10.0) {
      rounded *= 0.1;
      exp += 1;
    }
    let lead: i32 = floorF64(rounded) as i32;
    stdBufI32(buf, lead);
    stdBufByte(buf, 46);
    let fPart: i32 = ((rounded - (lead as f64)) * 1000000.0) as i32;
    if (fPart <= 0) {
      stdBufByte(buf, 48);
    } else {
      if (fPart > 999999) fPart = 999999;
      let div: i32 = 100000;
      while (div >= 1) {
        let d: i32 = (fPart / div) % 10;
        stdBufByte(buf, 48 + d);
        if (fPart % div == 0) break;
        div /= 10;
      }
    }
    stdBufByte(buf, 101); // 'e'
    if (exp < 0) {
      stdBufByte(buf, 45);
      exp = -exp;
    } else {
      stdBufByte(buf, 43);
    }
    stdBufI32(buf, exp);
    return;
  }
  let rVal: f64 = val + 0.5e-6;
  let intPart: i32 = floorF64(rVal) as i32;
  stdBufI32(buf, intPart);
  let frac: f64 = rVal - (intPart as f64);
  stdBufByte(buf, 46); // '.'
  if (frac < 0.000001) {
    stdBufByte(buf, 48);
    return;
  }
  let scaled: i32 = (frac * 1000000.0) as i32;
  if (scaled <= 0) {
    stdBufByte(buf, 48);
    return;
  }
  if (scaled > 999999) scaled = 999999;
  let div: i32 = 100000;
  while (div >= 1) {
    let d: i32 = (scaled / div) % 10;
    stdBufByte(buf, 48 + d);
    if (scaled % div == 0) break;
    div /= 10;
  }
}

fn binOpPrec(op: i32): i32 {
  if (op == DB_OP_POW) return 6;
  if (op == DB_OP_MUL || op == DB_OP_DIV) return 4;
  if (op == DB_OP_ADD || op == DB_OP_SUB) return 3;
  return 2;
}

fn printExprPrec(bp: usize, exprId: i32, buf: usize, parentPrec: i32): void {
  let ep: usize = dbExprPtr(bp, exprId);
  if (ep == 0) {
    stdBufStr(buf, "0.0" as ptr<u8>);
    return;
  }
  let e: DaeExprRec = changetype<DaeExprRec>(ep);
  if (e.kind == DB_EXPR_INT) {
    stdBufI32(buf, e.data1);
    return;
  }
  if (e.kind == DB_EXPR_REAL) {
    bufF64Simple(buf, e.realVal);
    return;
  }
  if (e.kind == DB_EXPR_BOOL) {
    stdBufStr(buf, (e.data1 != 0 ? "true" : "false") as ptr<u8>);
    return;
  }
  if (e.kind == DB_EXPR_STR) {
    stdBufByte(buf, 34);
    if (e.data1 >= 0) {
      stdBufSlice(buf, dbStrPtr(bp, e.data1), dbStrLen(bp, e.data1));
    }
    stdBufByte(buf, 34);
    return;
  }
  if (e.kind == DB_EXPR_VAR) {
    let v: DaeVarRec = changetype<DaeVarRec>(dbVarPtr(bp, e.data1));
    stdBufSlice(buf, dbStrPtr(bp, v.nameId), dbStrLen(bp, v.nameId));
    return;
  }
  if (e.kind == DB_EXPR_DER) {
    stdBufStr(buf, "der(" as ptr<u8>);
    printExprPrec(bp, e.left, buf, 0);
    stdBufByte(buf, 41);
    return;
  }
  if (e.kind == DB_EXPR_NEG) {
    let needParens: bool = parentPrec > 0;
    if (needParens) stdBufByte(buf, 40);
    stdBufByte(buf, 45);
    printExprPrec(bp, e.left, buf, 5);
    if (needParens) stdBufByte(buf, 41);
    return;
  }
  if (e.kind == DB_EXPR_BIN) {
    let prec: i32 = binOpPrec(e.op);
    let needParens: bool = prec < parentPrec;
    if (needParens) stdBufByte(buf, 40);
    let lPrec: i32 = e.op == DB_OP_POW ? 7 : prec;
    let rPrec: i32 = (e.op == DB_OP_SUB || e.op == DB_OP_DIV) ? (prec + 1) : (e.op == DB_OP_POW ? prec : (prec + (prec == 2 ? 1 : 0)));
    printExprPrec(bp, e.left, buf, lPrec);
    if (e.op == DB_OP_ADD) stdBufStr(buf, " + " as ptr<u8>);
    else if (e.op == DB_OP_SUB) stdBufStr(buf, " - " as ptr<u8>);
    else if (e.op == DB_OP_MUL) stdBufStr(buf, " * " as ptr<u8>);
    else if (e.op == DB_OP_DIV) stdBufStr(buf, " / " as ptr<u8>);
    else if (e.op == DB_OP_POW) stdBufStr(buf, " ^ " as ptr<u8>);
    else if (e.op == DB_OP_LT) stdBufStr(buf, " < " as ptr<u8>);
    else if (e.op == DB_OP_LE) stdBufStr(buf, " <= " as ptr<u8>);
    else if (e.op == DB_OP_GT) stdBufStr(buf, " > " as ptr<u8>);
    else if (e.op == DB_OP_GE) stdBufStr(buf, " >= " as ptr<u8>);
    else if (e.op == DB_OP_EQ) stdBufStr(buf, " == " as ptr<u8>);
    else if (e.op == DB_OP_NE) stdBufStr(buf, " <> " as ptr<u8>);
    printExprPrec(bp, e.right, buf, rPrec);
    if (needParens) stdBufByte(buf, 41);
    return;
  }
  if (e.kind == DB_EXPR_IF) {
    let needParens: bool = parentPrec > 0;
    if (needParens) stdBufByte(buf, 40);
    stdBufStr(buf, "if " as ptr<u8>);
    printExprPrec(bp, e.data1, buf, 0);
    stdBufStr(buf, " then " as ptr<u8>);
    printExprPrec(bp, e.left, buf, 0);
    stdBufStr(buf, " else " as ptr<u8>);
    printExprPrec(bp, e.right, buf, 0);
    if (needParens) stdBufByte(buf, 41);
    return;
  }
  if (e.kind == DB_EXPR_CALL) {
    let fnId: i32 = e.data1;
    if (fnId == DB_FN_TIME) { stdBufStr(buf, "time" as ptr<u8>); return; }
    if (fnId == DB_FN_INITIAL) { stdBufStr(buf, "initial()" as ptr<u8>); return; }
    if (fnId == DB_FN_TERMINAL) { stdBufStr(buf, "terminal()" as ptr<u8>); return; }
    if (fnId == DB_FN_TERMINATE && e.left < 0) {
      stdBufStr(buf, "terminate(" as ptr<u8>);
      stdBufByte(buf, 34);
      stdBufByte(buf, 34);
      stdBufByte(buf, 41);
      return;
    }
    if (fnId == DB_FN_SIN) stdBufStr(buf, "sin(" as ptr<u8>);
    else if (fnId == DB_FN_COS) stdBufStr(buf, "cos(" as ptr<u8>);
    else if (fnId == DB_FN_TAN) stdBufStr(buf, "tan(" as ptr<u8>);
    else if (fnId == DB_FN_ASIN) stdBufStr(buf, "asin(" as ptr<u8>);
    else if (fnId == DB_FN_ACOS) stdBufStr(buf, "acos(" as ptr<u8>);
    else if (fnId == DB_FN_ATAN) stdBufStr(buf, "atan(" as ptr<u8>);
    else if (fnId == DB_FN_ATAN2) stdBufStr(buf, "atan2(" as ptr<u8>);
    else if (fnId == DB_FN_SINH) stdBufStr(buf, "sinh(" as ptr<u8>);
    else if (fnId == DB_FN_COSH) stdBufStr(buf, "cosh(" as ptr<u8>);
    else if (fnId == DB_FN_TANH) stdBufStr(buf, "tanh(" as ptr<u8>);
    else if (fnId == DB_FN_EXP) stdBufStr(buf, "exp(" as ptr<u8>);
    else if (fnId == DB_FN_LOG) stdBufStr(buf, "log(" as ptr<u8>);
    else if (fnId == DB_FN_SQRT) stdBufStr(buf, "sqrt(" as ptr<u8>);
    else if (fnId == DB_FN_ABS) stdBufStr(buf, "abs(" as ptr<u8>);
    else if (fnId == DB_FN_FLOOR) stdBufStr(buf, "floor(" as ptr<u8>);
    else if (fnId == DB_FN_CEIL) stdBufStr(buf, "ceil(" as ptr<u8>);
    else if (fnId == DB_FN_MOD) stdBufStr(buf, "mod(" as ptr<u8>);
    else if (fnId == DB_FN_REM) stdBufStr(buf, "rem(" as ptr<u8>);
    else if (fnId == DB_FN_SIGN) stdBufStr(buf, "sign(" as ptr<u8>);
    else if (fnId == DB_FN_MIN) stdBufStr(buf, "min(" as ptr<u8>);
    else if (fnId == DB_FN_MAX) stdBufStr(buf, "max(" as ptr<u8>);
    else if (fnId == DB_FN_EDGE) stdBufStr(buf, "edge(" as ptr<u8>);
    else if (fnId == DB_FN_PRE) stdBufStr(buf, "pre(" as ptr<u8>);
    else if (fnId == DB_FN_CHANGE) stdBufStr(buf, "change(" as ptr<u8>);
    else if (fnId == DB_FN_SAMPLE) stdBufStr(buf, "sample(" as ptr<u8>);
    else if (fnId == DB_FN_REINIT) stdBufStr(buf, "reinit(" as ptr<u8>);
    else if (fnId == DB_FN_DELAY) stdBufStr(buf, "delay(" as ptr<u8>);
    else if (fnId == DB_FN_PREVIOUS) stdBufStr(buf, "previous(" as ptr<u8>);
    else if (fnId == DB_FN_INTERVAL) stdBufStr(buf, "interval(" as ptr<u8>);
    else if (fnId == DB_FN_HOLD) stdBufStr(buf, "hold(" as ptr<u8>);
    else if (fnId == DB_FN_SUBSAMPLE) stdBufStr(buf, "subSample(" as ptr<u8>);
    else if (fnId == DB_FN_SUPERSAMPLE) stdBufStr(buf, "superSample(" as ptr<u8>);
    else if (fnId == DB_FN_CLOCK) stdBufStr(buf, "Clock(" as ptr<u8>);
    else if (fnId == DB_FN_ASSERT) stdBufStr(buf, "assert(" as ptr<u8>);
    else if (fnId == DB_FN_TERMINATE) stdBufStr(buf, "terminate(" as ptr<u8>);
    else if (fnId == DB_FN_DEF_INSTREAM) stdBufStr(buf, "inStream(" as ptr<u8>);
    else if (fnId == DB_FN_DEF_ACTSTREAM) stdBufStr(buf, "actualStream(" as ptr<u8>);
    else if (fnId == DB_FN_DEF_CARD) stdBufStr(buf, "cardinality(" as ptr<u8>);
    else if (fnId == DB_FN_DEF_ISROOT) stdBufStr(buf, "Connections.isRoot(" as ptr<u8>);
    else stdBufStr(buf, "call(" as ptr<u8>);
    if (e.left >= 0) {
      printExprPrec(bp, e.left, buf, 0);
      if (e.right >= 0) {
        stdBufStr(buf, ", " as ptr<u8>);
        printExprPrec(bp, e.right, buf, 0);
      }
    }
    stdBufByte(buf, 41);
  }
}

fn printExpr(bp: usize, exprId: i32, buf: usize): void {
  printExprPrec(bp, exprId, buf, 0);
}

fn printTypedScalar(buf: usize, varType: i32, val: f64): void {
  if (varType == DAE_TYPE_INT) {
    stdBufI32(buf, val as i32);
  } else if (varType == DAE_TYPE_BOOL) {
    stdBufStr(buf, (val != 0.0 ? "true" : "false") as ptr<u8>);
  } else {
    bufF64Simple(buf, val);
  }
}

fn printQuotedLit(buf: usize, sPtr: usize, sLen: i32): void {
  stdBufByte(buf, 34);
  stdBufSlice(buf, sPtr, sLen);
  stdBufByte(buf, 34);
}

fn printEqItem(bp: usize, eq: DaeEqRec, buf: usize): void {
  if (eq.kind == DB_EQ_ASSERT) {
    let lp: usize = dbExprPtr(bp, eq.lhs);
    if (lp != 0) {
      let le: DaeExprRec = changetype<DaeExprRec>(lp);
      if (le.kind == DB_EXPR_CALL && le.data1 == DB_FN_TERMINATE) {
        stdBufStr(buf, "  terminate(" as ptr<u8>);
        if (le.left >= 0) printExpr(bp, le.left, buf);
        else printQuotedLit(buf, 0, 0);
        stdBufStr(buf, ");" as ptr<u8>);
        stdBufByte(buf, 10);
        return;
      }
      if (le.kind == DB_EXPR_CALL && le.data1 == DB_FN_ASSERT && le.left >= 0) {
        stdBufStr(buf, "  assert(" as ptr<u8>);
        printExpr(bp, le.left, buf);
        stdBufStr(buf, ", " as ptr<u8>);
        if (le.right >= 0) printExpr(bp, le.right, buf);
        else printQuotedLit(buf, "assertion" as usize, 9);
        stdBufStr(buf, ");" as ptr<u8>);
        stdBufByte(buf, 10);
        return;
      }
    }
    stdBufStr(buf, "  assert(" as ptr<u8>);
    printExpr(bp, eq.lhs, buf);
    stdBufStr(buf, ", " as ptr<u8>);
    printQuotedLit(buf, "assertion" as usize, 9);
    stdBufStr(buf, ");" as ptr<u8>);
    stdBufByte(buf, 10);
    return;
  }
  if (eq.kind == DB_EQ_WHEN) {
    stdBufStr(buf, "  when " as ptr<u8>);
    printExpr(bp, eq.lhs, buf);
    stdBufStr(buf, " then" as ptr<u8>);
    stdBufByte(buf, 10);
    stdBufStr(buf, "    " as ptr<u8>);
    let rp: usize = dbExprPtr(bp, eq.rhs);
    if (rp != 0) {
      let re: DaeExprRec = changetype<DaeExprRec>(rp);
      if (re.kind == DB_EXPR_CALL && re.data1 == DB_FN_REINIT && re.left >= 0 && re.right >= 0) {
        stdBufStr(buf, "reinit(" as ptr<u8>);
        printExpr(bp, re.left, buf);
        stdBufStr(buf, ", " as ptr<u8>);
        printExpr(bp, re.right, buf);
        stdBufByte(buf, 41);
      } else if (re.kind == DB_EXPR_CALL && re.data1 == DB_FN_TERMINATE) {
        stdBufStr(buf, "terminate(" as ptr<u8>);
        if (re.left >= 0) printExpr(bp, re.left, buf);
        else printQuotedLit(buf, 0, 0);
        stdBufByte(buf, 41);
      } else if (re.kind == DB_EXPR_CALL && re.data1 == DB_FN_ASSERT && re.left >= 0) {
        stdBufStr(buf, "assert(" as ptr<u8>);
        printExpr(bp, re.left, buf);
        stdBufStr(buf, ", " as ptr<u8>);
        if (re.right >= 0) printExpr(bp, re.right, buf);
        else printQuotedLit(buf, "assertion" as usize, 9);
        stdBufByte(buf, 41);
      } else if (re.kind == DB_EXPR_BIN && re.op == DB_OP_EQ && re.left >= 0 && re.right >= 0) {
        printExpr(bp, re.left, buf);
        stdBufStr(buf, " = " as ptr<u8>);
        printExpr(bp, re.right, buf);
      } else {
        printExpr(bp, eq.rhs, buf);
      }
    } else {
      stdBufStr(buf, "0 = 0" as ptr<u8>);
    }
    stdBufByte(buf, 59);
    stdBufByte(buf, 10);
    stdBufStr(buf, "  end when;" as ptr<u8>);
    stdBufByte(buf, 10);
    return;
  }
  stdBufStr(buf, "  " as ptr<u8>);
  printExpr(bp, eq.lhs, buf);
  stdBufStr(buf, " = " as ptr<u8>);
  printExpr(bp, eq.rhs, buf);
  stdBufByte(buf, 59);
  stdBufByte(buf, 10);
}

export fn daePrintFlatMo(bp: usize): usize {
  let b: DaeBuilder = changetype<DaeBuilder>(bp);
  let buf: usize = stdBufNew(4096);
  stdBufStr(buf, "class " as ptr<u8>);
  stdBufSlice(buf, dbStrPtr(bp, b.nameId), dbStrLen(bp, b.nameId));
  stdBufByte(buf, 10);

  for (let i: i32 = 0; i < b.varCount; i += 1) {
    let v: DaeVarRec = changetype<DaeVarRec>(dbVarPtr(bp, i));
    if (v.removed != 0) continue;
    stdBufStr(buf, "  " as ptr<u8>);
    if ((v.flags & DAE_VFLAG_PROTECTED) != 0) stdBufStr(buf, "protected " as ptr<u8>);
    if ((v.flags & DAE_VFLAG_FINAL) != 0) stdBufStr(buf, "final " as ptr<u8>);
    if ((v.flags & DAE_VFLAG_FLOW) != 0) stdBufStr(buf, "flow " as ptr<u8>);
    if ((v.flags & DAE_VFLAG_STREAM) != 0) stdBufStr(buf, "stream " as ptr<u8>);
    if (v.variability == DAE_VAR_PARAM) stdBufStr(buf, "parameter " as ptr<u8>);
    else if (v.variability == DAE_VAR_CONST) stdBufStr(buf, "constant " as ptr<u8>);
    else if (v.variability == DAE_VAR_DISCRETE) stdBufStr(buf, "discrete " as ptr<u8>);
    if (v.causality == DAE_CAUS_INPUT) stdBufStr(buf, "input " as ptr<u8>);
    else if (v.causality == DAE_CAUS_OUTPUT) stdBufStr(buf, "output " as ptr<u8>);

    if (v.varType == DAE_TYPE_INT) stdBufStr(buf, "Integer " as ptr<u8>);
    else if (v.varType == DAE_TYPE_BOOL) stdBufStr(buf, "Boolean " as ptr<u8>);
    else if (v.varType == DAE_TYPE_STRING) stdBufStr(buf, "String " as ptr<u8>);
    else stdBufStr(buf, "Real " as ptr<u8>);

    stdBufSlice(buf, dbStrPtr(bp, v.nameId), dbStrLen(bp, v.nameId));
    if (v.bindExpr >= 0) {
      stdBufStr(buf, " = " as ptr<u8>);
      printExpr(bp, v.bindExpr, buf);
    } else if (v.variability == DAE_VAR_PARAM || v.variability == DAE_VAR_CONST) {
      stdBufStr(buf, " = " as ptr<u8>);
      printTypedScalar(buf, v.varType, v.startVal);
    } else if (v.hasStart != 0) {
      stdBufStr(buf, "(start = " as ptr<u8>);
      printTypedScalar(buf, v.varType, v.startVal);
      stdBufByte(buf, 41);
    }
    stdBufByte(buf, 59);
    stdBufByte(buf, 10);
  }

  let hasInit: bool = false;
  let hasEq: bool = false;
  for (let i: i32 = 0; i < b.eqCount; i += 1) {
    let eq: DaeEqRec = changetype<DaeEqRec>(dbEqPtr(bp, i));
    if (eq.kind == DB_EQ_REMOVED) continue;
    if (eq.kind == DB_EQ_INITIAL || eq.isInitial != 0) hasInit = true;
    else hasEq = true;
  }

  if (hasInit) {
    stdBufStr(buf, "initial equation" as ptr<u8>);
    stdBufByte(buf, 10);
    for (let i: i32 = 0; i < b.eqCount; i += 1) {
      let eq: DaeEqRec = changetype<DaeEqRec>(dbEqPtr(bp, i));
      if (eq.kind == DB_EQ_REMOVED || (eq.kind != DB_EQ_INITIAL && eq.isInitial == 0)) continue;
      printEqItem(bp, eq, buf);
    }
  }

  if (hasEq) {
    stdBufStr(buf, "equation" as ptr<u8>);
    stdBufByte(buf, 10);
    for (let i: i32 = 0; i < b.eqCount; i += 1) {
      let eq: DaeEqRec = changetype<DaeEqRec>(dbEqPtr(bp, i));
      if (eq.kind == DB_EQ_REMOVED || eq.kind == DB_EQ_INITIAL || eq.isInitial != 0) continue;
      printEqItem(bp, eq, buf);
    }
  }

  stdBufStr(buf, "end " as ptr<u8>);
  stdBufSlice(buf, dbStrPtr(bp, b.nameId), dbStrLen(bp, b.nameId));
  stdBufByte(buf, 59);
  stdBufByte(buf, 10);
  return buf;
}

export enum DaePrintFormat {
  FlatModelica = 0,
}

export struct DaePrinter {
  daePtr: usize;
  format: i32;

  fn create(daePtr: usize): ptr<DaePrinter> {
    let p: usize = stdAlloc(sizeof(DaePrinter));
    let pr: ptr<DaePrinter> = p as ptr<DaePrinter>;
    pr.daePtr = daePtr;
    pr.format = DaePrintFormat.FlatModelica as i32;
    return pr;
  }

  fn fromBuilder(b: ptr<DaeBuilder>): ptr<DaePrinter> {
    return DaePrinter.create(b as usize);
  }

  fn printFlatMo(self: ptr<DaePrinter>): usize {
    return daePrintFlatMo(self.daePtr);
  }

  fn print(self: ptr<DaePrinter>, fmt: DaePrintFormat): usize {
    self.format = fmt as i32;
    let res: usize = 0;
    match (fmt) {
      FlatModelica => {
        res = daePrintFlatMo(self.daePtr);
      },
      _ => {
        res = daePrintFlatMo(self.daePtr);
      },
    }
    return res;
  }
}
