// SPDX-License-Identifier: AGPL-3.0-or-later
// Flat ModelScript Residual Code Emitter (`daeEmitFlatResidualMs`, re-exported by std/dae/dae-model.ms).

import {
  ALIAS_CONST,
  CUSTOM_OP_AFFINE,
  CUSTOM_OP_LINEAR_HOOK,
  CUSTOM_OP_SQUARE,
  DaeCustomOp,
  DaeEq,
  DaeExpr,
  DaeModel,
  DaeVar,
  EXPR_ADD,
  EXPR_CONST,
  EXPR_CUSTOM,
  EXPR_DER,
  EXPR_DIV,
  EXPR_MUL,
  EXPR_NEG,
  EXPR_POW,
  EXPR_SUB,
  EXPR_VAR,
  getCustomOp,
  getEq,
  getExpr,
  getVar,
  resolveEvalEqId,
  resolveRootVar,
} from "./dae-model-core";
import {
  NK_ASSIGN,
  NK_BINARY,
  NK_CALL,
  NK_FLOAT,
  NK_IDENT,
  NK_INT,
  NK_MEMBER,
  NK_UNARY,
} from "../../stage0/ast";
import {
  TK_CARET,
  TK_EQ,
  TK_EQEQ,
  TK_MINUS,
  TK_PLUS,
  TK_SLASH,
  TK_STAR,
} from "../../stage0/lexer";

// ============================================================================

struct FlatEmitBuf {
  buf: usize;
  cap: i32;
  pos: i32;
}

function feByte(eb: FlatEmitBuf, ch: i32): void {
  if (eb.pos < eb.cap) {
    store<u8>(eb.buf + (eb.pos as usize), (ch & 255) as u8);
    eb.pos += 1;
  }
}

function feBytes(eb: FlatEmitBuf, p: usize, len: i32): void {
  if (p == 0 || len <= 0) return;
  for (let i: i32 = 0; i < len; i++) {
    if (eb.pos >= eb.cap) break;
    store<u8>(eb.buf + (eb.pos as usize), load<u8>(p + (i as usize)));
    eb.pos += 1;
  }
}

function feStr(eb: FlatEmitBuf, s: usize): void {
  if (s == 0) return;
  let i: i32 = 0;
  while (load<u8>(s + (i as usize)) != 0) {
    feByte(eb, load<u8>(s + (i as usize)) as i32);
    i += 1;
  }
}

function feI32(eb: FlatEmitBuf, val: i32): void {
  if (val == 0) {
    feByte(eb, 48);
    return;
  }
  let n: i32 = val;
  if (n < 0) {
    feByte(eb, 45);
    if (n == -2147483648) {
      feStr(eb, "2147483648" as usize);
      return;
    }
    n = -n;
  }
  let div: i32 = 1;
  while (n / div >= 10) div = div * 10;
  while (div > 0) {
    let d: i32 = n / div;
    feByte(eb, 48 + d);
    n = n - d * div;
    div = div / 10;
  }
}

function feF64PosMantissa(eb: FlatEmitBuf, val: f64): void {
  let v: f64 = val + 0.5e-10;
  let ip: i32 = floorF64(v) as i32;
  let frac: f64 = v - (ip as f64);
  if (frac < 0.0) frac = 0.0;
  feI32(eb, ip);
  feByte(eb, 46); // '.'
  let mark: usize = stdArenaMark();
  let digs: ptr<u8> = stdAlloc(10) as ptr<u8>;
  for (let i: i32 = 0; i < 10; i++) {
    frac = frac * 10.0;
    let d: i32 = floorF64(frac) as i32;
    if (d < 0) d = 0;
    if (d > 9) d = 9;
    digs[i] = (48 + d) as u8;
    frac = frac - (d as f64);
  }
  let lastNonZero: i32 = 0;
  for (let i: i32 = 9; i >= 1; i--) {
    if (digs[i] != 48) {
      lastNonZero = i;
      break;
    }
  }
  for (let i: i32 = 0; i <= lastNonZero; i++) {
    feByte(eb, digs[i] as i32);
  }
  stdArenaReset(mark);
}

