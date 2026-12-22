// SPDX-License-Identifier: AGPL-3.0-or-later
// Human-readable printer for SoA DaeModel variables, expressions, and equations.
import { String } from "../text/string";
import { StringBuffer } from "../text/string-buffer";
import {
  DAE_CAUS_INPUT,
  DAE_CAUS_OUTPUT,
  DAE_EQ_INITIAL,
  DAE_EQ_REMOVED,
  DAE_EQ_WHEN,
  DAE_EX_BIN,
  DAE_EX_BOOL,
  DAE_EX_CALL,
  DAE_EX_DER,
  DAE_EX_IF,
  DAE_EX_INT,
  DAE_EX_NEG,
  DAE_EX_PRE,
  DAE_EX_REAL,
  DAE_EX_SUBSCRIPT,
  DAE_EX_TIME,
  DAE_EX_VAR,
  DAE_FN_ABS,
  DAE_FN_ATAN2,
  DAE_FN_COS,
  DAE_FN_EXP,
  DAE_FN_HOMOTOPY,
  DAE_FN_LOG,
  DAE_FN_MAX,
  DAE_FN_MIN,
  DAE_FN_NOEVENT,
  DAE_FN_POW,
  DAE_FN_SIN,
  DAE_FN_SQRT,
  DAE_FN_TAN,
  DAE_FN_TANH,
  DAE_FN_TIME,
  DAE_OP_ADD,
  DAE_OP_AND,
  DAE_OP_DIV,
  DAE_OP_EQ,
  DAE_OP_GE,
  DAE_OP_GT,
  DAE_OP_LE,
  DAE_OP_LT,
  DAE_OP_MUL,
  DAE_OP_NE,
  DAE_OP_OR,
  DAE_OP_POW,
  DAE_OP_SUB,
  DAE_TYPE_BOOL,
  DAE_TYPE_INT,
  DAE_VAR_CONST,
  DAE_VAR_DISCRETE,
  DAE_VAR_PARAM,
  DAE_VFLAG_FLOW,
  DAE_VFLAG_REMOVED,
  DAE_VFLAG_STREAM,
  DaeModel,
  daeModelName,
  daeVarName,
} from "./dae-model";
import { daeShapeToString } from "./shape";

function dpFnName(fnId: i32): String {
  if (fnId == DAE_FN_SIN) { let s: String = "sin"; return s; }
  if (fnId == DAE_FN_COS) { let s: String = "cos"; return s; }
  if (fnId == DAE_FN_TAN) { let s: String = "tan"; return s; }
  if (fnId == DAE_FN_EXP) { let s: String = "exp"; return s; }
  if (fnId == DAE_FN_LOG) { let s: String = "log"; return s; }
  if (fnId == DAE_FN_SQRT) { let s: String = "sqrt"; return s; }
  if (fnId == DAE_FN_ABS) { let s: String = "abs"; return s; }
  if (fnId == DAE_FN_TANH) { let s: String = "tanh"; return s; }
  if (fnId == DAE_FN_MIN) { let s: String = "min"; return s; }
  if (fnId == DAE_FN_MAX) { let s: String = "max"; return s; }
  if (fnId == DAE_FN_TIME) { let s: String = "time"; return s; }
  if (fnId == DAE_FN_NOEVENT) { let s: String = "noEvent"; return s; }
  if (fnId == DAE_FN_HOMOTOPY) { let s: String = "homotopy"; return s; }
  if (fnId == DAE_FN_POW) { let s: String = "pow"; return s; }
  if (fnId == DAE_FN_ATAN2) { let s: String = "atan2"; return s; }
  let fb: String = "fn";
  return fb;
}

function dpOpStr(op: i32): String {
  if (op == DAE_OP_ADD) { let s: String = " + "; return s; }
  if (op == DAE_OP_SUB) { let s: String = " - "; return s; }
  if (op == DAE_OP_MUL) { let s: String = " * "; return s; }
  if (op == DAE_OP_DIV) { let s: String = " / "; return s; }
  if (op == DAE_OP_POW) { let s: String = " ^ "; return s; }
  if (op == DAE_OP_LT) { let s: String = " < "; return s; }
  if (op == DAE_OP_LE) { let s: String = " <= "; return s; }
  if (op == DAE_OP_GT) { let s: String = " > "; return s; }
  if (op == DAE_OP_GE) { let s: String = " >= "; return s; }
  if (op == DAE_OP_EQ) { let s: String = " == "; return s; }
  if (op == DAE_OP_NE) { let s: String = " <> "; return s; }
  if (op == DAE_OP_AND) { let s: String = " and "; return s; }
  if (op == DAE_OP_OR) { let s: String = " or "; return s; }
  let fb: String = " ? ";
  return fb;
}

