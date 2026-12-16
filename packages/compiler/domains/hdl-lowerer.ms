// SPDX-License-Identifier: AGPL-3.0-or-later
// Synchronous Reactive / HDL Lowerer over Reified SymTables (.rodata-free).
import { SymAnnEntry, SymBlockHeader, SymNode, symStrEq } from "../dsl/sym";
import { NK_ASSIGN, NK_BINARY, NK_CALL, NK_EXPR_STMT, NK_FLOAT, NK_IDENT, NK_INT, NK_UNARY } from "../stage0/ast";
import { TK_EQ } from "../stage0/lexer";

@external("env", "hdl_add_signal")
declare function hdl_add_signal(namePtr: usize, nameLen: i32, initVal: f64, isReg: i32): i32;

@external("env", "hdl_begin_block")
declare function hdl_begin_block(isComb: i32): void;

@external("env", "hdl_const")
declare function hdl_const(val: f64): i32;

@external("env", "hdl_var")
declare function hdl_var(namePtr: usize, nameLen: i32): i32;

@external("env", "hdl_pre")
declare function hdl_pre(inner: i32): i32;

@external("env", "hdl_unary")
declare function hdl_unary(op: i32, inner: i32): i32;

@external("env", "hdl_bin")
declare function hdl_bin(op: i32, left: i32, right: i32): i32;

@external("env", "hdl_emit_assign")
declare function hdl_emit_assign(lhsPtr: usize, lhsLen: i32, exprId: i32): void;

@external("env", "hdl_end_block")
declare function hdl_end_block(): void;

struct HdlPropEntry {
  entPtr: usize;
  entLen: i32;
  propPtr: usize;
  propLen: i32;
  typePtr: usize;
  typeLen: i32;
  defaultVal: f64;
}

fn isProcessBlk(p: usize, l: i32): bool {
  if (l == 7) {
    return load<u8>(p) == 112 && load<u8>(p + 1) == 114 && load<u8>(p + 2) == 111 &&
      load<u8>(p + 3) == 99 && load<u8>(p + 4) == 101 && load<u8>(p + 5) == 115 && load<u8>(p + 6) == 115;
  }
  if (l == 6) {
    return load<u8>(p) == 97 && load<u8>(p + 1) == 108 && load<u8>(p + 2) == 119 &&
      load<u8>(p + 3) == 97 && load<u8>(p + 4) == 121 && load<u8>(p + 5) == 115;
  }
  return false;
}

fn isPreCall(p: usize, l: i32): bool {
  return l == 3 && load<u8>(p) == 112 && load<u8>(p + 1) == 114 && load<u8>(p + 2) == 101;
}

fn isCombAnn(p: usize, l: i32): bool {
  return l == 4 && load<u8>(p) == 99 && load<u8>(p + 1) == 111 && load<u8>(p + 2) == 109 && load<u8>(p + 3) == 98;
}

fn isRegAnn(p: usize, l: i32): bool {
  if (l == 3) return load<u8>(p) == 114 && load<u8>(p + 1) == 101 && load<u8>(p + 2) == 103;
  if (l == 5) {
    return load<u8>(p) == 99 && load<u8>(p + 1) == 108 && load<u8>(p + 2) == 111 &&
      load<u8>(p + 3) == 99 && load<u8>(p + 4) == 107;
  }
  return false;
}

fn hasPropRegAnn(annPtr: usize, annCount: i32, entPtr: usize, entLen: i32, propPtr: usize, propLen: i32): bool {
  let k: i32 = 0;
  while (k < annCount) {
    let ae: SymAnnEntry = changetype<SymAnnEntry>(annPtr + ((k * 48) as usize));
    if (
      ae.targetKind == 2 &&
      symStrEq(ae.entPtr, ae.entLen, entPtr, entLen) &&
      symStrEq(ae.targetPtr, ae.targetLen, propPtr, propLen) &&
      isRegAnn(ae.annPtr, ae.annLen)
    ) {
      return true;
    }
    k += 1;
  }
  return false;
}

fn isBlkComb(annPtr: usize, annCount: i32, symIdx: i32): bool {
  let k: i32 = 0;
  while (k < annCount) {
    let ae: SymAnnEntry = changetype<SymAnnEntry>(annPtr + ((k * 48) as usize));
    if (ae.targetKind == 3 && ae.targetIdx == symIdx && isCombAnn(ae.annPtr, ae.annLen)) return true;
    k += 1;
  }
  return false;
}

fn lowerHdlExpr(nodePtr: usize): i32 {
  if (nodePtr == 0) return -1;
  let n: SymNode = changetype<SymNode>(nodePtr);
  if (n.kind == NK_INT) return hdl_const(n.intVal as f64);
  if (n.kind == NK_FLOAT) return hdl_const(n.floatVal);
  if (n.kind == NK_IDENT) return hdl_var(n.namePtr, n.nameLen);
  if (n.kind == NK_UNARY) return hdl_unary(n.op, lowerHdlExpr(n.leftPtr));
  if (n.kind == NK_BINARY) return hdl_bin(n.op, lowerHdlExpr(n.leftPtr), lowerHdlExpr(n.rightPtr));
  if (n.kind == NK_CALL && isPreCall(n.namePtr, n.nameLen)) {
    return hdl_pre(lowerHdlExpr(n.leftPtr));
  }
  return -1;
}

export fn lowerToHdl(
  propPtr: usize,
  propCount: i32,
  symPtr: usize,
  symCount: i32,
  annPtr: usize,
  annCount: i32,
  targetPtr: usize,
  targetLen: i32
): i32 {
  let assignCount: i32 = 0;
  let j: i32 = 0;
  while (j < propCount) {
    let pr: HdlPropEntry = changetype<HdlPropEntry>(propPtr + ((j * 32) as usize));
    if (symStrEq(pr.entPtr, pr.entLen, targetPtr, targetLen)) {
      let isReg: i32 = hasPropRegAnn(annPtr, annCount, targetPtr, targetLen, pr.propPtr, pr.propLen) ? 1 : 0;
      hdl_add_signal(pr.propPtr, pr.propLen, pr.defaultVal, isReg);
    }
    j += 1;
  }

  let i: i32 = 0;
  while (i < symCount) {
    let hdr: SymBlockHeader = changetype<SymBlockHeader>(symPtr + ((i * 24) as usize));
    if (symStrEq(hdr.entPtr, hdr.entLen, targetPtr, targetLen) && isProcessBlk(hdr.blkPtr, hdr.blkLen)) {
      let isComb: i32 = isBlkComb(annPtr, annCount, i) ? 1 : 0;
      hdl_begin_block(isComb);
      let cur: usize = hdr.firstExpr;
      while (cur != 0) {
        let node: SymNode = changetype<SymNode>(cur);
        let exprPtr: usize = (node.kind == NK_EXPR_STMT && node.leftPtr != 0) ? node.leftPtr : cur;
        let en: SymNode = changetype<SymNode>(exprPtr);
        if (en.kind == NK_ASSIGN && en.op == TK_EQ && en.leftPtr != 0) {
          let lhs: SymNode = changetype<SymNode>(en.leftPtr);
          if (lhs.kind == NK_IDENT) {
            let rhsId: i32 = lowerHdlExpr(en.rightPtr);
            hdl_emit_assign(lhs.namePtr, lhs.nameLen, rhsId);
            assignCount += 1;
          }
        }
        cur = node.nextPtr;
      }
      hdl_end_block();
    }
    i += 1;
  }
  return assignCount;
}