function feF64(eb: FlatEmitBuf, val: f64): void {
  if (val != val) {
    feStr(eb, "0.0" as usize);
    return;
  }
  if (val == 0.0) {
    feStr(eb, "0.0" as usize);
    return;
  }
  let neg: bool = val < 0.0;
  let av: f64 = -val if neg else val;
  if (neg) feByte(eb, 45);
  if (av > 1.0e308) {
    feStr(eb, "1.0e308" as usize);
    return;
  }
  if (av >= 1.0e-4 && av < 1.0e9) {
    feF64PosMantissa(eb, av);
    return;
  }
  let exp10: i32 = 0;
  while (av >= 10.0 && exp10 < 308) {
    av = av * 0.1;
    exp10 += 1;
  }
  while (av < 1.0 && exp10 > -308) {
    av = av * 10.0;
    exp10 -= 1;
  }
  feF64PosMantissa(eb, av);
  feByte(eb, 101); // 'e'
  if (exp10 >= 0) feByte(eb, 43); // '+'
  feI32(eb, exp10);
}

function emitFlatVarRef(
  eb: FlatEmitBuf,
  m: DaeModel,
  varId: i32,
  isDer: bool,
  varKind: ptr<i32>,
  varSlot: ptr<i32>
): void {
  let rv: i32 = resolveRootVar(m, varId);
  if (rv < 0 || rv >= m.varCount) {
    feStr(eb, "0.0" as usize);
    return;
  }
  let vk: i32 = varKind[rv];
  if (vk == 2) {
    if (isDer) {
      feStr(eb, "0.0" as usize);
    } else {
      let cVal: f64 = getVar(m, rv).aliasConst;
      if (cVal < 0.0) {
        feByte(eb, 40);
        feF64(eb, cVal);
        feByte(eb, 41);
      } else {
        feF64(eb, cVal);
      }
    }
    return;
  }
  if (vk == 1) {
    if (isDer) {
      feStr(eb, "0.0" as usize);
    } else {
      feStr(eb, "p[" as usize);
      feI32(eb, varSlot[rv]);
      feByte(eb, 93);
    }
    return;
  }
  feStr(eb, ("dx[" if isDer else "x[") as usize);
  feI32(eb, varSlot[rv]);
  feByte(eb, 93);
}

function emitFlatCustomOpExpr(
  eb: FlatEmitBuf,
  m: DaeModel,
  opId: i32,
  argIds: ptr<i32>,
  argOffset: i32,
  nArgs: i32,
  varKind: ptr<i32>,
  varSlot: ptr<i32>
): void {
  if (gCustomOpsPtr != 0 && opId >= 0 && opId < gCustomOpCount) {
    let op: DaeCustomOp = getCustomOp(opId);
    if (op.evalCallbackId == CUSTOM_OP_SQUARE && nArgs >= 1) {
      feByte(eb, 40);
      emitFlatDynExpr(eb, m, argIds[argOffset], varKind, varSlot);
      feStr(eb, " * " as usize);
      emitFlatDynExpr(eb, m, argIds[argOffset], varKind, varSlot);
      feByte(eb, 41);
      return;
    }
    if ((op.evalCallbackId == CUSTOM_OP_AFFINE || op.evalCallbackId == CUSTOM_OP_LINEAR_HOOK) && op.paramPtr != 0 && op.paramCount >= nArgs + 1) {
      let cp: ptr<f64> = op.paramPtr as ptr<f64>;
      feByte(eb, 40);
      feF64(eb, cp[0]);
      for (let i: i32 = 0; i < nArgs; i++) {
        feStr(eb, " + " as usize);
        feF64(eb, cp[i + 1]);
        feStr(eb, " * " as usize);
        emitFlatDynExpr(eb, m, argIds[argOffset + i], varKind, varSlot);
      }
      feByte(eb, 41);
      return;
    }
    if (op.namePtr != 0 && op.nameLen > 0) {
      feBytes(eb, op.namePtr, op.nameLen);
    } else {
      feStr(eb, "custom_op_" as usize);
      feI32(eb, opId);
    }
  } else {
    feStr(eb, "custom_op_" as usize);
    feI32(eb, opId);
  }
  feByte(eb, 40);
  for (let i: i32 = 0; i < nArgs; i++) {
    if (i > 0) feStr(eb, ", " as usize);
    emitFlatDynExpr(eb, m, argIds[argOffset + i], varKind, varSlot);
  }
  feByte(eb, 41);
}