export function daePrintExpr(m: DaeModel, exprId: i32, sb: StringBuffer): void {
  if (exprId < 0 || exprId >= m.exCount) {
    let z: String = "0.0";
    sb.append(z);
    return;
  }
  let kind: i32 = 0;
  let op: i32 = 0;
  let d1: i32 = 0;
  let left: i32 = -1;
  let right: i32 = -1;
  let extra: i32 = -1;
  let rval: f64 = 0.0;
  unsafe {
    kind = m.exKind[exprId];
    op = m.exOp[exprId];
    d1 = m.exData1[exprId];
    left = m.exLeft[exprId];
    right = m.exRight[exprId];
    extra = m.exExtra[exprId];
    rval = m.exReal[exprId];
  }

  if (kind == DAE_EX_INT) {
    sb.appendI32(d1);
    return;
  }
  if (kind == DAE_EX_REAL) {
    sb.appendF64(rval, 6);
    return;
  }
  if (kind == DAE_EX_BOOL) {
    sb.appendBool(d1 != 0);
    return;
  }
  if (kind == DAE_EX_TIME) {
    let ts: String = "time";
    sb.append(ts);
    return;
  }
  if (kind == DAE_EX_VAR) {
    sb.append(daeVarName(m, d1));
    return;
  }
  if (kind == DAE_EX_PRE) {
    let p0: String = "pre(";
    let p1: String = ")";
    sb.append(p0);
    sb.append(daeVarName(m, d1));
    sb.append(p1);
    return;
  }
  if (kind == DAE_EX_DER) {
    let p0: String = "der(";
    let p1: String = ")";
    sb.append(p0);
    daePrintExpr(m, left, sb);
    sb.append(p1);
    return;
  }
  if (kind == DAE_EX_NEG) {
    let p0: String = "(-";
    let p1: String = ")";
    sb.append(p0);
    daePrintExpr(m, left, sb);
    sb.append(p1);
    return;
  }
  if (kind == DAE_EX_BIN) {
    let lp: String = "(";
    let rp: String = ")";
    sb.append(lp);
    daePrintExpr(m, left, sb);
    sb.append(dpOpStr(op));
    daePrintExpr(m, right, sb);
    sb.append(rp);
    return;
  }
  if (kind == DAE_EX_IF) {
    let sIf: String = "if ";
    let sThen: String = " then ";
    let sElse: String = " else ";
    sb.append(sIf);
    daePrintExpr(m, left, sb);
    sb.append(sThen);
    daePrintExpr(m, right, sb);
    sb.append(sElse);
    daePrintExpr(m, extra, sb);
    return;
  }
  if (kind == DAE_EX_CALL) {
    let lp: String = "(";
    let rp: String = ")";
    let comma: String = ", ";
    sb.append(dpFnName(d1));
    sb.append(lp);
    if (d1 != DAE_FN_TIME) {
      daePrintExpr(m, left, sb);
      if (right >= 0) {
        sb.append(comma);
        daePrintExpr(m, right, sb);
      }
    }
    sb.append(rp);
    return;
  }
  if (kind == DAE_EX_SUBSCRIPT) {
    let lb: String = "[";
    let rb: String = "]";
    let comma: String = ", ";
    daePrintExpr(m, left, sb);
    sb.append(lb);
    sb.appendI32(d1);
    if (right >= 0) {
      sb.append(comma);
      sb.appendI32(right);
    }
    sb.append(rb);
    return;
  }
}

export function daeExprToString(m: DaeModel, exprId: i32): String {
  let sb: StringBuffer = new StringBuffer(64);
  daePrintExpr(m, exprId, sb);
  return sb.toString();
}

