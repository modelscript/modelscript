// SPDX-License-Identifier: AGPL-3.0-or-later
// LALR(1)/GLR parse-table builder from reified `meta language` grammar rules.
import { alloc } from "@modelscript/std/mem/arena";
import { printError } from "@modelscript/std/sys/bootstrap/io";
import { exit } from "@modelscript/std/sys/bootstrap/sys";
import { NodeKind } from "../ir/ast";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import {
  DslLexer,
  LEX_EOF,
  LEX_FLOAT,
  LEX_IDENT,
  LEX_INT,
  LEX_KW_BASE,
  LEX_OP_BASE,
  LEX_STR,
  LEX_TEMPLATE,
} from "../parse/lexer";
import { glrAct } from "../parse/glr";
import {
  TOK_TMPL_NO_SUB,
  TOK_TMPL_HEAD,
  TOK_TMPL_MID,
  TOK_TMPL_TAIL,
} from "../parse/tokens";
import { reloc, relocNode, relocNodePtr, symLitEq, SymbolicNode, symStrEq } from "./sym";

const MAX_SYMS: i32 = 2048;
const MAX_PRODS: i32 = 4096;
const MAX_RHS: i32 = 32;
const MAX_STATES: i32 = 8192;
const MAX_ITEMS: i32 = 1024;
const MAX_FIELDS: i32 = 256;
const MAX_CONFLICT_ENTRIES: i32 = 65536;
const MAX_HELPERS: i32 = 2048;
const MAX_HELPER_DATA: i32 = 32768;
const RK_ANON_BIT: i32 = 0x40000000;

const HK_BLANK: i32 = 1;
const HK_SEQ: i32 = 2;
const HK_CHOICE: i32 = 3;
const HK_OPT: i32 = 4;
const HK_REP: i32 = 5;
const HK_REP1: i32 = 6;

export struct GrammarSymbol {
  namePtr: usize;
  nameLen: i32;
  isTerm: i32;
  tokKind: i32;
  isContextual: i32;
}

export const PROD_FLAG_PASSTHROUGH: i32 = 2;

export struct GrammarProduction {
  lhs: i32;
  rhsLen: i32;
  rhs: i32*;
  rhsFieldIds: i32*;
  cstKind: i32;
  prec: i32;
  assoc: i32;
  flags: i32;
}

class GrammarItemSet {
  count: i32;
  prods: i32*;
  dots: i32*;
}

export class GlrCompiler {
  symsPtr: usize;
  symCount: i32;
  prodsPtr: usize;
  prodCount: i32;
  lexPtr: DslLexer;
  delta: usize;
  nextHelper: i32;
  nextKwKind: i32;
  nextOpKind: i32;
  fieldPtrs: usize;
  fieldLens: i32*;
  fieldCount: i32;
  curRuleFlags: i32;
}

export struct GlrBuildResult {
  gcPtr: usize;
  tblPtr: usize;
  stateCount: i32;
  numTerms: i32;
  numNonTerms: i32;
  conflictTop: i32;
  confJson: usize;
  termMapPtr: usize;
  shiftReduceCount: i32;
  reduceReduceCount: i32;
  declaredConflictCount: i32;
  undeclaredConflictCount: i32;
  hasConflictBudget: i32;
  conflictBudgetExceeded: i32;
  conflictReportPtr: usize;
}

// Conflict declaration entry parsed from `conflicts { ... }` blocks.
// Kinds:
//   1 = expect("term") or expect("shift/reduce"|"reduce/reduce", "term")
//   2 = expect(stateId, "term") or expect(stateId, "term", "shift/reduce"|"reduce/reduce")
//   3 = symbol/nonterminal rule match: `sym;` or `[symA, symB];`
struct ConflictRule {
  kind: i32;
  stateId: i32;     // -1 = any state
  conflictKind: i32; // 0 = any, 1 = shift/reduce, 2 = reduce/reduce
  namePtr: usize;
  nameLen: i32;
  altPtr: usize;
  altLen: i32;
}

class ConflictSpec {
  rulesPtr: usize;
  ruleCount: i32;
  ruleCap: i32;
  hasBudget: i32;
  maxSr: i32;
  maxRr: i32;
}

function unwrapConflictStmt(rawNode: SymbolicNode?, baseDelta: usize): SymbolicNode? {
  let sn = relocNode(rawNode, baseDelta);
  if (sn == null) return null;
  if (sn.kind == NodeKind.ExprStmt && sn.leftPtr != 0) {
    return relocNodePtr(sn.leftPtr, baseDelta);
  }
  return sn;
}

function parseConflictKindTag(ptr: usize, len: i32): i32 {
  if (symLitEq(ptr, len, "shift/reduce") || symLitEq(ptr, len, "sr") || symLitEq(ptr, len, "shift_reduce")) {
    return 1;
  }
  if (symLitEq(ptr, len, "reduce/reduce") || symLitEq(ptr, len, "rr") || symLitEq(ptr, len, "reduce_reduce")) {
    return 2;
  }
  return 0;
}

function pushConflictRule(
  spec: ConflictSpec,
  kind: i32,
  stateId: i32,
  cKind: i32,
  nPtr: usize,
  nLen: i32,
  aPtr: usize,
  aLen: i32
): void {
  if (spec.ruleCount >= spec.ruleCap) return;
  unsafe { let r = (spec.rulesPtr + (spec.ruleCount as usize) * (sizeof(ConflictRule) as usize)) as ConflictRule;
  r.kind = kind;
  r.stateId = stateId;
  r.conflictKind = cKind;
  r.namePtr = nPtr;
  r.nameLen = nLen;
  r.altPtr = aPtr;
  r.altLen = aLen; }
  spec.ruleCount += 1;
}

function parseConflictDeclarations(conflictsFirstExpr: usize, baseDelta: usize): ConflictSpec {
  let cap = 256;
  let spec = ConflictSpec {
    rulesPtr: alloc((cap as usize) * (sizeof(ConflictRule) as usize)),
    ruleCount: 0,
    ruleCap: cap,
    hasBudget: 0,
    maxSr: 0,
    maxRr: 0,
  };
  if (conflictsFirstExpr == 0) return spec;

  let cur = relocNodePtr(conflictsFirstExpr, 0);
  while (cur != null) {
    let rawStmt = relocNode(cur, baseDelta);
    if (rawStmt == null) break;
    let sn = unwrapConflictStmt(cur, baseDelta);
    if (sn != null) {
      let cnm = reloc(sn.namePtr, baseDelta);
      if (sn.kind == NodeKind.Call && symLitEq(cnm, sn.nameLen, "expect_budget") && sn.leftPtr != 0) {
        let a1 = relocNodePtr(sn.leftPtr, baseDelta);
        if (a1 != null) {
          spec.hasBudget = 1;
          spec.maxSr = a1.intVal;
          let a2 = relocNode(a1.next, baseDelta);
          spec.maxRr = a2.intVal if a2 != null else 0;
        }
      } else if (sn.kind == NodeKind.Call && (symLitEq(cnm, sn.nameLen, "expect") || symLitEq(cnm, sn.nameLen, "allow")) && sn.leftPtr != 0) {
        let a1 = relocNodePtr(sn.leftPtr, baseDelta);
        if (a1 != null) {
          let a2 = relocNode(a1.next, baseDelta);
          let a3 = relocNode(a2.next, baseDelta) if a2 != null else null;
          if (a1.kind == NodeKind.Int && a2 != null) {
            let ck = 0;
            if (a3 != null && a3.nameLen > 0) ck = parseConflictKindTag(reloc(a3.namePtr, baseDelta), a3.nameLen);
            if (a2.nameLen > 0) {
              pushConflictRule(spec, 2, a1.intVal, ck, reloc(a2.namePtr, baseDelta), a2.nameLen, 0, 0);
            }
          } else if (a2 != null && a1.nameLen > 0 && a2.nameLen > 0) {
            let ck1 = parseConflictKindTag(reloc(a1.namePtr, baseDelta), a1.nameLen);
            if (ck1 != 0) {
              pushConflictRule(spec, 1, -1, ck1, reloc(a2.namePtr, baseDelta), a2.nameLen, 0, 0);
            } else {
              pushConflictRule(
                spec,
                3,
                -1,
                0,
                reloc(a1.namePtr, baseDelta),
                a1.nameLen,
                reloc(a2.namePtr, baseDelta),
                a2.nameLen
              );
            }
          } else if (a1.nameLen > 0) {
            pushConflictRule(spec, 1, -1, 0, reloc(a1.namePtr, baseDelta), a1.nameLen, 0, 0);
          }
        }
      } else if (sn.kind == NodeKind.ArrayLit && sn.leftPtr != 0) {
        let e1 = relocNodePtr(sn.leftPtr, baseDelta);
        if (e1 != null && e1.nameLen > 0) {
          let e2 = relocNode(e1.next, baseDelta);
          let aPtr: usize = reloc(e2.namePtr, baseDelta) if (e2 != null && e2.nameLen > 0) else 0;
          let aLen: i32 = e2.nameLen if (e2 != null && e2.nameLen > 0) else 0;
          pushConflictRule(spec, 3, -1, 0, reloc(e1.namePtr, baseDelta), e1.nameLen, aPtr, aLen);
        }
      } else if ((sn.kind == NodeKind.Ident || sn.kind == NodeKind.Str) && sn.nameLen > 0) {
        pushConflictRule(spec, 3, -1, 0, cnm, sn.nameLen, 0, 0);
      }
    }
    cur = rawStmt.next;
  }
  return spec;
}