function emitFlatDynExpr(
  eb: FlatEmitBuf,
  m: DaeModel,
  exprId: i32,
  varKind: ptr<i32>,
  varSlot: ptr<i32>
): void {
  if (exprId < 0 || exprId >= m.exprCount) {
    feStr(eb, "0.0" as usize);
    return;
  }
  let e: DaeExpr = getExpr(m, exprId);
  if (e.kind == EXPR_CONST) {
    if (e.val < 0.0) {
      feByte(eb, 40);
      feF64(eb, e.val);
      feByte(eb, 41);
    } else {
      feF64(eb, e.val);
    }
    return;
  }
  if (e.kind == EXPR_VAR) {
    emitFlatVarRef(eb, m, e.varId, false, varKind, varSlot);
    return;
  }
  if (e.kind == EXPR_DER) {
    emitFlatVarRef(eb, m, e.varId, true, varKind, varSlot);
    return;
  }
  if (e.kind == EXPR_NEG) {
    feStr(eb, "(-" as usize);
    emitFlatDynExpr(eb, m, e.left, varKind, varSlot);
    feByte(eb, 41);
    return;
  }
  if (e.kind == EXPR_CUSTOM) {
    let nArgs: i32 = e.right;
    if (nArgs > 0 && m.customArgsPtr != 0) {
      emitFlatCustomOpExpr(eb, m, e.varId, m.customArgsPtr as ptr<i32>, e.left, nArgs, varKind, varSlot);
    } else {
      feStr(eb, "0.0" as usize);
    }
    return;
  }
  if (e.kind == EXPR_POW) {
    let re: DaeExpr = getExpr(m, e.right) if e.right >= 0 else getExpr(m, 0);
    if (e.right >= 0 && re.kind == EXPR_CONST) {
      let ei: i32 = re.val as i32;
      if ((ei as f64) == re.val && ei >= 1 && ei <= 4) {
        feByte(eb, 40);
        for (let k: i32 = 0; k < ei; k++) {
          if (k > 0) feStr(eb, " * " as usize);
          emitFlatDynExpr(eb, m, e.left, varKind, varSlot);
        }
        feByte(eb, 41);
        return;
      }
    }
    feStr(eb, "pow(" as usize);
    emitFlatDynExpr(eb, m, e.left, varKind, varSlot);
    feStr(eb, ", " as usize);
    emitFlatDynExpr(eb, m, e.right, varKind, varSlot);
    feByte(eb, 41);
    return;
  }
  feByte(eb, 40);
  emitFlatDynExpr(eb, m, e.left, varKind, varSlot);
  if (e.kind == EXPR_ADD) feStr(eb, " + " as usize);
  else if (e.kind == EXPR_SUB) feStr(eb, " - " as usize);
  else if (e.kind == EXPR_MUL) feStr(eb, " * " as usize);
  else if (e.kind == EXPR_DIV) feStr(eb, " / " as usize);
  else feStr(eb, " + " as usize);
  emitFlatDynExpr(eb, m, e.right, varKind, varSlot);
  feByte(eb, 41);
}