export function daePrintModel(m: DaeModel, sb: StringBuffer): void {
  let sClass: String = "class ";
  let sNl: String = "\n";
  let sSemi: String = ";\n";
  let sEq: String = " = ";
  let sEqHdr: String = "equation\n";
  let sInitHdr: String = "initial equation\n";
  let sEnd: String = "end ";
  let sIndent: String = "  ";
  let sFlow: String = "flow ";
  let sStream: String = "stream ";
  let sParam: String = "parameter ";
  let sConst: String = "constant ";
  let sDisc: String = "discrete ";
  let sIn: String = "input ";
  let sOut: String = "output ";
  let sReal: String = "Real ";
  let sInt: String = "Integer ";
  let sBool: String = "Boolean ";
  let sStart0: String = "(start = ";
  let sStart1: String = ")";
  let sWhen0: String = "when ";
  let sWhen1: String = " then\n    ";
  let sWhen2: String = ";\n  end when;\n";

  sb.append(sClass);
  sb.append(daeModelName(m));
  sb.append(sNl);

  for (let i: i32 = 0; i < m.varCount; i += 1) {
    let flags: i32 = 0;
    let vt: i32 = 0;
    let vb: i32 = 0;
    let cs: i32 = 0;
    let sh: i32 = 0;
    let sv: f64 = 0.0;
    let bind: i32 = -1;
    unsafe {
      flags = m.varFlags[i];
      vt = m.varType[i];
      vb = m.varVariability[i];
      cs = m.varCausality[i];
      sh = m.varShapeId[i];
      sv = m.varStart[i];
      bind = m.varBinding[i];
    }
    if ((flags & DAE_VFLAG_REMOVED) != 0) continue;
    sb.append(sIndent);
    if ((flags & DAE_VFLAG_FLOW) != 0) sb.append(sFlow);
    if ((flags & DAE_VFLAG_STREAM) != 0) sb.append(sStream);
    if (vb == DAE_VAR_PARAM) sb.append(sParam);
    else if (vb == DAE_VAR_CONST) sb.append(sConst);
    else if (vb == DAE_VAR_DISCRETE) sb.append(sDisc);
    if (cs == DAE_CAUS_INPUT) sb.append(sIn);
    else if (cs == DAE_CAUS_OUTPUT) sb.append(sOut);
    if (vt == DAE_TYPE_INT) sb.append(sInt);
    else if (vt == DAE_TYPE_BOOL) sb.append(sBool);
    else sb.append(sReal);
    sb.append(daeVarName(m, i));
    if (sh > 0) sb.append(daeShapeToString(m, sh));
    if (bind >= 0) {
      sb.append(sEq);
      daePrintExpr(m, bind, sb);
    } else if (sv != 0.0 || vb == DAE_VAR_PARAM || vb == DAE_VAR_CONST) {
      sb.append(sStart0);
      sb.appendF64(sv, 6);
      sb.append(sStart1);
    }
    sb.append(sSemi);
  }

  let hasInit: bool = false;
  for (let i: i32 = 0; i < m.eqCount; i += 1) {
    unsafe {
      if (m.eqKind[i] == DAE_EQ_INITIAL) hasInit = true;
    }
  }
  if (hasInit) {
    sb.append(sInitHdr);
    for (let i: i32 = 0; i < m.eqCount; i += 1) {
      let ek: i32 = 0;
      let l: i32 = -1;
      let r: i32 = -1;
      unsafe { ek = m.eqKind[i]; l = m.eqLhs[i]; r = m.eqRhs[i]; }
      if (ek != DAE_EQ_INITIAL) continue;
      sb.append(sIndent);
      daePrintExpr(m, l, sb);
      sb.append(sEq);
      daePrintExpr(m, r, sb);
      sb.append(sSemi);
    }
  }

  sb.append(sEqHdr);
  for (let i: i32 = 0; i < m.eqCount; i += 1) {
    let ek: i32 = 0;
    let l: i32 = -1;
    let r: i32 = -1;
    let c: i32 = -1;
    unsafe { ek = m.eqKind[i]; l = m.eqLhs[i]; r = m.eqRhs[i]; c = m.eqCond[i]; }
    if (ek == DAE_EQ_REMOVED || ek == DAE_EQ_INITIAL) continue;
    sb.append(sIndent);
    if (ek == DAE_EQ_WHEN) {
      sb.append(sWhen0);
      daePrintExpr(m, c, sb);
      sb.append(sWhen1);
      daePrintExpr(m, l, sb);
      sb.append(sEq);
      daePrintExpr(m, r, sb);
      sb.append(sWhen2);
    } else {
      daePrintExpr(m, l, sb);
      sb.append(sEq);
      daePrintExpr(m, r, sb);
      sb.append(sSemi);
    }
  }

  sb.append(sEnd);
  sb.append(daeModelName(m));
  sb.append(sSemi);
}

export function daeModelToString(m: DaeModel): String {
  let sb: StringBuffer = new StringBuffer(256);
  daePrintModel(m, sb);
  return sb.toString();
}