function conflictMatchesSpec(
  spec: ConflictSpec,
  gc: GlrCompiler,
  stateId: i32,
  termPtr: usize,
  termLen: i32,
  isShiftReduce: bool,
  acts: i32*,
  actCnt: i32
): bool {
  if (spec.ruleCount <= 0) return false;
  let cKind = 1 if isShiftReduce else 2;
  for (let i = 0; i < spec.ruleCount; i++) {
    unsafe { let r = (spec.rulesPtr + (i as usize) * (sizeof(ConflictRule) as usize)) as ConflictRule;
    if (r.stateId >= 0 && r.stateId != stateId) continue;
    if (r.conflictKind != 0 && r.conflictKind != cKind) continue;
    if (r.kind == 1 || r.kind == 2) {
      if (symStrEq(r.namePtr, r.nameLen, termPtr, termLen)) return true;
    } else if (r.kind == 3) {
      let hit1 = symStrEq(r.namePtr, r.nameLen, termPtr, termLen);
      let hit2 = (r.altLen == 0) || symStrEq(r.altPtr, r.altLen, termPtr, termLen);
      for (let a = 0; a < actCnt; a++) {
        if (((acts[a] >> 24) & 0xff) != GlrAction.Reduce) continue;
        let rp = acts[a] & 0xffffff;
        let rpr = (gc.prodsPtr + (rp as usize) * (sizeof(GrammarProduction) as usize)) as GrammarProduction;
        let lhsSym = (gc.symsPtr + (rpr.lhs as usize) * (sizeof(GrammarSymbol) as usize)) as GrammarSymbol;
        if (!hit1 && symStrEq(r.namePtr, r.nameLen, lhsSym.namePtr, lhsSym.nameLen)) hit1 = true;
        if (!hit2 && r.altLen > 0 && symStrEq(r.altPtr, r.altLen, lhsSym.namePtr, lhsSym.nameLen)) hit2 = true;
        if (hit1 && hit2) return true;
      }
      if (hit1 && hit2) return true;
    } }
  }
  return false;
}

export function bufJsonStr(b: ByteBuffer, p: u8*, len: i32): void {
  b.writeByte('"');
  for (let i = 0; i < len; i++) {
    unsafe { let c = p[i] as i32;
    if (c == '"' || c == '\\') { b.writeByte('\\'); b.writeByte(c); }
    else if (c == '\n') { b.writeByte('\\'); b.writeByte('n'); }
    else if (c >= ' ') { b.writeByte(c); } }
  }
  b.writeByte('"');
}