function emitFlatSymNode(
  eb: FlatEmitBuf,
  m: DaeModel,
  eq: DaeEq,
  nodePtr: usize,
  varKind: ptr<i32>,
  varSlot: ptr<i32>
): void {
  if (nodePtr == 0) {
    feStr(eb, "0.0" as usize);
    return;
  }
  let relAddr: usize = reloc(nodePtr, eq.symDelta);
  let n: SymNode = relAddr as SymNode;
  if (n.kind == NK_FLOAT) {
    if (n.floatVal < 0.0) {
      feByte(eb, 40);
      feF64(eb, n.floatVal);
      feByte(eb, 41);
    } else {
      feF64(eb, n.floatVal);
    }
    return;
  }
  if (n.kind == NK_INT) {
    let fv: f64 = n.intVal as f64;
    if (fv < 0.0) {
      feByte(eb, 40);
      feF64(eb, fv);
      feByte(eb, 41);
    } else {
      feF64(eb, fv);
    }
    return;
  }
  if (n.kind == NK_IDENT || n.kind == NK_MEMBER) {
    let vid: i32 = resolveSymNodeVar(m, eq, relAddr);
    emitFlatVarRef(eb, m, vid, false, varKind, varSlot);
    return;
  }
  if (n.kind == NK_CALL) {
    let cname: usize = reloc(n.namePtr, eq.symDelta);
    if (symLitEq(cname, n.nameLen, "der" as usize)) {
      if (n.leftPtr != 0) {
        let argAddr: usize = reloc(n.leftPtr, eq.symDelta);
        let argN: SymNode = argAddr as SymNode;
        if (argN.kind == NK_IDENT || argN.kind == NK_MEMBER) {
          let vid: i32 = resolveSymNodeVar(m, eq, argAddr);
          emitFlatVarRef(eb, m, vid, true, varKind, varSlot);
          return;
        }
      }
      feStr(eb, "0.0" as usize);
      return;
    }
    feBytes(eb, cname, n.nameLen);
    feByte(eb, 40);
    let curA: usize = n.leftPtr;
    let first: bool = true;
    while (curA != 0) {
      if (!first) feStr(eb, ", " as usize);
      first = false;
      emitFlatSymNode(eb, m, eq, curA, varKind, varSlot);
      curA = (reloc(curA, eq.symDelta) as SymNode).nextPtr;
    }
    feByte(eb, 41);
    return;
  }
  if (n.kind == NK_UNARY) {
    if (n.op == TK_MINUS) {
      feStr(eb, "(-" as usize);
      emitFlatSymNode(eb, m, eq, n.leftPtr, varKind, varSlot);
      feByte(eb, 41);
    } else {
      emitFlatSymNode(eb, m, eq, n.leftPtr, varKind, varSlot);
    }
    return;
  }
  if (n.kind == NK_BINARY || (n.kind == NK_ASSIGN && n.op == TK_EQ)) {
    if (n.op == TK_CARET) {
      feStr(eb, "pow(" as usize);
      emitFlatSymNode(eb, m, eq, n.leftPtr, varKind, varSlot);
      feStr(eb, ", " as usize);
      emitFlatSymNode(eb, m, eq, n.rightPtr, varKind, varSlot);
      feByte(eb, 41);
      return;
    }
    feByte(eb, 40);
    emitFlatSymNode(eb, m, eq, n.leftPtr, varKind, varSlot);
    if (n.op == TK_PLUS) feStr(eb, " + " as usize);
    else if (n.op == TK_STAR) feStr(eb, " * " as usize);
    else if (n.op == TK_SLASH) feStr(eb, " / " as usize);
    else feStr(eb, " - " as usize);
    emitFlatSymNode(eb, m, eq, n.rightPtr, varKind, varSlot);
    feByte(eb, 41);
    return;
  }
  feStr(eb, "0.0" as usize);
}

