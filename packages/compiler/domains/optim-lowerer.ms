// SPDX-License-Identifier: AGPL-3.0-or-later
// Declarative Optimization / LP / MILP / NLP Lowerer over Reified SymTables.
import { SymAnnEntry, SymBlockHeader, SymNode, symLitEq, symStrEq } from "../dsl/sym";
import {
  NK_BINARY,
  NK_BLOCK,
  NK_CALL,
  NK_EXPR_STMT,
  NK_FLOAT,
  NK_FOR_IN,
  NK_IDENT,
  NK_INT,
  NK_RANGE,
  NK_UNARY,
} from "../stage0/ast";
import { TK_EQEQ, TK_GTE, TK_LTE, TK_MINUS } from "../stage0/lexer";

@external("env", "opt_add_var")
declare function opt_add_var(namePtr: usize, nameLen: i32, initVal: f64, isInt: i32, lb: f64, ub: f64): i32;

@external("env", "opt_real")
declare function opt_real(val: f64): i32;

@external("env", "opt_var_expr")
declare function opt_var_expr(namePtr: usize, nameLen: i32): i32;

@external("env", "opt_neg")
declare function opt_neg(inner: i32): i32;

@external("env", "opt_bin")
declare function opt_bin(op: i32, left: i32, right: i32): i32;

@external("env", "opt_set_objective")
declare function opt_set_objective(isMax: i32, exprId: i32): void;

@external("env", "opt_add_constraint")
declare function opt_add_constraint(op: i32, lhs: i32, rhs: i32): void;

struct OptPropEntry {
  entPtr: usize;
  entLen: i32;
  propPtr: usize;
  propLen: i32;
  typePtr: usize;
  typeLen: i32;
  defaultVal: f64;
}

function eqStr2(p: usize, l: i32, c0: u8, c1: u8): bool {
  return l == 2 && load<u8>(p) == c0 && load<u8>(p + 1) == c1;
}
function eqStr3(p: usize, l: i32, c0: u8, c1: u8, c2: u8): bool {
  return l == 3 && load<u8>(p) == c0 && load<u8>(p + 1) == c1 && load<u8>(p + 2) == c2;
}
function eqStr6(p: usize, l: i32, c0: u8, c1: u8, c2: u8, c3: u8, c4: u8, c5: u8): bool {
  return l == 6 && load<u8>(p) == c0 && load<u8>(p + 1) == c1 && load<u8>(p + 2) == c2 &&
    load<u8>(p + 3) == c3 && load<u8>(p + 4) == c4 && load<u8>(p + 5) == c5;
}
function eqStr7(p: usize, l: i32, c0: u8, c1: u8, c2: u8, c3: u8, c4: u8, c5: u8, c6: u8): bool {
  return l == 7 && load<u8>(p) == c0 && load<u8>(p + 1) == c1 && load<u8>(p + 2) == c2 &&
    load<u8>(p + 3) == c3 && load<u8>(p + 4) == c4 && load<u8>(p + 5) == c5 && load<u8>(p + 6) == c6;
}
function eqStr8(p: usize, l: i32, c0: u8, c1: u8, c2: u8, c3: u8, c4: u8, c5: u8, c6: u8, c7: u8): bool {
  return l == 8 && load<u8>(p) == c0 && load<u8>(p + 1) == c1 && load<u8>(p + 2) == c2 &&
    load<u8>(p + 3) == c3 && load<u8>(p + 4) == c4 && load<u8>(p + 5) == c5 &&
    load<u8>(p + 6) == c6 && load<u8>(p + 7) == c7;
}
function eqStr10(p: usize, l: i32, c0: u8, c1: u8, c2: u8, c3: u8, c4: u8, c5: u8, c6: u8, c7: u8, c8: u8, c9: u8): bool {
  return l == 10 && load<u8>(p) == c0 && load<u8>(p + 1) == c1 && load<u8>(p + 2) == c2 &&
    load<u8>(p + 3) == c3 && load<u8>(p + 4) == c4 && load<u8>(p + 5) == c5 &&
    load<u8>(p + 6) == c6 && load<u8>(p + 7) == c7 && load<u8>(p + 8) == c8 && load<u8>(p + 9) == c9;
}

function hasPropAnnKind(
  annPtr: usize,
  annCount: i32,
  entPtr: usize,
  entLen: i32,
  propPtr: usize,
  propLen: i32,
  kind: i32 // 1 = binary, 2 = integer, 3 = nonneg
): bool {
  let k: i32 = 0;
  while (k < annCount) {
    let ae: SymAnnEntry = (annPtr + ((k * 48) as usize)) as SymAnnEntry;
    if (
      ae.targetKind == 2 &&
      symStrEq(ae.entPtr, ae.entLen, entPtr, entLen) &&
      symStrEq(ae.targetPtr, ae.targetLen, propPtr, propLen)
    ) {
      if (kind == 1 && eqStr6(ae.annPtr, ae.annLen, 98, 105, 110, 97, 114, 121)) return true; // binary
      if (kind == 2 && eqStr7(ae.annPtr, ae.annLen, 105, 110, 116, 101, 103, 101, 114)) return true; // integer
      if (kind == 3 && eqStr6(ae.annPtr, ae.annLen, 110, 111, 110, 110, 101, 103)) return true; // nonneg
    }
    k += 1;
  }
  return false;
}