export function isKeywordStr(ptr: usize, len: i32): bool {
  if (len <= 0) return false;
  unsafe { let c = (ptr as u8*)[0] as i32;
  return (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || c == '_'; }
}

function lrOverflow(msgPtr: usize, msgLen: i32): void {
  printError(msgPtr, msgLen);
  exit(1);
}

function internSym(gc: GlrCompiler, ptr: usize, len: i32, isTerm: i32, tokKind: i32): i32 {
  for (let i = 0; i < gc.symCount; i++) {
    unsafe { let s = (gc.symsPtr + ((i * sizeof(GrammarSymbol)) as usize)) as GrammarSymbol;
    if (symStrEq(s.namePtr, s.nameLen, ptr, len) && s.isTerm == isTerm) return i; }
  }
  if (gc.symCount >= MAX_SYMS) {
    lrOverflow("lr-build error: MAX_SYMS capacity exceeded\n" as usize, 43);
  }
  let idx = gc.symCount;
  gc.symCount += 1;
  unsafe { let s = (gc.symsPtr + ((idx * sizeof(GrammarSymbol)) as usize)) as GrammarSymbol;
  s.namePtr = ptr;
  s.nameLen = len;
  s.isTerm = isTerm;
  s.tokKind = tokKind;
  s.isContextual = 0; }
  return idx;
}

function internTermStr(gc: GlrCompiler, namePtr: usize, nameLen: i32): i32 {
  for (let i = 0; i < gc.symCount; i++) {
    unsafe { let s = (gc.symsPtr + ((i * sizeof(GrammarSymbol)) as usize)) as GrammarSymbol;
    if (s.isTerm != 0 && symStrEq(s.namePtr, s.nameLen, namePtr, nameLen)) return i; }
  }
  if (nameLen == 1) {
    unsafe { let ch = (namePtr as u8*)[0] as i32;
    return internSym(gc, namePtr, nameLen, 1, 1000 + ch); }
  }
  if (isKeywordStr(namePtr, nameLen)) {
    let kwKind = gc.nextKwKind;
    gc.nextKwKind += 1;
    gc.lexPtr.addKeyword(namePtr, nameLen, kwKind);
    return internSym(gc, namePtr, nameLen, 1, kwKind);
  }
  let opKind = gc.nextOpKind;
  gc.nextOpKind += 1;
  gc.lexPtr.addOp(namePtr, nameLen, opKind);
  return internSym(gc, namePtr, nameLen, 1, opKind);
}

function internFieldName(gc: GlrCompiler, ptr: usize, len: i32): i32 {
  for (let i = 0; i < gc.fieldCount; i++) {
    unsafe { let ep = (gc.fieldPtrs as usize*)[i * 2];
    if (symStrEq(ep, gc.fieldLens[i], ptr, len)) return i + 1; }
  }
  if (gc.fieldCount >= MAX_FIELDS - 1) {
    lrOverflow("lr-build error: MAX_FIELDS capacity exceeded\n" as usize, 45);
  }
  let idx = gc.fieldCount;
  gc.fieldCount += 1;
  unsafe { (gc.fieldPtrs as usize*)[idx * 2] = ptr;
  gc.fieldLens[idx] = len; }
  return idx + 1;
}

export function isAnonHelperSym(gc: GlrCompiler, symId: i32): bool {
  if (symId < 0 || symId >= gc.symCount) return false;
  unsafe { let s = (gc.symsPtr + ((symId * sizeof(GrammarSymbol)) as usize)) as GrammarSymbol;
  if (s.isTerm != 0 || s.nameLen < 3) return false;
  let nb = s.namePtr as u8*;
  return (nb[0] as i32) == '_' && (nb[1] as i32) == '_' && (nb[2] as i32) == 'h'; }
}

function newHelperNonTerm(gc: GlrCompiler): i32 {
  let hb = new ByteBuffer(16);
  hb.writeString("__h" as u8*);
  hb.writeDecimalI32(gc.nextHelper);
  gc.nextHelper += 1;
  return internSym(gc, hb.data as usize, hb.len, 0, 0);
}

function addProdEx(
  gc: GlrCompiler,
  lhs: i32,
  rhs: i32*,
  rhsFids: i32*,
  rhsLen: i32,
  cstKind: i32,
  prec: i32,
  assoc: i32
): void {
  if (gc.prodCount >= MAX_PRODS) {
    lrOverflow("lr-build error: MAX_PRODS capacity exceeded\n" as usize, 44);
  }
  if (rhsLen > MAX_RHS) {
    lrOverflow("lr-build error: MAX_RHS capacity exceeded\n" as usize, 42);
  }
  unsafe { let p = (gc.prodsPtr + ((gc.prodCount * sizeof(GrammarProduction)) as usize)) as GrammarProduction;
  p.lhs = lhs;
  p.rhsLen = rhsLen;
  p.rhs = alloc(MAX_RHS * 4) as i32*;
  p.rhsFieldIds = alloc(MAX_RHS * 4) as i32*;
  for (let i = 0; i < rhsLen; i++) {
    p.rhs[i] = rhs[i];
    p.rhsFieldIds[i] = rhsFids[i] if (rhsFids as usize) != 0 else 0;
  }
  p.cstKind = (cstKind | RK_ANON_BIT) if (isAnonHelperSym(gc, lhs) && (cstKind & RK_ANON_BIT) == 0) else cstKind;
  p.prec = prec;
  p.assoc = assoc;
  p.flags = gc.curRuleFlags; }
  gc.prodCount += 1;
}

function addProd(gc: GlrCompiler, lhs: i32, rhs: i32*, rhsLen: i32, cstKind: i32, prec: i32, assoc: i32): void {
  addProdEx(gc, lhs, rhs, 0 as i32*, rhsLen, cstKind, prec, assoc);
}

function addProd1(gc: GlrCompiler, lhs: i32, s0: i32): void {
  unsafe { let r = alloc(4) as i32*;
  r[0] = s0;
  addProd(gc, lhs, r, 1, 100 + lhs, 0, 0); }
}

function addProd2(gc: GlrCompiler, lhs: i32, s0: i32, s1: i32): void {
  unsafe { let r = alloc(8) as i32*;
  r[0] = s0; r[1] = s1;
  addProd(gc, lhs, r, 2, 100 + lhs, 0, 0); }
}

class HelperInternTable {
  count: i32;
  dataTop: i32;
  kinds: i32*;
  symIds: i32*;
  precs: i32*;
  assocs: i32*;
  fids: i32*;
  offs: i32*;
  lens: i32*;
  data: i32*;
  itemFids: i32*;
}

function newHelperInternTable(): HelperInternTable {
  unsafe { return HelperInternTable {
    count: 0,
    dataTop: 0,
    kinds: alloc(MAX_HELPERS * 4) as i32*,
    symIds: alloc(MAX_HELPERS * 4) as i32*,
    precs: alloc(MAX_HELPERS * 4) as i32*,
    assocs: alloc(MAX_HELPERS * 4) as i32*,
    fids: alloc(MAX_HELPERS * 4) as i32*,
    offs: alloc(MAX_HELPERS * 4) as i32*,
    lens: alloc(MAX_HELPERS * 4) as i32*,
    data: alloc(MAX_HELPER_DATA * 4) as i32*,
    itemFids: alloc(MAX_HELPER_DATA * 4) as i32*,
  }; }
}

function findHelper(
  ht: HelperInternTable,
  kind: i32,
  prec: i32,
  assoc: i32,
  fid: i32,
  items: i32*,
  itemFids: i32*,
  len: i32
): i32 {
  for (let i = 0; i < ht.count; i++) {
    unsafe { if (
      ht.kinds[i] == kind &&
      ht.precs[i] == prec &&
      ht.assocs[i] == assoc &&
      ht.fids[i] == fid &&
      ht.lens[i] == len
    ) {
      let off = ht.offs[i];
      let match = 1;
      for (let j = 0; j < len; j++) {
        let wantFid = itemFids[j] if (itemFids as usize) != 0 else 0;
        if (ht.data[off + j] != items[j] || ht.itemFids[off + j] != wantFid) { match = 0; break; }
      }
      if (match != 0) return ht.symIds[i];
    } }
  }
  return -1;
}

function recordHelper(
  ht: HelperInternTable,
  kind: i32,
  symId: i32,
  prec: i32,
  assoc: i32,
  fid: i32,
  items: i32*,
  itemFids: i32*,
  len: i32
): void {
  if (ht.count >= MAX_HELPERS) {
    lrOverflow("lr-build error: MAX_HELPERS capacity exceeded\n" as usize, 46);
  }
  if (ht.dataTop + len > MAX_HELPER_DATA) {
    lrOverflow("lr-build error: MAX_HELPER_DATA capacity exceeded\n" as usize, 50);
  }
  let idx = ht.count;
  let off = ht.dataTop;
  unsafe { ht.kinds[idx] = kind;
  ht.symIds[idx] = symId;
  ht.precs[idx] = prec;
  ht.assocs[idx] = assoc;
  ht.fids[idx] = fid;
  ht.offs[idx] = off;
  ht.lens[idx] = len; }
  for (let j = 0; j < len; j++) {
    unsafe { ht.data[off + j] = items[j];
    ht.itemFids[off + j] = itemFids[j] if (itemFids as usize) != 0 else 0; }
  }
  ht.dataTop = off + len;
  ht.count = idx + 1;
}

function isTerminalOnlySym(rawNode: SymbolicNode?, delta: usize): bool {
  let n = relocNode(rawNode, delta);
  if (n == null) return false;
  if (n.kind == NodeKind.Str) return true;
  if (n.kind == NodeKind.Ident) {
    let np = reloc(n.namePtr, delta);
    if (
      symLitEq(np, n.nameLen, "ident") ||
      symLitEq(np, n.nameLen, "int_lit") ||
      symLitEq(np, n.nameLen, "float_lit") ||
      symLitEq(np, n.nameLen, "str_lit") ||
      symLitEq(np, n.nameLen, "tmpl_no_sub") ||
      symLitEq(np, n.nameLen, "tmpl_head") ||
      symLitEq(np, n.nameLen, "tmpl_mid") ||
      symLitEq(np, n.nameLen, "tmpl_tail") ||
      symLitEq(np, n.nameLen, "eof")
    ) return true;
    return false;
  }
  if (n.kind == NodeKind.Call) {
    let np = reloc(n.namePtr, delta);
    if (symLitEq(np, n.nameLen, "semanticToken") || symLitEq(np, n.nameLen, "field")) {
      let a1 = relocNodePtr(n.leftPtr, delta);
      let a2: SymbolicNode? = a1.next if a1 != null else null;
      return isTerminalOnlySym(a2, delta);
    }
    if (symLitEq(np, n.nameLen, "contextual") || symLitEq(np, n.nameLen, "token")) {
      return isTerminalOnlySym(relocNodePtr(n.leftPtr, 0), delta);
    }
    if (symLitEq(np, n.nameLen, "seq") || symLitEq(np, n.nameLen, "choice")) {
      let a = relocNodePtr(n.leftPtr, 0);
      if (a == null) return false;
      while (a != null) {
        if (!isTerminalOnlySym(a, delta)) return false;
        let an = relocNode(a, delta);
        if (an == null) break;
        a = an.next;
      }
      return true;
    }
  }
  return false;
}

function lowerSymToBnfWithField(
  gc: GlrCompiler,
  ht: HelperInternTable,
  rawNode: SymbolicNode?,
  precLevel: i32,
  assocLevel: i32,
  outFid: i32*
): i32 {
  unsafe { if ((outFid as usize) != 0) outFid[0] = 0; }
  let n = relocNode(rawNode, gc.delta);
  if (n == null) {
    unsafe { let empty = alloc(4) as i32*;
    let ex = findHelper(ht, HK_BLANK, precLevel, assocLevel, 0, empty, 0 as i32*, 0);
    if (ex >= 0) return ex;
    let h = newHelperNonTerm(gc);
    addProd(gc, h, empty, 0, 100 + h, precLevel, assocLevel);
    recordHelper(ht, HK_BLANK, h, precLevel, assocLevel, 0, empty, 0 as i32*, 0);
    return h; }
  }
  let k = n.kind;
  let namePtr = reloc(n.namePtr, gc.delta);

  if (k == NodeKind.Str) return internTermStr(gc, namePtr, n.nameLen);
  if (k == NodeKind.Ident) {
    if (symLitEq(namePtr, n.nameLen, "ident")) return internSym(gc, namePtr, n.nameLen, 1, LEX_IDENT);
    if (symLitEq(namePtr, n.nameLen, "int_lit")) return internSym(gc, namePtr, n.nameLen, 1, LEX_INT);
    if (symLitEq(namePtr, n.nameLen, "float_lit")) return internSym(gc, namePtr, n.nameLen, 1, LEX_FLOAT);
    if (symLitEq(namePtr, n.nameLen, "str_lit")) return internSym(gc, namePtr, n.nameLen, 1, LEX_STR);
    if (symLitEq(namePtr, n.nameLen, "tmpl_no_sub")) return internSym(gc, namePtr, n.nameLen, 1, TOK_TMPL_NO_SUB);
    if (symLitEq(namePtr, n.nameLen, "tmpl_head")) return internSym(gc, namePtr, n.nameLen, 1, TOK_TMPL_HEAD);
    if (symLitEq(namePtr, n.nameLen, "tmpl_mid")) return internSym(gc, namePtr, n.nameLen, 1, TOK_TMPL_MID);
    if (symLitEq(namePtr, n.nameLen, "tmpl_tail")) return internSym(gc, namePtr, n.nameLen, 1, TOK_TMPL_TAIL);
    if (symLitEq(namePtr, n.nameLen, "eof")) return 1;
    if (symLitEq(namePtr, n.nameLen, "blank")) {
      unsafe { let rb = alloc(4) as i32*;
      let exb = findHelper(ht, HK_BLANK, precLevel, assocLevel, 0, rb, 0 as i32*, 0);
      if (exb >= 0) return exb;
      let hb = newHelperNonTerm(gc);
      addProd(gc, hb, rb, 0, 100 + hb, precLevel, assocLevel);
      recordHelper(ht, HK_BLANK, hb, precLevel, assocLevel, 0, rb, 0 as i32*, 0);
      return hb; }
    }
    return internSym(gc, namePtr, n.nameLen, 0, 0);
  }
  if (k == NodeKind.Call) {
    if (symLitEq(namePtr, n.nameLen, "seq")) {
      unsafe { let rhs = alloc(MAX_RHS * 4) as i32*;
      let rhsFids = alloc(MAX_RHS * 4) as i32*;
      let fidBox = alloc(4) as i32*;
      let len = 0;
      let a = relocNodePtr(n.leftPtr, 0);
      while (a != null) {
        if (len >= MAX_RHS) {
          lrOverflow("lr-build error: MAX_RHS capacity exceeded\n" as usize, 42);
        }
        let cPrec = precLevel if (precLevel > 0 && isTerminalOnlySym(a, gc.delta)) else 0;
        let cAssoc = assocLevel if cPrec > 0 else 0;
        fidBox[0] = 0;
        rhs[len] = lowerSymToBnfWithField(gc, ht, a, cPrec, cAssoc, fidBox);
        rhsFids[len] = fidBox[0];
        len += 1;
        let an = relocNode(a, gc.delta);
        if (an == null) break;
        a = an.next;
      }
      let exs = findHelper(ht, HK_SEQ, precLevel, assocLevel, 0, rhs, rhsFids, len);
      if (exs >= 0) return exs;
      let hs = newHelperNonTerm(gc);
      addProdEx(gc, hs, rhs, rhsFids, len, 100 + hs, precLevel, assocLevel);
      recordHelper(ht, HK_SEQ, hs, precLevel, assocLevel, 0, rhs, rhsFids, len);
      return hs; }
    }
    if (symLitEq(namePtr, n.nameLen, "choice")) {
      unsafe { let alts = alloc(MAX_RHS * 4) as i32*;
      let altFids = alloc(MAX_RHS * 4) as i32*;
      let fidBox = alloc(4) as i32*;
      let len = 0;
      let a = relocNodePtr(n.leftPtr, 0);
      while (a != null) {
        if (len >= MAX_RHS) {
          lrOverflow("lr-build error: MAX_RHS capacity exceeded\n" as usize, 42);
        }
        fidBox[0] = 0;
        alts[len] = lowerSymToBnfWithField(gc, ht, a, precLevel, assocLevel, fidBox);
        altFids[len] = fidBox[0];
        len += 1;
        let an = relocNode(a, gc.delta);
        if (an == null) break;
        a = an.next;
      }
      let exc = findHelper(ht, HK_CHOICE, precLevel, assocLevel, 0, alts, altFids, len);
      if (exc >= 0) return exc;
      let hc = newHelperNonTerm(gc);
      for (let i = 0; i < len; i++) {
        let rhs = alloc(4) as i32*;
        let f1 = alloc(4) as i32*;
        rhs[0] = alts[i];
        f1[0] = altFids[i];
        addProdEx(gc, hc, rhs, f1, 1, 100 + hc, precLevel, assocLevel);
      }
      recordHelper(ht, HK_CHOICE, hc, precLevel, assocLevel, 0, alts, altFids, len);
      return hc; }
    }
    if (symLitEq(namePtr, n.nameLen, "optional")) {
      unsafe { let fidBox = alloc(4) as i32*;
      fidBox[0] = 0;
      let sym = lowerSymToBnfWithField(gc, ht, relocNodePtr(n.leftPtr, 0), 0, 0, fidBox);
      let symFid = fidBox[0];
      let r1 = alloc(4) as i32*;
      let f1 = alloc(4) as i32*;
      r1[0] = sym;
      f1[0] = symFid;
      let exo = findHelper(ht, HK_OPT, precLevel, assocLevel, symFid, r1, 0 as i32*, 1);
      if (exo >= 0) return exo;
      let ho = newHelperNonTerm(gc);
      addProdEx(gc, ho, r1, f1, 1, 100 + ho, precLevel, assocLevel);
      addProdEx(gc, ho, r1, 0 as i32*, 0, 100 + ho, precLevel, assocLevel);
      recordHelper(ht, HK_OPT, ho, precLevel, assocLevel, symFid, r1, 0 as i32*, 1);
      return ho; }
    }
    if (symLitEq(namePtr, n.nameLen, "repeat")) {
      unsafe { let fidBox = alloc(4) as i32*;
      fidBox[0] = 0;
      let sym = lowerSymToBnfWithField(gc, ht, relocNodePtr(n.leftPtr, 0), 0, 0, fidBox);
      let symFid = fidBox[0];
      let key = alloc(4) as i32*;
      key[0] = sym;
      let exr = findHelper(ht, HK_REP, precLevel, assocLevel, symFid, key, 0 as i32*, 1);
      if (exr >= 0) return exr;
      let hr = newHelperNonTerm(gc);
      let r1 = alloc(8) as i32*;
      let f1 = alloc(8) as i32*;
      r1[0] = hr; r1[1] = sym;
      f1[0] = 0; f1[1] = symFid;
      addProdEx(gc, hr, r1, f1, 2, 100 + hr, precLevel, assocLevel);
      addProdEx(gc, hr, r1, 0 as i32*, 0, 100 + hr, precLevel, assocLevel);
      recordHelper(ht, HK_REP, hr, precLevel, assocLevel, symFid, key, 0 as i32*, 1);
      return hr; }
    }
    if (symLitEq(namePtr, n.nameLen, "repeat1")) {
      unsafe { let fidBox = alloc(4) as i32*;
      fidBox[0] = 0;
      let sym = lowerSymToBnfWithField(gc, ht, relocNodePtr(n.leftPtr, 0), 0, 0, fidBox);
      let symFid = fidBox[0];
      let r0 = alloc(4) as i32*;
      let f0 = alloc(4) as i32*;
      r0[0] = sym;
      f0[0] = symFid;
      let exp = findHelper(ht, HK_REP1, precLevel, assocLevel, symFid, r0, 0 as i32*, 1);
      if (exp >= 0) return exp;
      let hp = newHelperNonTerm(gc);
      let r1 = alloc(8) as i32*;
      let f1 = alloc(8) as i32*;
      r1[0] = hp; r1[1] = sym;
      f1[0] = 0; f1[1] = symFid;
      addProdEx(gc, hp, r1, f1, 2, 100 + hp, precLevel, assocLevel);
      addProdEx(gc, hp, r0, f0, 1, 100 + hp, precLevel, assocLevel);
      recordHelper(ht, HK_REP1, hp, precLevel, assocLevel, symFid, r0, 0 as i32*, 1);
      return hp; }
    }
    if (
      symLitEq(namePtr, n.nameLen, "prec") ||
      symLitEq(namePtr, n.nameLen, "prec_left") ||
      symLitEq(namePtr, n.nameLen, "prec_right") ||
      symLitEq(namePtr, n.nameLen, "prec_dynamic") ||
      symLitEq(namePtr, n.nameLen, "prec_nonassoc")
    ) {
      let a1 = relocNodePtr(n.leftPtr, gc.delta);
      let a2: SymbolicNode? = a1.next if a1 != null else null;
      let pv = a1.intVal if a1 != null else precLevel;
      let av = 0;
      if (symLitEq(namePtr, n.nameLen, "prec_right")) av = 1;
      else if (symLitEq(namePtr, n.nameLen, "prec_dynamic")) av = 2;
      else if (symLitEq(namePtr, n.nameLen, "prec_nonassoc")) av = 3;
      return lowerSymToBnfWithField(gc, ht, a2, pv if pv > 0 else 1, av, outFid);
    }
    if (symLitEq(namePtr, n.nameLen, "passthrough")) {
      return lowerSymToBnfWithField(gc, ht, relocNodePtr(n.leftPtr, 0), precLevel, assocLevel, outFid);
    }
    if (symLitEq(namePtr, n.nameLen, "field")) {
      let a1 = relocNodePtr(n.leftPtr, gc.delta);
      let a2: SymbolicNode? = a1.next if a1 != null else null;
      let fid = 0;
      if (a1 != null) {
        if (a1.nameLen > 0) fid = internFieldName(gc, reloc(a1.namePtr, gc.delta), a1.nameLen);
      }
      let fPrec = precLevel if (precLevel > 0 && isTerminalOnlySym(a2, gc.delta)) else 0;
      let fAssoc = assocLevel if fPrec > 0 else 0;
      unsafe { let innerFidBox = alloc(4) as i32*;
      innerFidBox[0] = 0;
      let innerSym = lowerSymToBnfWithField(gc, ht, a2, fPrec, fAssoc, innerFidBox);
      if ((outFid as usize) != 0) {
        outFid[0] = fid if fid > 0 else innerFidBox[0];
      }
      return innerSym; }
    }
    if (symLitEq(namePtr, n.nameLen, "semanticToken")) {
      let a1 = relocNodePtr(n.leftPtr, gc.delta);
      let a2: SymbolicNode? = a1.next if a1 != null else null;
      return lowerSymToBnfWithField(gc, ht, a2, precLevel, assocLevel, outFid);
    }
    if (symLitEq(namePtr, n.nameLen, "contextual")) {
      let symId = lowerSymToBnfWithField(gc, ht, relocNodePtr(n.leftPtr, 0), precLevel, assocLevel, outFid);
      if (symId >= 0 && symId < gc.symCount) {
        unsafe { let cs = (gc.symsPtr + ((symId * sizeof(GrammarSymbol)) as usize)) as GrammarSymbol;
        if (cs.isTerm != 0) cs.isContextual = 1; }
      }
      return symId;
    }
    if (symLitEq(namePtr, n.nameLen, "token")) return lowerSymToBnfWithField(gc, ht, relocNodePtr(n.leftPtr, 0), precLevel, assocLevel, outFid);
    if (symLitEq(namePtr, n.nameLen, "tok") && n.leftPtr != 0) {
      unsafe { let tkArg = reloc(n.leftPtr, gc.delta) as SymbolicNode;
      let tid = tkArg.intVal;
      let hb = new ByteBuffer(16);
      hb.writeString("__tok" as u8*);
      hb.writeDecimalI32(tid);
      return internSym(gc, hb.data as usize, hb.len, 1, tid); }
    }
  }
  return 1;
}

function lowerTopRuleRhs(gc: GlrCompiler, ht: HelperInternTable, lhsSym: i32, rawNode: SymbolicNode?, precLevel: i32, assocLevel: i32): void {
  let n = relocNode(rawNode, gc.delta);
  if (n == null) return;
  let namePtr = reloc(n.namePtr, gc.delta);
  if (n.kind == NodeKind.Call && symLitEq(namePtr, n.nameLen, "choice")) {
    let a = relocNodePtr(n.leftPtr, 0);
    while (a != null) {
      lowerTopRuleRhs(gc, ht, lhsSym, a, precLevel, assocLevel);
      let an = relocNode(a, gc.delta);
      if (an == null) break;
      a = an.next;
    }
    return;
  }
  if (n.kind == NodeKind.Call && symLitEq(namePtr, n.nameLen, "passthrough")) {
    let prevFlags = gc.curRuleFlags;
    gc.curRuleFlags = prevFlags | PROD_FLAG_PASSTHROUGH;
    lowerTopRuleRhs(gc, ht, lhsSym, relocNodePtr(n.leftPtr, 0), precLevel, assocLevel);
    gc.curRuleFlags = prevFlags;
    return;
  }
  if (
    n.kind == NodeKind.Call &&
    (
      symLitEq(namePtr, n.nameLen, "prec") ||
      symLitEq(namePtr, n.nameLen, "prec_left") ||
      symLitEq(namePtr, n.nameLen, "prec_right") ||
      symLitEq(namePtr, n.nameLen, "prec_dynamic") ||
      symLitEq(namePtr, n.nameLen, "prec_nonassoc")
    )
  ) {
    let a1 = relocNodePtr(n.leftPtr, gc.delta);
    let a2: SymbolicNode? = a1.next if a1 != null else null;
    let pv = a1.intVal if a1 != null else precLevel;
    let av = 0;
    if (symLitEq(namePtr, n.nameLen, "prec_right")) av = 1;
    else if (symLitEq(namePtr, n.nameLen, "prec_dynamic")) av = 2;
    else if (symLitEq(namePtr, n.nameLen, "prec_nonassoc")) av = 3;
    lowerTopRuleRhs(gc, ht, lhsSym, a2, pv if pv > 0 else 1, av);
    return;
  }
  if (n.kind == NodeKind.Call && symLitEq(namePtr, n.nameLen, "seq")) {
    unsafe { let rhs = alloc(MAX_RHS * 4) as i32*;
    let rhsFids = alloc(MAX_RHS * 4) as i32*;
    let fidBox = alloc(4) as i32*;
    let len = 0;
    let a = relocNodePtr(n.leftPtr, 0);
    while (a != null) {
      if (len >= MAX_RHS) {
        lrOverflow("lr-build error: MAX_RHS capacity exceeded\n" as usize, 42);
      }
      let cPrec = precLevel if (precLevel > 0 && isTerminalOnlySym(a, gc.delta)) else 0;
      let cAssoc = assocLevel if cPrec > 0 else 0;
      fidBox[0] = 0;
      rhs[len] = lowerSymToBnfWithField(gc, ht, a, cPrec, cAssoc, fidBox);
      rhsFids[len] = fidBox[0];
      len += 1;
      let an = relocNode(a, gc.delta);
      if (an == null) break;
      a = an.next;
    }
    addProdEx(gc, lhsSym, rhs, rhsFids, len, 100 + lhsSym, precLevel, assocLevel); }
    return;
  }
  unsafe { let fidBox = alloc(4) as i32*;
  fidBox[0] = 0;
  let sym = lowerSymToBnfWithField(gc, ht, rawNode, 0, 0, fidBox);
  let rhs = alloc(4) as i32*;
  let rhsFids = alloc(4) as i32*;
  rhs[0] = sym;
  rhsFids[0] = fidBox[0];
  addProdEx(gc, lhsSym, rhs, rhsFids, 1, 100 + lhsSym, precLevel, assocLevel); }
}

function itemSetHas(set: GrammarItemSet, prod: i32, dot: i32): i32 {
  for (let i = 0; i < set.count; i++) {
    unsafe { if (set.prods[i] == prod && set.dots[i] == dot) return 1; }
  }
  return 0;
}

function itemSetAdd(set: GrammarItemSet, prod: i32, dot: i32): void {
  if (itemSetHas(set, prod, dot) != 0) return;
  if (set.count >= MAX_ITEMS) {
    lrOverflow("lr-build error: MAX_ITEMS capacity exceeded\n" as usize, 44);
  }
  unsafe { set.prods[set.count] = prod;
  set.dots[set.count] = dot; }
  set.count += 1;
}

function newItemSet(): GrammarItemSet {
  unsafe { return GrammarItemSet {
    count: 0,
    prods: alloc(MAX_ITEMS * 4) as i32*,
    dots: alloc(MAX_ITEMS * 4) as i32*,
  }; }
}

function closeItemSet(set: GrammarItemSet, gc: GlrCompiler): void {
  let changed = 1;
  while (changed != 0) {
    changed = 0;
    let curCount = set.count;
    for (let i = 0; i < curCount; i++) {
      unsafe { let pr = (gc.prodsPtr + ((set.prods[i] * sizeof(GrammarProduction)) as usize)) as GrammarProduction;
      let dot = set.dots[i];
      if (dot < pr.rhsLen) {
        let symId = pr.rhs[dot];
        let sym = (gc.symsPtr + ((symId * sizeof(GrammarSymbol)) as usize)) as GrammarSymbol;
        if (sym.isTerm == 0) {
          for (let j = 0; j < gc.prodCount; j++) {
            let pr2 = (gc.prodsPtr + ((j * sizeof(GrammarProduction)) as usize)) as GrammarProduction;
            if (pr2.lhs == symId && itemSetHas(set, j, 0) == 0) {
              itemSetAdd(set, j, 0);
              changed = 1;
            }
          }
        }
      } }
    }
  }
}

function itemSetsEqual(a: GrammarItemSet, b: GrammarItemSet): i32 {
  if (a.count != b.count) return 0;
  for (let i = 0; i < a.count; i++) {
    unsafe { if (itemSetHas(b, a.prods[i], a.dots[i]) == 0) return 0; }
  }
  return 1;
}

function orBitsetWords(dst: i32*, dstOff: i32, src: i32*, srcOff: i32, words: i32): i32 {
  let changed = 0;
  for (let w = 0; w < words; w++) {
    unsafe { let before = dst[dstOff + w];
    let after = before | src[srcOff + w];
    if (after != before) {
      dst[dstOff + w] = after;
      changed = 1;
    } }
  }
  return changed;
}

function enqueueLaItem(
  itemId: i32,
  inQueue: i32*,
  queue: i32*,
  qTailPtr: i32*,
  qCap: i32
): void {
  unsafe { if (inQueue[itemId] != 0) return;
  inQueue[itemId] = 1;
  let tail = qTailPtr[0];
  queue[tail] = itemId;
  tail += 1;
  if (tail == qCap) tail = 0;
  qTailPtr[0] = tail; }
}

export function buildGlrFromRulesEx(
  rulesFirstExpr: usize,
  formatsFirstExpr: usize,
  srcPtr: usize,
  srcLen: i32,
  baseDelta: usize
): usize {
  return buildGlrFromRulesWithConflicts(rulesFirstExpr, formatsFirstExpr, 0, srcPtr, srcLen, baseDelta);
}

export function buildGlrFromRulesWithConflicts(
  rulesFirstExpr: usize,
  formatsFirstExpr: usize,
  conflictsFirstExpr: usize,
  srcPtr: usize,
  srcLen: i32,
  baseDelta: usize
): usize {
  unsafe { let gc = GlrCompiler {
    symsPtr: alloc(MAX_SYMS * sizeof(GrammarSymbol)),
    symCount: 0,
    prodsPtr: alloc(MAX_PRODS * sizeof(GrammarProduction)),
    prodCount: 1,
    lexPtr: new DslLexer(srcPtr, srcLen),
    delta: baseDelta,
    nextHelper: 0,
    nextKwKind: LEX_KW_BASE,
    nextOpKind: LEX_OP_BASE,
    fieldPtrs: alloc(MAX_FIELDS * 2 * sizeof(usize)),
    fieldLens: alloc(MAX_FIELDS * 4) as i32*,
    fieldCount: 0,
    curRuleFlags: 0,
  };

  internSym(gc, "$accept" as usize, 7, 0, 0);
  internSym(gc, "$eof" as usize, 4, 1, LEX_EOF);

  let ht = newHelperInternTable();
  let startSym = -1;
  let cur = relocNodePtr(rulesFirstExpr, 0);
  while (cur != null) {
    let stmt = relocNode(cur, baseDelta);
    if (stmt == null) break;
    if (stmt.kind == NodeKind.Assign && stmt.leftPtr != 0) {
      let lhs = reloc(stmt.leftPtr, baseDelta) as SymbolicNode;
      if (lhs.kind == NodeKind.Ident) {
        let lhsSym = internSym(gc, reloc(lhs.namePtr, baseDelta), lhs.nameLen, 0, 0);
        if (startSym < 0) startSym = lhsSym;
        lowerTopRuleRhs(gc, ht, lhsSym, relocNodePtr(stmt.rightPtr, 0), 0, 0);
      }
    }
    cur = stmt.next;
  }
  if (startSym < 0) return 0;

  let effectiveStart = startSym;
  if (formatsFirstExpr != 0) {
    let dispSym = internSym(gc, "__fmt_dispatch" as u8* as usize, 14, 0, 0);
    addProd1(gc, dispSym, startSym);
    let fCur = relocNodePtr(formatsFirstExpr, 0);
    while (fCur != null) {
      let fs = relocNode(fCur, baseDelta);
      if (fs == null) break;
      if (fs.kind == NodeKind.Assign && fs.leftPtr != 0 && fs.rightPtr != 0) {
        let fLhs = reloc(fs.leftPtr, baseDelta) as SymbolicNode;
        let fRhs = reloc(fs.rightPtr, baseDelta) as SymbolicNode;
        if (fLhs.kind == NodeKind.Ident && fRhs.kind == NodeKind.Ident) {
          let fb = new ByteBuffer(64);
          fb.writeString("__FMT_" as u8*);
          fb.writeBytes(reloc(fLhs.namePtr, baseDelta) as u8*, fLhs.nameLen);
          fb.writeString("__" as u8*);
          let markSym = internTermStr(gc, fb.data as usize, fb.len);
          let tgtSym = internSym(gc, reloc(fRhs.namePtr, baseDelta), fRhs.nameLen, 0, 0);
          addProd2(gc, dispSym, markSym, tgtSym);
        }
      }
      fCur = fs.next;
    }
    effectiveStart = dispSym;
  }

  let p0 = gc.prodsPtr as GrammarProduction;
  p0.lhs = 0;
  p0.rhsLen = 1;
  p0.rhs = alloc(4) as i32*;
  p0.rhs[0] = effectiveStart;
  p0.rhsFieldIds = alloc(4) as i32*;
  p0.rhsFieldIds[0] = 0;
  p0.cstKind = 100;
  p0.prec = 0;
  p0.assoc = 0;
  p0.flags = 0;

  let termSyms = alloc(MAX_SYMS * 4) as i32*;
  let nonTermSyms = alloc(MAX_SYMS * 4) as i32*;
  let symToLocal = alloc(MAX_SYMS * 4) as i32*;
  let numTerms = 0;
  let numNonTerms = 0;

  for (let i = 0; i < gc.symCount; i++) {
    let s = (gc.symsPtr + ((i * sizeof(GrammarSymbol)) as usize)) as GrammarSymbol;
    if (s.isTerm != 0) {
      symToLocal[i] = numTerms;
      termSyms[numTerms] = i;
      numTerms += 1;
    } else {
      symToLocal[i] = numNonTerms;
      nonTermSyms[numNonTerms] = i;
      numNonTerms += 1;
    }
  }

  let statesPtr = alloc(MAX_STATES * 2 * sizeof(usize));
  let stateCount = 1;
  let s0 = newItemSet();
  itemSetAdd(s0, 0, 0);
  closeItemSet(s0, gc);
  (statesPtr as usize*)[0] = s0 as usize;

  let symStride = gc.symCount;
  let gotoTrans = alloc(MAX_STATES * symStride * 4) as i32*;
  for (let i = 0; i < MAX_STATES * symStride; i++) gotoTrans[i] = -1;

  let candSet = newItemSet();
  let stIdx = 0;
  while (stIdx < stateCount) {
    let curSet = (statesPtr as usize*)[stIdx * 2] as GrammarItemSet;
    for (let symId = 1; symId < gc.symCount; symId++) {
      candSet.count = 0;
      for (let it = 0; it < curSet.count; it++) {
        let pId = curSet.prods[it];
        let dot = curSet.dots[it];
        let pr = (gc.prodsPtr + ((pId * sizeof(GrammarProduction)) as usize)) as GrammarProduction;
        if (dot < pr.rhsLen && pr.rhs[dot] == symId) itemSetAdd(candSet, pId, dot + 1);
      }
      if (candSet.count > 0) {
        closeItemSet(candSet, gc);
        let found = -1;
        for (let k = 0; k < stateCount; k++) {
          let ex = (statesPtr as usize*)[k * 2] as GrammarItemSet;
          if (itemSetsEqual(ex, candSet) != 0) { found = k; break; }
        }
        if (found < 0) {
          if (stateCount >= MAX_STATES) {
            lrOverflow("lr-build error: MAX_STATES capacity exceeded\n" as usize, 45);
          }
          found = stateCount;
          let savedSet = GrammarItemSet {
            count: candSet.count,
            prods: alloc(candSet.count * 4) as i32*,
            dots: alloc(candSet.count * 4) as i32*,
          };
          for (let ci = 0; ci < candSet.count; ci++) {
            savedSet.prods[ci] = candSet.prods[ci];
            savedSet.dots[ci] = candSet.dots[ci];
          }
          (statesPtr as usize*)[stateCount * 2] = savedSet as usize;
          stateCount += 1;
        }
        gotoTrans[stIdx * symStride + symId] = found;
      }
    }
    stIdx += 1;
  }

  let tbl = GlrTable {
    numStates: stateCount,
    numTerms: numTerms,
    numNonTerms: numNonTerms,
    actionPtr: alloc(stateCount * numTerms * 4 + 16),
    gotoPtr: alloc(stateCount * numNonTerms * 4 + 16),
    ruleLhsPtr: alloc(gc.prodCount * 4 + 8),
    ruleLenPtr: alloc(gc.prodCount * 4 + 8),
    ruleKindPtr: alloc(gc.prodCount * 4 + 8),
    conflictPtr: alloc(MAX_CONFLICT_ENTRIES * 4),
  };
  let tblPtr = tbl as usize;
  let conflictTop = 1;

  for (let p = 0; p < gc.prodCount; p++) {
    let pr = (gc.prodsPtr + ((p * sizeof(GrammarProduction)) as usize)) as GrammarProduction;
    (tbl.ruleLhsPtr as i32*)[p] = symToLocal[pr.lhs];
    (tbl.ruleLenPtr as i32*)[p] = pr.rhsLen;
    (tbl.ruleKindPtr as i32*)[p] = pr.cstKind;
  }

  let confSpec = parseConflictDeclarations(conflictsFirstExpr, baseDelta);
  let confJson = new ByteBuffer(4096);
  confJson.writeByte('[');
  let confReport = new ByteBuffer(4096);
  let firstConf = 1;
  let shiftReduceCount = 0;
  let reduceReduceCount = 0;
  let declaredConflictCount = 0;
  let undeclaredConflictCount = 0;

  // Compute nullable, FIRST bitsets, and LALR(1) per-item lookaheads
  let laWords = (numTerms + 31) >> 5;
  if (laWords < 1) laWords = 1;
  let nullable = alloc(gc.symCount * 4) as i32*;
  let firstSet = alloc(gc.symCount * laWords * 4) as i32*;
  for (let i = 0; i < numTerms; i++) {
    let sId = termSyms[i];
    firstSet[sId * laWords + (i >> 5)] |= 1 << (i & 31);
  }
  let fChanged = 1;
  while (fChanged != 0) {
    fChanged = 0;
    for (let p = 0; p < gc.prodCount; p++) {
      let pr = (gc.prodsPtr + ((p * sizeof(GrammarProduction)) as usize)) as GrammarProduction;
      let lhs = pr.lhs;
      let allNull = 1;
      for (let r = 0; r < pr.rhsLen; r++) {
        let sym = pr.rhs[r];
        if (orBitsetWords(firstSet, lhs * laWords, firstSet, sym * laWords, laWords) != 0) {
          fChanged = 1;
        }
        if (nullable[sym] == 0) { allNull = 0; break; }
      }
      if (allNull != 0 && nullable[lhs] == 0) { nullable[lhs] = 1; fChanged = 1; }
    }
  }

  // Assign global item indices across all LR(0) states
  let stateItemOff = alloc((stateCount + 1) * 4) as i32*;
  let totalItems = 0;
  for (let s = 0; s < stateCount; s++) {
    stateItemOff[s] = totalItems;
    let curSet = (statesPtr as usize*)[s * 2] as GrammarItemSet;
    totalItems += curSet.count;
  }
  stateItemOff[stateCount] = totalItems;

  // Count productions per LHS to bound the propagation edge graph exactly
  let lhsProdCount = alloc(gc.symCount * 4) as i32*;
  for (let p = 0; p < gc.prodCount; p++) {
    let pr = (gc.prodsPtr + ((p * sizeof(GrammarProduction)) as usize)) as GrammarProduction;
    lhsProdCount[pr.lhs] += 1;
  }

  let maxEdges = 0;
  for (let s = 0; s < stateCount; s++) {
    let curSet = (statesPtr as usize*)[s * 2] as GrammarItemSet;
    for (let it = 0; it < curSet.count; it++) {
      let pId = curSet.prods[it];
      let dot = curSet.dots[it];
      let pr = (gc.prodsPtr + ((pId * sizeof(GrammarProduction)) as usize)) as GrammarProduction;
      if (dot < pr.rhsLen) {
        maxEdges += 1;
        let symId = pr.rhs[dot];
        let sym = (gc.symsPtr + ((symId * sizeof(GrammarSymbol)) as usize)) as GrammarSymbol;
        if (sym.isTerm == 0) {
          let tailNull = 1;
          for (let r = dot + 1; r < pr.rhsLen; r++) {
            if (nullable[pr.rhs[r]] == 0) { tailNull = 0; break; }
          }
          if (tailNull != 0) maxEdges += lhsProdCount[symId];
        }
      }
    }
  }

  let itemLa = alloc(totalItems * laWords * 4) as i32*;
  let headEdge = alloc(totalItems * 4) as i32*;
  let edgeTo = alloc((maxEdges + 1) * 4) as i32*;
  let edgeNext = alloc((maxEdges + 1) * 4) as i32*;
  let edgeCount = 1;

  let qCap = totalItems + 1;
  let queue = alloc(qCap * 4) as i32*;
  let inQueue = alloc(totalItems * 4) as i32*;
  let qHead = 0;
  let qTailArr = alloc(4) as i32*;

  // Seed state 0 augmented start item [$accept -> . effectiveStart] with $eof
  let eofLocal = symToLocal[1];
  let s0Set = (statesPtr as usize*)[0] as GrammarItemSet;
  for (let it = 0; it < s0Set.count; it++) {
    if (s0Set.prods[it] == 0 && s0Set.dots[it] == 0) {
      let g0 = stateItemOff[0] + it;
      itemLa[g0 * laWords + (eofLocal >> 5)] |= 1 << (eofLocal & 31);
      enqueueLaItem(g0, inQueue, queue, qTailArr, qCap);
      break;
    }
  }

  // Build intra-state closure and inter-state GOTO propagation edges, and seed FIRST(beta)
  let dot0Idx = alloc(MAX_ITEMS * 4) as i32*;
  let betaFirst = alloc(laWords * 4) as i32*;
  for (let s = 0; s < stateCount; s++) {
    let curSet = (statesPtr as usize*)[s * 2] as GrammarItemSet;
    let dot0Count = 0;
    for (let j = 0; j < curSet.count; j++) {
      if (curSet.dots[j] == 0) {
        dot0Idx[dot0Count] = j;
        dot0Count += 1;
      }
    }
    for (let it = 0; it < curSet.count; it++) {
      let pId = curSet.prods[it];
      let dot = curSet.dots[it];
      let pr = (gc.prodsPtr + ((pId * sizeof(GrammarProduction)) as usize)) as GrammarProduction;
      if (dot >= pr.rhsLen) continue;
      let srcGlobal = stateItemOff[s] + it;
      let symId = pr.rhs[dot];

      // Inter-state GOTO edge: (s, pId, dot) -> (goto(s, symId), pId, dot + 1)
      let nextState = gotoTrans[s * symStride + symId];
      if (nextState >= 0) {
        let nextSet = (statesPtr as usize*)[nextState * 2] as GrammarItemSet;
        for (let k = 0; k < nextSet.count; k++) {
          if (nextSet.prods[k] == pId && nextSet.dots[k] == dot + 1) {
            let dstGlobal = stateItemOff[nextState] + k;
            edgeTo[edgeCount] = dstGlobal;
            edgeNext[edgeCount] = headEdge[srcGlobal];
            headEdge[srcGlobal] = edgeCount;
            edgeCount += 1;
            break;
          }
        }
      }

      // Intra-state closure edges & spontaneous FIRST(beta) lookaheads
      let sym = (gc.symsPtr + ((symId * sizeof(GrammarSymbol)) as usize)) as GrammarSymbol;
      if (sym.isTerm == 0) {
        for (let w = 0; w < laWords; w++) betaFirst[w] = 0;
        let tailNull = 1;
        let hasBetaFirst = 0;
        for (let r = dot + 1; r < pr.rhsLen; r++) {
          let bSymId = pr.rhs[r];
          for (let w = 0; w < laWords; w++) {
            let fv = firstSet[bSymId * laWords + w];
            if (fv != 0) {
              betaFirst[w] |= fv;
              hasBetaFirst = 1;
            }
          }
          if (nullable[bSymId] == 0) { tailNull = 0; break; }
        }
        for (let di = 0; di < dot0Count; di++) {
          let j = dot0Idx[di];
          let p2 = curSet.prods[j];
          let pr2 = (gc.prodsPtr + ((p2 * sizeof(GrammarProduction)) as usize)) as GrammarProduction;
          if (pr2.lhs == symId) {
            let dstGlobal = stateItemOff[s] + j;
            if (hasBetaFirst != 0) {
              if (orBitsetWords(itemLa, dstGlobal * laWords, betaFirst, 0, laWords) != 0) {
                enqueueLaItem(dstGlobal, inQueue, queue, qTailArr, qCap);
              }
            }
            if (tailNull != 0) {
              edgeTo[edgeCount] = dstGlobal;
              edgeNext[edgeCount] = headEdge[srcGlobal];
              headEdge[srcGlobal] = edgeCount;
              edgeCount += 1;
            }
          }
        }
      }
    }
  }

  // Propagate lookaheads to fixed point via worklist
  while (qHead != qTailArr[0]) {
    let u = queue[qHead];
    qHead += 1;
    if (qHead == qCap) qHead = 0;
    inQueue[u] = 0;
    let uOff = u * laWords;
    let e = headEdge[u];
    while (e != 0) {
      let v = edgeTo[e];
      if (orBitsetWords(itemLa, v * laWords, itemLa, uOff, laWords) != 0) {
        enqueueLaItem(v, inQueue, queue, qTailArr, qCap);
      }
      e = edgeNext[e];
    }
  }

  let acts = alloc(64 * 4) as i32*;
  let redProds = alloc(64 * 4) as i32*;
  let shiftPrecs = alloc(64 * 4) as i32*;
  let shiftAssocs = alloc(64 * 4) as i32*;
  for (let s = 0; s < stateCount; s++) {
    let curSet = (statesPtr as usize*)[s * 2] as GrammarItemSet;
    for (let nt = 0; nt < numNonTerms; nt++) {
      let target = gotoTrans[s * symStride + nonTermSyms[nt]];
      if (target >= 0) (tbl.gotoPtr as i32*)[s * numNonTerms + nt] = target;
    }
    for (let t = 0; t < numTerms; t++) {
      let symId = termSyms[t];
      let actCnt = 0;
      let shiftTarget = gotoTrans[s * symStride + symId];
      let shiftItemCnt = 0;
      if (shiftTarget >= 0) {
        for (let it = 0; it < curSet.count; it++) {
          let pIdS = curSet.prods[it];
          let dotS = curSet.dots[it];
          let prS = (gc.prodsPtr + ((pIdS * sizeof(GrammarProduction)) as usize)) as GrammarProduction;
          if (dotS < prS.rhsLen && prS.rhs[dotS] == symId && shiftItemCnt < 64) {
            shiftPrecs[shiftItemCnt] = prS.prec;
            shiftAssocs[shiftItemCnt] = prS.assoc;
            shiftItemCnt += 1;
          }
        }
      }
      let redCnt = 0;
      let acceptFound = 0;
      for (let it = 0; it < curSet.count; it++) {
        let pId = curSet.prods[it];
        let dotR = curSet.dots[it];
        let pr = (gc.prodsPtr + ((pId * sizeof(GrammarProduction)) as usize)) as GrammarProduction;
        if (dotR == pr.rhsLen) {
          if (pId == 0 && symId == 1) { acceptFound = 1; }
          else if (pId != 0) {
            let gItem = stateItemOff[s] + it;
            if (((itemLa[gItem * laWords + (t >> 5)] >> (t & 31)) & 1) != 0) {
              if (redCnt < 64) { redProds[redCnt] = pId; redCnt += 1; }
            }
          }
        }
      }
      let keepShift = 1 if shiftTarget >= 0 else 0;
      if (acceptFound != 0 && actCnt < 64) { acts[actCnt] = glrAct(GlrAction.Accept, 0); actCnt += 1; }
      for (let ri = 0; ri < redCnt; ri++) {
        let rp = redProds[ri];
        let rpr = (gc.prodsPtr + ((rp * sizeof(GrammarProduction)) as usize)) as GrammarProduction;
        let dropReduce = false;
        let shiftAllowedByThisRed = false;
        if (shiftTarget >= 0 && shiftItemCnt > 0 && rpr.prec > 0 && rpr.assoc != 2) {
          let allShiftResolved = true;
          let allShiftBeatRed = true;
          for (let si = 0; si < shiftItemCnt; si++) {
            let sp = shiftPrecs[si];
            let sa = shiftAssocs[si];
            if (sp <= 0 || sa == 2) {
              allShiftResolved = false;
              allShiftBeatRed = false;
              shiftAllowedByThisRed = true;
              continue;
            }
            if (sp > rpr.prec) {
              shiftAllowedByThisRed = true;
            } else if (sp < rpr.prec) {
              allShiftBeatRed = false;
            } else {
              if (sa == 1 || rpr.assoc == 1) {
                shiftAllowedByThisRed = true;
              } else if (sa == 3 || rpr.assoc == 3) {
                dropReduce = true;
                allShiftBeatRed = false;
              } else {
                allShiftBeatRed = false;
              }
            }
          }
          if (allShiftResolved && allShiftBeatRed) dropReduce = true;
          if (!shiftAllowedByThisRed) keepShift = 0;
        }
        if (!dropReduce && actCnt < 64) {
          acts[actCnt] = glrAct(GlrAction.Reduce, rp);
          actCnt += 1;
        }
      }
      if (keepShift != 0 && actCnt < 64) { acts[actCnt] = glrAct(GlrAction.Shift, shiftTarget); actCnt += 1; }
      // Static R/R precedence resolution: if pure reduce/reduce and all reductions carry
      // non-dynamic explicit prec > 0 with a unique strict maximum, emit that single Reduce.
      if (keepShift == 0 && acceptFound == 0 && actCnt > 1 && redCnt == actCnt) {
        let allHavePrec = true;
        let maxRedPrec = 0;
        let maxRedAct = 0;
        let maxRedCnt = 0;
        for (let a = 0; a < actCnt; a++) {
          let rp = acts[a] & 0xffffff;
          let rpr = (gc.prodsPtr + ((rp * sizeof(GrammarProduction)) as usize)) as GrammarProduction;
          if (rpr.prec <= 0 || rpr.assoc == 2 || rpr.assoc == 3) {
            allHavePrec = false;
            break;
          }
          if (rpr.prec > maxRedPrec) {
            maxRedPrec = rpr.prec;
            maxRedAct = acts[a];
            maxRedCnt = 1;
          } else if (rpr.prec == maxRedPrec) {
            maxRedCnt += 1;
          }
        }
        if (allHavePrec && maxRedCnt == 1) {
          acts[0] = maxRedAct;
          actCnt = 1;
        }
      }
      if (actCnt == 1) {
        (tbl.actionPtr as i32*)[s * numTerms + t] = acts[0];
      } else if (actCnt > 1) {
        if (conflictTop + 1 + actCnt > MAX_CONFLICT_ENTRIES) {
          lrOverflow("lr-build error: conflictPtr capacity exceeded\n" as usize, 46);
        }
        let splitOff = conflictTop;
        (tbl.conflictPtr as i32*)[conflictTop] = actCnt;
        conflictTop += 1;
        for (let a = 0; a < actCnt; a++) {
          (tbl.conflictPtr as i32*)[conflictTop] = acts[a];
          conflictTop += 1;
        }
        (tbl.actionPtr as i32*)[s * numTerms + t] = glrAct(GlrAction.Split, splitOff);
        let isSr = shiftTarget >= 0;
        if (isSr) shiftReduceCount += 1;
        else reduceReduceCount += 1;
        let tSym = (gc.symsPtr + ((symId * sizeof(GrammarSymbol)) as usize)) as GrammarSymbol;
        let isDecl = conflictMatchesSpec(confSpec, gc, s, tSym.namePtr, tSym.nameLen, isSr, acts, actCnt);
        if (isDecl) declaredConflictCount += 1;
        else undeclaredConflictCount += 1;
        if (firstConf == 0) confJson.writeByte(',');
        firstConf = 0;
        confJson.writeString("{\"state\":" as u8*); confJson.writeDecimalI32(s);
        confJson.writeString(",\"term\":" as u8*); bufJsonStr(confJson, tSym.namePtr as u8*, tSym.nameLen);
        confJson.writeString(",\"kind\":" as u8*);
        if (isSr) confJson.writeString("\"shift/reduce\"" as u8*);
        else confJson.writeString("\"reduce/reduce\"" as u8*);
        confJson.writeString(",\"declared\":" as u8*);
        if (isDecl) confJson.writeString("true" as u8*);
        else confJson.writeString("false" as u8*);
        confJson.writeString(",\"lhs\":[" as u8*);
        let firstLhs = true;
        for (let a = 0; a < actCnt; a++) {
          if (((acts[a] >> 24) & 0xff) != GlrAction.Reduce) continue;
          let rp = acts[a] & 0xffffff;
          let rpr = (gc.prodsPtr + (rp as usize) * (sizeof(GrammarProduction) as usize)) as GrammarProduction;
          let lhsSym = (gc.symsPtr + (rpr.lhs as usize) * (sizeof(GrammarSymbol) as usize)) as GrammarSymbol;
          if (!firstLhs) confJson.writeByte(',');
          firstLhs = false;
          bufJsonStr(confJson, lhsSym.namePtr as u8*, lhsSym.nameLen);
        }
        confJson.writeString("]}" as u8*);
        confReport.writeString("  [" as u8*);
        if (isDecl) confReport.writeString("declared" as u8*);
        else confReport.writeString("UNDECLARED" as u8*);
        confReport.writeString("] state " as u8*);
        confReport.writeDecimalI32(s);
        if (isSr) confReport.writeString(" shift/reduce on '" as u8*);
        else confReport.writeString(" reduce/reduce on '" as u8*);
        confReport.writeBytes(tSym.namePtr as u8*, tSym.nameLen);
        confReport.writeString("' (reduce:" as u8*);
        for (let a = 0; a < actCnt; a++) {
          if (((acts[a] >> 24) & 0xff) != GlrAction.Reduce) continue;
          let rp = acts[a] & 0xffffff;
          let rpr = (gc.prodsPtr + (rp as usize) * (sizeof(GrammarProduction) as usize)) as GrammarProduction;
          let lhsSym = (gc.symsPtr + (rpr.lhs as usize) * (sizeof(GrammarSymbol) as usize)) as GrammarSymbol;
          confReport.writeByte(' ');
          confReport.writeBytes(lhsSym.namePtr as u8*, lhsSym.nameLen);
        }
        confReport.writeString(")\n" as u8*);
      }
    }
  }
  confJson.writeByte(']');

  let budgetExceeded = 0;
  if (confSpec.hasBudget != 0) {
    if (shiftReduceCount > confSpec.maxSr || reduceReduceCount > confSpec.maxRr) {
      budgetExceeded = 1;
    }
  }

  let termMapPtr = alloc(numTerms * 4 + 8);
  for (let t = 0; t < numTerms; t++) {
    let s = (gc.symsPtr + ((termSyms[t] * sizeof(GrammarSymbol)) as usize)) as GrammarSymbol;
    (termMapPtr as i32*)[t] = s.tokKind;
  }

  let resPtr = alloc(sizeof(GlrBuildResult) as usize);
  let res = resPtr as GlrBuildResult;
  res.gcPtr = gc as usize;
  res.tblPtr = tblPtr;
  res.stateCount = stateCount;
  res.numTerms = numTerms;
  res.numNonTerms = numNonTerms;
  res.conflictTop = conflictTop;
  res.confJson = confJson as usize;
  res.termMapPtr = termMapPtr;
  res.shiftReduceCount = shiftReduceCount;
  res.reduceReduceCount = reduceReduceCount;
  res.declaredConflictCount = declaredConflictCount;
  res.undeclaredConflictCount = undeclaredConflictCount;
  res.hasConflictBudget = confSpec.hasBudget;
  res.conflictBudgetExceeded = budgetExceeded;
  res.conflictReportPtr = confReport as usize;
  return resPtr; }
}