export function daeEmitFlatResidualMs(mPtr: usize, outBuf: usize, outCap: i32): i32 {
  if (mPtr == 0 || outBuf == 0 || outCap <= 0) return 0;
  let m: DaeModel = mPtr as DaeModel;
  let mark: usize = stdArenaMark();
  let ebPtr: usize = stdAlloc(sizeof(FlatEmitBuf));
  let eb: FlatEmitBuf = ebPtr as FlatEmitBuf;
  eb.buf = outBuf;
  eb.cap = outCap;
  eb.pos = 0;

  let varCount: i32 = m.varCount;
  let varKind: ptr<i32> = stdAlloc((varCount if varCount > 0 else 1) * 4) as ptr<i32>;
  let varSlot: ptr<i32> = stdAlloc((varCount if varCount > 0 else 1) * 4) as ptr<i32>;

  let xCount: i32 = 0;
  let pCount: i32 = 0;
  for (let i: i32 = 0; i < varCount; i++) {
    let v: DaeVar = getVar(m, i);
    if (v.isParam != 0) {
      varKind[i] = 1;
      varSlot[i] = pCount;
      pCount += 1;
    } else if (m.simplified != 0 && v.aliasTo == ALIAS_CONST) {
      varKind[i] = 2;
      varSlot[i] = -1;
    } else if (m.simplified != 0 && v.aliasTo >= 0) {
      varKind[i] = 0;
      varSlot[i] = -1;
    } else if (m.simplified != 0) {
      varKind[i] = 0;
      varSlot[i] = v.activeIdx if v.activeIdx >= 0 else xCount;
      if (v.activeIdx < 0) xCount += 1;
    } else {
      varKind[i] = 0;
      varSlot[i] = xCount;
      xCount += 1;
    }
  }

  feStr(eb, "export fn residual(x: ptr<f64>, dx: ptr<f64>, res: ptr<f64>, p: ptr<f64>, t: f64): void {" as usize);
  feByte(eb, 10);

  for (let i: i32 = 0; i < varCount; i++) {
    let v: DaeVar = getVar(m, i);
    if (varKind[i] == 0 && varSlot[i] >= 0) {
      feStr(eb, "  // x[" as usize);
      feI32(eb, varSlot[i]);
      feStr(eb, "]: " as usize);
      if (v.namePtr != 0 && v.nameLen > 0) feBytes(eb, v.namePtr, v.nameLen);
      else { feStr(eb, "v" as usize); feI32(eb, i); }
      if (v.isState != 0) feStr(eb, " (state)" as usize);
      feByte(eb, 10);
    } else if (varKind[i] == 1) {
      feStr(eb, "  // p[" as usize);
      feI32(eb, varSlot[i]);
      feStr(eb, "]: " as usize);
      if (v.namePtr != 0 && v.nameLen > 0) feBytes(eb, v.namePtr, v.nameLen);
      else { feStr(eb, "p" as usize); feI32(eb, i); }
      feStr(eb, " = " as usize);
      feF64(eb, v.startVal);
      feByte(eb, 10);
    }
  }

  let nEqs: i32 = m.activeEqCount if m.simplified != 0 else m.eqCount;
  for (let r: i32 = 0; r < nEqs; r++) {
    let eqId: i32 = resolveEvalEqId(m, r);
    if (eqId < 0) continue;
    let eq: DaeEq = getEq(m, eqId);
    feStr(eb, "  res[" as usize);
    feI32(eb, r);
    feStr(eb, "] = " as usize);
    if (eq.isSym != 0) {
      let sn: SymNode = eq.symNodePtr as SymNode;
      if ((sn.kind == NK_ASSIGN && sn.op == TK_EQ) || (sn.kind == NK_BINARY && sn.op == TK_EQEQ)) {
        emitFlatSymNode(eb, m, eq, sn.leftPtr, varKind, varSlot);
        feStr(eb, " - " as usize);
        emitFlatSymNode(eb, m, eq, sn.rightPtr, varKind, varSlot);
      } else {
        let unrel: usize = eq.symNodePtr - eq.symDelta;
        emitFlatSymNode(eb, m, eq, unrel, varKind, varSlot);
      }
    } else if (eq.lhsId >= 0 && eq.rhsId >= 0) {
      emitFlatDynExpr(eb, m, eq.lhsId, varKind, varSlot);
      feStr(eb, " - " as usize);
      emitFlatDynExpr(eb, m, eq.rhsId, varKind, varSlot);
    } else {
      emitFlatDynExpr(eb, m, eq.exprId, varKind, varSlot);
    }
    feByte(eb, 59); // ';'
    feByte(eb, 10);
  }

  feByte(eb, 125); // '}'
  feByte(eb, 10);
  let written: i32 = eb.pos;
  if (eb.pos < eb.cap) {
    store<u8>(eb.buf + (eb.pos as usize), 0);
  }
  stdArenaReset(mark);
  return written;
}