function hasBlkAnnKind(annPtr: usize, annCount: i32, symIdx: i32, kind: i32): bool {
  // kind: 1 = minimize, 2 = maximize, 3 = subject_to
  let k: i32 = 0;
  while (k < annCount) {
    let ae: SymAnnEntry = (annPtr + ((k * 48) as usize)) as SymAnnEntry;
    if (ae.targetKind == 3 && ae.targetIdx == symIdx) {
      if (kind == 1 && eqStr8(ae.annPtr, ae.annLen, 109, 105, 110, 105, 109, 105, 122, 101)) return true; // minimize
      if (kind == 2 && eqStr8(ae.annPtr, ae.annLen, 109, 97, 120, 105, 109, 105, 122, 101)) return true; // maximize
      if (kind == 3 && eqStr10(ae.annPtr, ae.annLen, 115, 117, 98, 106, 101, 99, 116, 95, 116, 111)) return true; // subject_to
    }
    k += 1;
  }
  return false;
}

let optLoopPtr: usize = 0;
let optLoopLen: i32 = 0;
let optLoopVal: i32 = 0;
let optLoopAct: i32 = 0;

function isSumCall(p: usize, l: i32): bool {
  return l == 3 && load<u8>(p) == 115 && load<u8>(p + 1) == 117 && load<u8>(p + 2) == 109;
}
function isProdCall(p: usize, l: i32): bool {
  return l == 4 && load<u8>(p) == 112 && load<u8>(p + 1) == 114 && load<u8>(p + 2) == 111 && load<u8>(p + 3) == 100;
}

function lowerOptExpr(nodePtr: usize): i32 {
  if (nodePtr == 0) return -1;
  let n: SymNode = nodePtr as SymNode;
  if (n.kind == NK_INT) return opt_real(n.intVal as f64);
  if (n.kind == NK_FLOAT) return opt_real(n.floatVal);
  if (n.kind == NK_IDENT) {
    if (optLoopAct != 0 && symStrEq(n.namePtr, n.nameLen, optLoopPtr, optLoopLen)) {
      return opt_real(optLoopVal as f64);
    }
    return opt_var_expr(n.namePtr, n.nameLen);
  }
  if (n.kind == NK_UNARY && n.op == TK_MINUS) {
    return opt_neg(lowerOptExpr(n.leftPtr));
  }
  if (n.kind == NK_BINARY) {
    return opt_bin(n.op, lowerOptExpr(n.leftPtr), lowerOptExpr(n.rightPtr));
  }
  if (n.kind == NK_CALL) {
    let isSum: bool = isSumCall(n.namePtr, n.nameLen);
    let isProd: bool = isProdCall(n.namePtr, n.nameLen);
    if ((isSum || isProd) && n.leftPtr != 0) {
      let a0: SymNode = n.leftPtr as SymNode;
      let a1Ptr: usize = a0.nextPtr;
      let a2Ptr: usize = (a1Ptr as SymNode).nextPtr if a1Ptr != 0 else 0;
      let a3Ptr: usize = (a2Ptr as SymNode).nextPtr if a2Ptr != 0 else 0;
      if (a3Ptr != 0) {
        let loN: SymNode = a1Ptr as SymNode;
        let hiN: SymNode = a2Ptr as SymNode;
        let loV: i32 = loN.intVal if loN.kind == NK_INT else 0;
        let hiV: i32 = hiN.intVal if hiN.kind == NK_INT else 0;
        let prevPtr: usize = optLoopPtr;
        let prevLen: i32 = optLoopLen;
        let prevVal: i32 = optLoopVal;
        let prevAct: i32 = optLoopAct;
        optLoopPtr = a0.namePtr;
        optLoopLen = a0.nameLen;
        optLoopAct = 1;
        let acc: i32 = opt_real(1.0 if isProd else 0.0);
        let idx: i32 = loV;
        while (idx < hiV) {
          optLoopVal = idx;
          let term: i32 = lowerOptExpr(a3Ptr);
          acc = opt_bin(52 if isProd else 50, acc, term); // TK_STAR=52, TK_PLUS=50
          idx += 1;
        }
        optLoopPtr = prevPtr;
        optLoopLen = prevLen;
        optLoopVal = prevVal;
        optLoopAct = prevAct;
        return acc;
      }
    }
    return opt_var_expr(n.namePtr, n.nameLen);
  }
  return -1;
}

