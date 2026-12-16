// SPDX-License-Identifier: AGPL-3.0-or-later
// Stochastic SSA / Reaction-Network / Graph-Rule Lowerer over Reified SymTables.
import { SymAnnEntry, SymBlockHeader, SymNode, symLitEq, symStrEq } from "../dsl/sym";
import { NK_ASSIGN, NK_BINARY, NK_EXPR_STMT, NK_IDENT } from "../stage0/ast";
import { TK_EQ, TK_PLUS } from "../stage0/lexer";

@external("env", "rule_add_species")
declare function rule_add_species(namePtr: usize, nameLen: i32, initPop: f64): i32;

@external("env", "rule_begin")
declare function rule_begin(namePtr: usize, nameLen: i32, rate: f64): void;

@external("env", "rule_add_reactant")
declare function rule_add_reactant(namePtr: usize, nameLen: i32, stoich: i32): void;

@external("env", "rule_add_product")
declare function rule_add_product(namePtr: usize, nameLen: i32, stoich: i32): void;

@external("env", "rule_end")
declare function rule_end(): void;

struct RulePropEntry {
  entPtr: usize;
  entLen: i32;
  propPtr: usize;
  propLen: i32;
  typePtr: usize;
  typeLen: i32;
  defaultVal: f64;
}

fn emitSpeciesTerm(nodePtr: usize, isProduct: i32): void {
  if (nodePtr == 0) return;
  let n: SymNode = changetype<SymNode>(nodePtr);
  if (n.kind == NK_BINARY && n.op == TK_PLUS) {
    emitSpeciesTerm(n.leftPtr, isProduct);
    emitSpeciesTerm(n.rightPtr, isProduct);
    return;
  }
  if (n.kind == NK_IDENT) {
    if (isProduct != 0) rule_add_product(n.namePtr, n.nameLen, 1);
    else rule_add_reactant(n.namePtr, n.nameLen, 1);
  }
}

fn isRuleBlk(p: usize, l: i32): bool {
  if (l == 4) return load<u8>(p) == 114 && load<u8>(p + 1) == 117 && load<u8>(p + 2) == 108 && load<u8>(p + 3) == 101;
  if (l == 5) return load<u8>(p) == 114 && load<u8>(p + 1) == 117 && load<u8>(p + 2) == 108 && load<u8>(p + 3) == 101 && load<u8>(p + 4) == 115;
  return false;
}

fn isRateAnn(p: usize, l: i32): bool {
  if (l == 4) return load<u8>(p) == 114 && load<u8>(p + 1) == 97 && load<u8>(p + 2) == 116 && load<u8>(p + 3) == 101;
  if (l == 8) {
    return load<u8>(p) == 114 && load<u8>(p + 1) == 101 && load<u8>(p + 2) == 97 && load<u8>(p + 3) == 99 &&
      load<u8>(p + 4) == 116 && load<u8>(p + 5) == 105 && load<u8>(p + 6) == 111 && load<u8>(p + 7) == 110;
  }
  return false;
}

fn getBlkRate(annPtr: usize, annCount: i32, symIdx: i32): f64 {
  let k: i32 = 0;
  while (k < annCount) {
    let ae: SymAnnEntry = changetype<SymAnnEntry>(annPtr + ((k * 48) as usize));
    if (ae.targetKind == 3 && ae.targetIdx == symIdx && isRateAnn(ae.annPtr, ae.annLen)) {
      if (ae.hasInt != 0) return ae.intVal as f64;
    }
    k += 1;
  }
  return 1.0;
}

export fn lowerToRules(
  propPtr: usize,
  propCount: i32,
  symPtr: usize,
  symCount: i32,
  annPtr: usize,
  annCount: i32,
  targetPtr: usize,
  targetLen: i32
): i32 {
  let ruleCount: i32 = 0;

  let j: i32 = 0;
  while (j < propCount) {
    let pr: RulePropEntry = changetype<RulePropEntry>(propPtr + ((j * 32) as usize));
    if (symStrEq(pr.entPtr, pr.entLen, targetPtr, targetLen)) {
      rule_add_species(pr.propPtr, pr.propLen, pr.defaultVal);
    }
    j += 1;
  }

  let i: i32 = 0;
  while (i < symCount) {
    let hdr: SymBlockHeader = changetype<SymBlockHeader>(symPtr + ((i * 24) as usize));
    if (symStrEq(hdr.entPtr, hdr.entLen, targetPtr, targetLen) && isRuleBlk(hdr.blkPtr, hdr.blkLen)) {
      let rate: f64 = getBlkRate(annPtr, annCount, i);
      let cur: usize = hdr.firstExpr;
      while (cur != 0) {
        let node: SymNode = changetype<SymNode>(cur);
        let exprPtr: usize = (node.kind == NK_EXPR_STMT && node.leftPtr != 0) ? node.leftPtr : cur;
        let en: SymNode = changetype<SymNode>(exprPtr);
        if (en.kind == NK_ASSIGN && en.op == TK_EQ) {
          rule_begin(hdr.blkPtr, hdr.blkLen, rate);
          emitSpeciesTerm(en.leftPtr, 0);
          emitSpeciesTerm(en.rightPtr, 1);
          rule_end();
          ruleCount += 1;
        }
        cur = node.nextPtr;
      }
    }
    i += 1;
  }
  return ruleCount;
}