function lowerOptConList(firstPtr: usize): i32 {
  let cnt: i32 = 0;
  let cur: usize = firstPtr;
  while (cur != 0) {
    let node: SymNode = cur as SymNode;
    if (node.kind == NK_FOR_IN && node.leftPtr != 0 && node.rightPtr != 0) {
      let rng: SymNode = node.leftPtr as SymNode;
      if ((rng.kind == NK_RANGE || rng.kind == NK_BINARY) && rng.leftPtr != 0 && rng.rightPtr != 0) {
        let loN: SymNode = rng.leftPtr as SymNode;
        let hiN: SymNode = rng.rightPtr as SymNode;
        let loV: i32 = loN.intVal if loN.kind == NK_INT else 0;
        let hiV: i32 = hiN.intVal if hiN.kind == NK_INT else 0;
        let prevPtr: usize = optLoopPtr;
        let prevLen: i32 = optLoopLen;
        let prevVal: i32 = optLoopVal;
        let prevAct: i32 = optLoopAct;
        optLoopPtr = node.namePtr;
        optLoopLen = node.nameLen;
        optLoopAct = 1;
        let idx: i32 = loV;
        while (idx < hiV) {
          optLoopVal = idx;
          let bNode: SymNode = node.rightPtr as SymNode;
          let bPtr: usize = bNode.leftPtr if bNode.kind == NK_BLOCK else node.rightPtr;
          cnt += lowerOptConList(bPtr);
          idx += 1;
        }
        optLoopPtr = prevPtr;
        optLoopLen = prevLen;
        optLoopVal = prevVal;
        optLoopAct = prevAct;
      }
    } else {
      let exprPtr: usize = node.leftPtr if (node.kind == NK_EXPR_STMT && node.leftPtr != 0) else cur;
      let en: SymNode = exprPtr as SymNode;
      if (en.kind == NK_BINARY && (en.op == TK_LTE || en.op == TK_GTE || en.op == TK_EQEQ)) {
        let lhs: i32 = lowerOptExpr(en.leftPtr);
        let rhs: i32 = lowerOptExpr(en.rightPtr);
        opt_add_constraint(en.op, lhs, rhs);
        cnt += 1;
      }
    }
    cur = node.nextPtr;
  }
  return cnt;
}

export function lowerToOptim(
  propPtr: usize,
  propCount: i32,
  symPtr: usize,
  symCount: i32,
  annPtr: usize,
  annCount: i32,
  targetPtr: usize,
  targetLen: i32
): i32 {
  let count: i32 = 0;

  let j: i32 = 0;
  while (j < propCount) {
    let pr: OptPropEntry = (propPtr + ((j * 32) as usize)) as OptPropEntry;
    if (symStrEq(pr.entPtr, pr.entLen, targetPtr, targetLen)) {
      let isBin: bool = hasPropAnnKind(annPtr, annCount, targetPtr, targetLen, pr.propPtr, pr.propLen, 1);
      let isInt: bool = isBin || hasPropAnnKind(annPtr, annCount, targetPtr, targetLen, pr.propPtr, pr.propLen, 2);
      let lb: f64 = 0.0 if isBin else -1.0e18;
      let ub: f64 = 1.0 if isBin else 1.0e18;
      if (hasPropAnnKind(annPtr, annCount, targetPtr, targetLen, pr.propPtr, pr.propLen, 3)) {
        lb = 0.0;
      }
      opt_add_var(pr.propPtr, pr.propLen, pr.defaultVal, 1 if isInt else 0, lb, ub);
    }
    j += 1;
  }

  let i: i32 = 0;
  while (i < symCount) {
    let hdr: SymBlockHeader = (symPtr + ((i * 24) as usize)) as SymBlockHeader;
    if (symStrEq(hdr.entPtr, hdr.entLen, targetPtr, targetLen)) {
      let isMin: bool = hasBlkAnnKind(annPtr, annCount, i, 1) || eqStr8(hdr.blkPtr, hdr.blkLen, 109, 105, 110, 105, 109, 105, 122, 101);
      let isMax: bool = hasBlkAnnKind(annPtr, annCount, i, 2) || eqStr8(hdr.blkPtr, hdr.blkLen, 109, 97, 120, 105, 109, 105, 122, 101);
      let isCon: bool =
        hasBlkAnnKind(annPtr, annCount, i, 3) ||
        eqStr7(hdr.blkPtr, hdr.blkLen, 114, 101, 113, 117, 105, 114, 101) || // require
        eqStr10(hdr.blkPtr, hdr.blkLen, 99, 111, 110, 115, 116, 114, 97, 105, 110, 116); // constraint

      if (isMin || isMax) {
        let cur: usize = hdr.firstExpr;
        while (cur != 0) {
          let node: SymNode = cur as SymNode;
          let exprPtr: usize = node.leftPtr if (node.kind == NK_EXPR_STMT && node.leftPtr != 0) else cur;
          let eid: i32 = lowerOptExpr(exprPtr);
          if (eid >= 0) {
            opt_set_objective(1 if isMax else 0, eid);
            count += 1;
          }
          cur = node.nextPtr;
        }
      } else if (isCon) {
        count += lowerOptConList(hdr.firstExpr);
      }
    }
    i += 1;
  }
  return count;
}
