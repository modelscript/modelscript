// SPDX-License-Identifier: AGPL-3.0-or-later
// Track A: Compile `meta language { rules { ... } }` SymNodes into LR(0)/GLR parse tables & run glrParse().
import { alloc, arenaInit, host_eprint, host_print } from "../stage0/arena";
import { NK_ASSIGN, NK_CALL, NK_EXPR_STMT, NK_IDENT, NK_INT, NK_STR } from "../stage0/ast";
import { Buf, bufByte, bufBytes, bufI32, bufLen, bufNew, bufStr, bufU32 } from "../src/buf";
import {
  dslAddKeyword,
  dslAddKeywordLang,
  dslLangTagToMask,
  dslAddOp,
  dslNewLexer,
  dslTokAt,
  dslTokenize,
  DslTok,
  LEX_EOF,
  LEX_FLOAT,
  LEX_IDENT,
  LEX_INT,
  LEX_KW_BASE,
  LEX_OP_BASE,
  LEX_STR,
} from "./automata";
import {
  ACT_ACCEPT,
  ACT_REDUCE,
  ACT_SHIFT,
  ACT_SPLIT,
  glrAct,
  glrParse,
  GlrTable,
} from "./glr-runtime";
import { CST_ERROR, CstNode, cstNewArena, cstNodePtr } from "./linear-cst";
import { reloc, SymBlockHeader, symLitEq, SymNode, symStrEq } from "./sym";
import { glrSerializeTablesBlob } from "./tables-blob";

const MAX_SYMS: i32 = 1024;
const MAX_PRODS: i32 = 1536;
const MAX_RHS: i32 = 16;
const MAX_STATES: i32 = 2048;
const MAX_ITEMS: i32 = 512;

struct GSym {
  namePtr: usize;
  nameLen: i32;
  isTerm: i32;
  tokKind: i32;
}

struct GProd {
  lhs: i32;
  rhsLen: i32;
  rhs: ptr<i32>;
  cstKind: i32;
  prec: i32;
  assoc: i32;
}

struct GItemSet {
  count: i32;
  prods: ptr<i32>;
  dots: ptr<i32>;
}

struct GlrComp {
  symsPtr: usize;
  symCount: i32;
  prodsPtr: usize;
  prodCount: i32;
  lexPtr: usize;
  delta: usize;
  nextHelper: i32;
  nextKwKind: i32;
  nextOpKind: i32;
}

struct GlrBuildResult {
  gcPtr: usize;
  tblPtr: usize;
  stateCount: i32;
  numTerms: i32;
  numNonTerms: i32;
  conflictTop: i32;
  confJson: usize;
  termMapPtr: usize;
}

function bufJsonStr(b: usize, p: ptr<u8>, len: i32): void {
  bufByte(b, 34);
  for (let i: i32 = 0; i < len; i++) {
    let c: i32 = p[i] as i32;
    if (c == 34 || c == 92) { bufByte(b, 92); bufByte(b, c); }
    else if (c == 10) { bufByte(b, 92); bufByte(b, 110); }
    else if (c >= 32) { bufByte(b, c); }
  }
  bufByte(b, 34);
}

@unsafe
function isKeywordStr(ptr: usize, len: i32): bool {
  if (len <= 0) return false;
  let c: i32 = load<u8>(ptr) as i32;
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c == 95;
}

function internSym(gc: GlrComp, ptr: usize, len: i32, isTerm: i32, tokKind: i32): i32 {
  for (let i: i32 = 0; i < gc.symCount; i++) {
    let s: GSym = changetype<GSym>(gc.symsPtr + ((i * sizeof(GSym)) as usize));
    if (symStrEq(s.namePtr, s.nameLen, ptr, len) && s.isTerm == isTerm) return i;
  }
  if (gc.symCount >= MAX_SYMS) return 0;
  let idx: i32 = gc.symCount;
  gc.symCount += 1;
  let s: GSym = changetype<GSym>(gc.symsPtr + ((idx * sizeof(GSym)) as usize));
  s.namePtr = ptr;
  s.nameLen = len;
  s.isTerm = isTerm;
  s.tokKind = tokKind;
  return idx;
}

@unsafe
function internTermStr(gc: GlrComp, namePtr: usize, nameLen: i32): i32 {
  for (let i: i32 = 0; i < gc.symCount; i++) {
    let s: GSym = changetype<GSym>(gc.symsPtr + ((i * sizeof(GSym)) as usize));
    if (s.isTerm != 0 && symStrEq(s.namePtr, s.nameLen, namePtr, nameLen)) return i;
  }
  if (nameLen == 1) {
    let ch: i32 = load<u8>(namePtr) as i32;
    return internSym(gc, namePtr, nameLen, 1, 1000 + ch);
  }
  if (isKeywordStr(namePtr, nameLen)) {
    let kwKind: i32 = gc.nextKwKind;
    gc.nextKwKind += 1;
    dslAddKeyword(gc.lexPtr, namePtr, nameLen, kwKind);
    return internSym(gc, namePtr, nameLen, 1, kwKind);
  }
  let opKind: i32 = gc.nextOpKind;
  gc.nextOpKind += 1;
  dslAddOp(gc.lexPtr, namePtr, nameLen, opKind);
  return internSym(gc, namePtr, nameLen, 1, opKind);
}

function newHelperNonTerm(gc: GlrComp): i32 {
  let hb: usize = bufNew(16);
  bufStr(hb, "__h");
  bufI32(hb, gc.nextHelper);
  gc.nextHelper += 1;
  return internSym(gc, changetype<Buf>(hb).data as usize, bufLen(hb), 0, 0);
}

function addProd(gc: GlrComp, lhs: i32, rhs: ptr<i32>, rhsLen: i32, cstKind: i32, prec: i32, assoc: i32): void {
  if (gc.prodCount >= MAX_PRODS) return;
  let p: GProd = changetype<GProd>(gc.prodsPtr + ((gc.prodCount * sizeof(GProd)) as usize));
  p.lhs = lhs;
  p.rhsLen = rhsLen;
  p.rhs = alloc(MAX_RHS * 4) as ptr<i32>;
  for (let i: i32 = 0; i < rhsLen; i++) p.rhs[i] = rhs[i];
  p.cstKind = cstKind;
  p.prec = prec;
  p.assoc = assoc;
  gc.prodCount += 1;
}

@unsafe
function lowerSymToBnf(gc: GlrComp, rawNodePtr: usize, precLevel: i32, assocLevel: i32): i32 {
  if (rawNodePtr == 0) {
    let h: i32 = newHelperNonTerm(gc);
    let r: ptr<i32> = alloc(4) as ptr<i32>;
    addProd(gc, h, r, 0, 100 + h, precLevel, assocLevel);
    return h;
  }
  let nodePtr: usize = reloc(rawNodePtr, gc.delta);
  let n: SymNode = changetype<SymNode>(nodePtr);
  let k: i32 = n.kind;
  let namePtr: usize = reloc(n.namePtr, gc.delta);

  if (k == NK_STR) return internTermStr(gc, namePtr, n.nameLen);
  if (k == NK_IDENT) {
    if (symLitEq(namePtr, n.nameLen, "ident")) return internSym(gc, namePtr, n.nameLen, 1, LEX_IDENT);
    if (symLitEq(namePtr, n.nameLen, "int_lit")) return internSym(gc, namePtr, n.nameLen, 1, LEX_INT);
    if (symLitEq(namePtr, n.nameLen, "float_lit")) return internSym(gc, namePtr, n.nameLen, 1, LEX_FLOAT);
    if (symLitEq(namePtr, n.nameLen, "str_lit")) return internSym(gc, namePtr, n.nameLen, 1, LEX_STR);
    if (symLitEq(namePtr, n.nameLen, "eof")) return 1;
    if (symLitEq(namePtr, n.nameLen, "blank")) {
      let hb: i32 = newHelperNonTerm(gc);
      let rb: ptr<i32> = alloc(4) as ptr<i32>;
      addProd(gc, hb, rb, 0, 100 + hb, precLevel, assocLevel);
      return hb;
    }
    return internSym(gc, namePtr, n.nameLen, 0, 0);
  }
  if (k == NK_CALL) {
    if (symLitEq(namePtr, n.nameLen, "seq")) {
      let hs: i32 = newHelperNonTerm(gc);
      let rhs: ptr<i32> = alloc(MAX_RHS * 4) as ptr<i32>;
      let len: i32 = 0;
      let a: usize = n.leftPtr;
      while (a != 0 && len < MAX_RHS) {
        rhs[len] = lowerSymToBnf(gc, a, 0, 0);
        len += 1;
        a = changetype<SymNode>(reloc(a, gc.delta)).nextPtr;
      }
      addProd(gc, hs, rhs, len, 100 + hs, precLevel, assocLevel);
      return hs;
    }
    if (symLitEq(namePtr, n.nameLen, "choice")) {
      let hc: i32 = newHelperNonTerm(gc);
      let a: usize = n.leftPtr;
      while (a != 0) {
        let sym: i32 = lowerSymToBnf(gc, a, precLevel, assocLevel);
        let rhs: ptr<i32> = alloc(4) as ptr<i32>;
        rhs[0] = sym;
        addProd(gc, hc, rhs, 1, 100 + hc, precLevel, assocLevel);
        a = changetype<SymNode>(reloc(a, gc.delta)).nextPtr;
      }
      return hc;
    }
    if (symLitEq(namePtr, n.nameLen, "optional")) {
      let ho: i32 = newHelperNonTerm(gc);
      let sym: i32 = lowerSymToBnf(gc, n.leftPtr, 0, 0);
      let r1: ptr<i32> = alloc(4) as ptr<i32>;
      r1[0] = sym;
      addProd(gc, ho, r1, 1, 100 + ho, precLevel, assocLevel);
      addProd(gc, ho, r1, 0, 100 + ho, precLevel, assocLevel);
      return ho;
    }
    if (symLitEq(namePtr, n.nameLen, "repeat")) {
      let hr: i32 = newHelperNonTerm(gc);
      let sym: i32 = lowerSymToBnf(gc, n.leftPtr, 0, 0);
      let r1: ptr<i32> = alloc(8) as ptr<i32>;
      r1[0] = hr; r1[1] = sym;
      addProd(gc, hr, r1, 2, 100 + hr, precLevel, assocLevel);
      addProd(gc, hr, r1, 0, 100 + hr, precLevel, assocLevel);
      return hr;
    }
    if (symLitEq(namePtr, n.nameLen, "repeat1")) {
      let hp: i32 = newHelperNonTerm(gc);
      let sym: i32 = lowerSymToBnf(gc, n.leftPtr, 0, 0);
      let r1: ptr<i32> = alloc(8) as ptr<i32>;
      r1[0] = hp; r1[1] = sym;
      addProd(gc, hp, r1, 2, 100 + hp, precLevel, assocLevel);
      let r0: ptr<i32> = alloc(4) as ptr<i32>;
      r0[0] = sym;
      addProd(gc, hp, r0, 1, 100 + hp, precLevel, assocLevel);
      return hp;
    }
    if (
      symLitEq(namePtr, n.nameLen, "prec") ||
      symLitEq(namePtr, n.nameLen, "prec_left") ||
      symLitEq(namePtr, n.nameLen, "prec_right") ||
      symLitEq(namePtr, n.nameLen, "prec_dynamic")
    ) {
      let a1: usize = n.leftPtr;
      let a2: usize = a1 != 0 ? changetype<SymNode>(reloc(a1, gc.delta)).nextPtr : 0;
      let pv: i32 = a1 != 0 ? changetype<SymNode>(reloc(a1, gc.delta)).intVal : precLevel;
      let av: i32 = 0;
      if (symLitEq(namePtr, n.nameLen, "prec_right")) av = 1;
      else if (symLitEq(namePtr, n.nameLen, "prec_dynamic")) av = 2;
      return lowerSymToBnf(gc, a2, pv > 0 ? pv : 1, av);
    }
    if (symLitEq(namePtr, n.nameLen, "field") || symLitEq(namePtr, n.nameLen, "semanticToken")) {
      let a1: usize = n.leftPtr;
      let a2: usize = a1 != 0 ? changetype<SymNode>(reloc(a1, gc.delta)).nextPtr : 0;
      return lowerSymToBnf(gc, a2, precLevel, assocLevel);
    }
    if (symLitEq(namePtr, n.nameLen, "token")) return lowerSymToBnf(gc, n.leftPtr, precLevel, assocLevel);
    if (symLitEq(namePtr, n.nameLen, "tok") && n.leftPtr != 0) {
      let tkArg: SymNode = changetype<SymNode>(reloc(n.leftPtr, gc.delta));
      let tid: i32 = tkArg.intVal;
      let hb: usize = bufNew(16);
      bufStr(hb, "__tok");
      bufI32(hb, tid);
      return internSym(gc, changetype<Buf>(hb).data as usize, bufLen(hb), 1, tid);
    }
  }
  return 1;
}

@unsafe
function lowerTopRuleRhs(gc: GlrComp, lhsSym: i32, rawNodePtr: usize, precLevel: i32, assocLevel: i32): void {
  let nodePtr: usize = reloc(rawNodePtr, gc.delta);
  let n: SymNode = changetype<SymNode>(nodePtr);
  let namePtr: usize = reloc(n.namePtr, gc.delta);
  if (n.kind == NK_CALL && symLitEq(namePtr, n.nameLen, "choice")) {
    let a: usize = n.leftPtr;
    while (a != 0) {
      lowerTopRuleRhs(gc, lhsSym, a, precLevel, assocLevel);
      a = changetype<SymNode>(reloc(a, gc.delta)).nextPtr;
    }
    return;
  }
  if (n.kind == NK_CALL && (symLitEq(namePtr, n.nameLen, "prec") || symLitEq(namePtr, n.nameLen, "prec_left") || symLitEq(namePtr, n.nameLen, "prec_right"))) {
    let a1: usize = n.leftPtr;
    let a2: usize = a1 != 0 ? changetype<SymNode>(reloc(a1, gc.delta)).nextPtr : 0;
    let pv: i32 = a1 != 0 ? changetype<SymNode>(reloc(a1, gc.delta)).intVal : precLevel;
    let av: i32 = symLitEq(namePtr, n.nameLen, "prec_right") ? 1 : 0;
    lowerTopRuleRhs(gc, lhsSym, a2, pv > 0 ? pv : 1, av);
    return;
  }
  if (n.kind == NK_CALL && symLitEq(namePtr, n.nameLen, "seq")) {
    let rhs: ptr<i32> = alloc(MAX_RHS * 4) as ptr<i32>;
    let len: i32 = 0;
    let a: usize = n.leftPtr;
    while (a != 0 && len < MAX_RHS) {
      rhs[len] = lowerSymToBnf(gc, a, 0, 0);
      len += 1;
      a = changetype<SymNode>(reloc(a, gc.delta)).nextPtr;
    }
    addProd(gc, lhsSym, rhs, len, 100 + lhsSym, precLevel, assocLevel);
    return;
  }
  let sym: i32 = lowerSymToBnf(gc, rawNodePtr, 0, 0);
  let rhs: ptr<i32> = alloc(4) as ptr<i32>;
  rhs[0] = sym;
  addProd(gc, lhsSym, rhs, 1, 100 + lhsSym, precLevel, assocLevel);
}

function itemSetHas(set: GItemSet, prod: i32, dot: i32): i32 {
  for (let i: i32 = 0; i < set.count; i++) {
    if (set.prods[i] == prod && set.dots[i] == dot) return 1;
  }
  return 0;
}

function itemSetAdd(set: GItemSet, prod: i32, dot: i32): void {
  if (itemSetHas(set, prod, dot) != 0 || set.count >= MAX_ITEMS) return;
  set.prods[set.count] = prod;
  set.dots[set.count] = dot;
  set.count += 1;
}

function newItemSet(): GItemSet {
  let s: GItemSet = changetype<GItemSet>(alloc(sizeof(GItemSet)));
  s.count = 0;
  s.prods = alloc(MAX_ITEMS * 4) as ptr<i32>;
  s.dots = alloc(MAX_ITEMS * 4) as ptr<i32>;
  return s;
}

function closeItemSet(set: GItemSet, gc: GlrComp): void {
  let changed: i32 = 1;
  while (changed != 0) {
    changed = 0;
    let curCount: i32 = set.count;
    for (let i: i32 = 0; i < curCount; i++) {
      let pr: GProd = changetype<GProd>(gc.prodsPtr + ((set.prods[i] * sizeof(GProd)) as usize));
      let dot: i32 = set.dots[i];
      if (dot < pr.rhsLen) {
        let symId: i32 = pr.rhs[dot];
        let sym: GSym = changetype<GSym>(gc.symsPtr + ((symId * sizeof(GSym)) as usize));
        if (sym.isTerm == 0) {
          for (let j: i32 = 0; j < gc.prodCount; j++) {
            let pr2: GProd = changetype<GProd>(gc.prodsPtr + ((j * sizeof(GProd)) as usize));
            if (pr2.lhs == symId && itemSetHas(set, j, 0) == 0) {
              itemSetAdd(set, j, 0);
              changed = 1;
            }
          }
        }
      }
    }
  }
}

function itemSetsEqual(a: GItemSet, b: GItemSet): i32 {
  if (a.count != b.count) return 0;
  for (let i: i32 = 0; i < a.count; i++) {
    if (itemSetHas(b, a.prods[i], a.dots[i]) == 0) return 0;
  }
  return 1;
}

@unsafe
function lineColAt(srcPtr: usize, offset: i32, outLine: ptr<i32>, outCol: ptr<i32>): void {
  let ln: i32 = 1;
  let cl: i32 = 1;
  for (let i: i32 = 0; i < offset; i++) {
    if ((load<u8>(srcPtr + (i as usize)) as i32) == 10) { ln += 1; cl = 1; }
    else cl += 1;
  }
  outLine[0] = ln;
  outCol[0] = cl;
}

@unsafe
function collectErrs(out: usize, arenaPtr: usize, nodeIdx: i32, srcPtr: usize, firstPtr: ptr<i32>, depth: i32): void {
  if (depth > 48 || nodeIdx < 0) return;
  let n: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, nodeIdx));
  if (n.kind == CST_ERROR) {
    let lcAddr: usize = alloc(16);
    let lc: ptr<i32> = lcAddr as ptr<i32>;
    let sOff: i32 = n.start >= 0 ? n.start : 0;
    let eOff: i32 = n.end > sOff ? n.end : sOff + 1;
    lineColAt(srcPtr, sOff, lc, (lcAddr + 4) as ptr<i32>);
    lineColAt(srcPtr, eOff, (lcAddr + 8) as ptr<i32>, (lcAddr + 12) as ptr<i32>);
    if (firstPtr[0] == 0) bufByte(out, 44);
    firstPtr[0] = 0;
    bufStr(out, "{\"line\":"); bufI32(out, lc[0]);
    bufStr(out, ",\"col\":"); bufI32(out, lc[1]);
    bufStr(out, ",\"endLine\":"); bufI32(out, lc[2]);
    bufStr(out, ",\"endCol\":"); bufI32(out, lc[3]);
    bufStr(out, ",\"message\":\"Syntax error near token\"}");

    let eb: usize = bufNew(128);
    bufI32(eb, lc[0]); bufByte(eb, 58); bufI32(eb, lc[1]);
    bufByte(eb, 45);
    bufI32(eb, lc[2]); bufByte(eb, 58); bufI32(eb, lc[3]);
    bufStr(eb, ": error: Syntax error near token\n");
    host_eprint(changetype<Buf>(eb).data as usize, bufLen(eb));
  }
  let ch: i32 = n.firstChild;
  while (ch >= 0) {
    collectErrs(out, arenaPtr, ch, srcPtr, firstPtr, depth + 1);
    ch = changetype<CstNode>(cstNodePtr(arenaPtr, ch)).nextSibling;
  }
}

@unsafe
function emitCstJson(out: usize, arenaPtr: usize, nodeIdx: i32, srcPtr: usize, gc: GlrComp, depth: i32): void {
  if (depth > 48 || nodeIdx < 0) { bufStr(out, "null"); return; }
  let n: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, nodeIdx));
  bufStr(out, "{\"kind\":"); bufI32(out, n.kind);
  bufStr(out, ",\"isError\":"); bufStr(out, n.kind == CST_ERROR ? "true" : "false");
  if (n.firstChild < 0 && n.end >= n.start) {
    let lcAddr: usize = alloc(8);
    let lc: ptr<i32> = lcAddr as ptr<i32>;
    lineColAt(srcPtr, n.start, lc, (lcAddr + 4) as ptr<i32>);
    bufStr(out, ",\"text\":"); bufJsonStr(out, (srcPtr + (n.start as usize)) as ptr<u8>, n.end - n.start);
    bufStr(out, ",\"line\":"); bufI32(out, lc[0]);
    bufStr(out, ",\"col\":"); bufI32(out, lc[1]);
  } else if (n.kind >= 100 && n.kind - 100 < gc.symCount) {
    let sym: GSym = changetype<GSym>(gc.symsPtr + (((n.kind - 100) * sizeof(GSym)) as usize));
    bufStr(out, ",\"rule\":"); bufJsonStr(out, sym.namePtr as ptr<u8>, sym.nameLen);
  }
  bufStr(out, ",\"children\":[");
  let ch: i32 = n.firstChild;
  let firstCh: i32 = 1;
  while (ch >= 0) {
    if (firstCh == 0) bufByte(out, 44);
    firstCh = 0;
    emitCstJson(out, arenaPtr, ch, srcPtr, gc, depth + 1);
    ch = changetype<CstNode>(cstNodePtr(arenaPtr, ch)).nextSibling;
  }
  bufStr(out, "]}");
}

@unsafe
function buildGlrFromRules(
  rulesFirstExpr: usize,
  srcPtr: usize,
  srcLen: i32,
  baseDelta: usize
): usize {
  let gc: GlrComp = changetype<GlrComp>(alloc(sizeof(GlrComp)));
  gc.symsPtr = alloc(MAX_SYMS * sizeof(GSym));
  gc.symCount = 0;
  gc.prodsPtr = alloc(MAX_PRODS * sizeof(GProd));
  gc.prodCount = 1;
  gc.lexPtr = dslNewLexer(srcPtr, srcLen);
  gc.delta = baseDelta;
  gc.nextHelper = 0;
  gc.nextKwKind = LEX_KW_BASE;
  gc.nextOpKind = LEX_OP_BASE;

  internSym(gc, "$accept" as usize, 7, 0, 0);
  internSym(gc, "$eof" as usize, 4, 1, LEX_EOF);

  let startSym: i32 = -1;
  let cur: usize = rulesFirstExpr;
  while (cur != 0) {
    let stmt: SymNode = changetype<SymNode>(reloc(cur, baseDelta));
    if (stmt.kind == NK_ASSIGN && stmt.leftPtr != 0) {
      let lhs: SymNode = changetype<SymNode>(reloc(stmt.leftPtr, baseDelta));
      if (lhs.kind == NK_IDENT) {
        let lhsSym: i32 = internSym(gc, reloc(lhs.namePtr, baseDelta), lhs.nameLen, 0, 0);
        if (startSym < 0) startSym = lhsSym;
        lowerTopRuleRhs(gc, lhsSym, stmt.rightPtr, 0, 0);
      }
    }
    cur = stmt.nextPtr;
  }
  if (startSym < 0) return 0;

  let p0: GProd = changetype<GProd>(gc.prodsPtr);
  p0.lhs = 0;
  p0.rhsLen = 1;
  p0.rhs = alloc(4) as ptr<i32>;
  p0.rhs[0] = startSym;
  p0.cstKind = 100;
  p0.prec = 0;
  p0.assoc = 0;

  let termSyms: ptr<i32> = alloc(MAX_SYMS * 4) as ptr<i32>;
  let nonTermSyms: ptr<i32> = alloc(MAX_SYMS * 4) as ptr<i32>;
  let symToLocal: ptr<i32> = alloc(MAX_SYMS * 4) as ptr<i32>;
  let numTerms: i32 = 0;
  let numNonTerms: i32 = 0;

  for (let i: i32 = 0; i < gc.symCount; i++) {
    let s: GSym = changetype<GSym>(gc.symsPtr + ((i * sizeof(GSym)) as usize));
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

  let statesPtr: usize = alloc(MAX_STATES * 8);
  let stateCount: i32 = 1;
  let s0: GItemSet = newItemSet();
  itemSetAdd(s0, 0, 0);
  closeItemSet(s0, gc);
  store<usize>(statesPtr, s0 as usize);

  let gotoTrans: ptr<i32> = alloc(MAX_STATES * MAX_SYMS * 4) as ptr<i32>;
  for (let i: i32 = 0; i < MAX_STATES * MAX_SYMS; i++) gotoTrans[i] = -1;

  let stIdx: i32 = 0;
  while (stIdx < stateCount) {
    let curSet: GItemSet = changetype<GItemSet>(load<usize>(statesPtr + ((stIdx * 8) as usize)));
    for (let symId: i32 = 1; symId < gc.symCount; symId++) {
      let nextSet: GItemSet = newItemSet();
      for (let it: i32 = 0; it < curSet.count; it++) {
        let pId: i32 = load<i32>((curSet.prods as usize) + ((it * 4) as usize));
        let dot: i32 = load<i32>((curSet.dots as usize) + ((it * 4) as usize));
        let pr: GProd = changetype<GProd>(gc.prodsPtr + ((pId * sizeof(GProd)) as usize));
        if (dot < pr.rhsLen && load<i32>((pr.rhs as usize) + ((dot * 4) as usize)) == symId) itemSetAdd(nextSet, pId, dot + 1);
      }
      if (nextSet.count > 0) {
        closeItemSet(nextSet, gc);
        let found: i32 = -1;
        for (let k: i32 = 0; k < stateCount; k++) {
          let ex: GItemSet = changetype<GItemSet>(load<usize>(statesPtr + ((k * 8) as usize)));
          if (itemSetsEqual(ex, nextSet) != 0) { found = k; break; }
        }
        if (found < 0 && stateCount < MAX_STATES) {
          found = stateCount;
          store<usize>(statesPtr + ((stateCount * 8) as usize), nextSet as usize);
          stateCount += 1;
        }
        gotoTrans[stIdx * MAX_SYMS + symId] = found;
      }
    }
    stIdx += 1;
  }

  let tblPtr: usize = alloc(sizeof(GlrTable));
  let tbl: GlrTable = changetype<GlrTable>(tblPtr);
  tbl.numStates = stateCount;
  tbl.numTerms = numTerms;
  tbl.numNonTerms = numNonTerms;
  tbl.actionPtr = alloc(stateCount * numTerms * 4 + 16);
  tbl.gotoPtr = alloc(stateCount * numNonTerms * 4 + 16);
  tbl.ruleLhsPtr = alloc(gc.prodCount * 4 + 8);
  tbl.ruleLenPtr = alloc(gc.prodCount * 4 + 8);
  tbl.ruleKindPtr = alloc(gc.prodCount * 4 + 8);
  tbl.conflictPtr = alloc(65536);
  let conflictTop: i32 = 1;

  for (let p: i32 = 0; p < gc.prodCount; p++) {
    let pr: GProd = changetype<GProd>(gc.prodsPtr + ((p * sizeof(GProd)) as usize));
    store<i32>(tbl.ruleLhsPtr + ((p * 4) as usize), symToLocal[pr.lhs]);
    store<i32>(tbl.ruleLenPtr + ((p * 4) as usize), pr.rhsLen);
    store<i32>(tbl.ruleKindPtr + ((p * 4) as usize), pr.cstKind);
  }

  let confJson: usize = bufNew(4096);
  bufByte(confJson, 91);
  let firstConf: i32 = 1;

  // Compute nullable, FIRST, and FOLLOW bitsets (16 x 32-bit words = 512 terminals)
  let nullable: ptr<i32> = alloc(MAX_SYMS * 4) as ptr<i32>;
  let firstSet: ptr<i32> = alloc(MAX_SYMS * 64) as ptr<i32>;
  let followSet: ptr<i32> = alloc(MAX_SYMS * 64) as ptr<i32>;
  for (let i: i32 = 0; i < numTerms; i++) {
    let sId: i32 = termSyms[i];
    firstSet[sId * 16 + (i >> 5)] |= 1 << (i & 31);
  }
  let fChanged: i32 = 1;
  while (fChanged != 0) {
    fChanged = 0;
    for (let p: i32 = 0; p < gc.prodCount; p++) {
      let pr: GProd = changetype<GProd>(gc.prodsPtr + ((p * sizeof(GProd)) as usize));
      let lhs: i32 = pr.lhs;
      let allNull: i32 = 1;
      for (let r: i32 = 0; r < pr.rhsLen; r++) {
        let sym: i32 = pr.rhs[r];
        for (let w: i32 = 0; w < 16; w++) {
          let before: i32 = firstSet[lhs * 16 + w];
          let after: i32 = before | firstSet[sym * 16 + w];
          if (after != before) { firstSet[lhs * 16 + w] = after; fChanged = 1; }
        }
        if (nullable[sym] == 0) { allNull = 0; break; }
      }
      if (allNull != 0 && nullable[lhs] == 0) { nullable[lhs] = 1; fChanged = 1; }
    }
  }
  let eofLocal: i32 = symToLocal[1];
  followSet[0 * 16 + (eofLocal >> 5)] |= 1 << (eofLocal & 31);
  followSet[startSym * 16 + (eofLocal >> 5)] |= 1 << (eofLocal & 31);
  fChanged = 1;
  while (fChanged != 0) {
    fChanged = 0;
    for (let p: i32 = 0; p < gc.prodCount; p++) {
      let pr: GProd = changetype<GProd>(gc.prodsPtr + ((p * sizeof(GProd)) as usize));
      let lhs: i32 = pr.lhs;
      for (let i: i32 = 0; i < pr.rhsLen; i++) {
        let B: i32 = pr.rhs[i];
        let bSym: GSym = changetype<GSym>(gc.symsPtr + ((B * sizeof(GSym)) as usize));
        if (bSym.isTerm != 0) continue;
        let tailNull: i32 = 1;
        for (let j: i32 = i + 1; j < pr.rhsLen; j++) {
          let sym: i32 = pr.rhs[j];
          for (let w: i32 = 0; w < 16; w++) {
            let before: i32 = followSet[B * 16 + w];
            let after: i32 = before | firstSet[sym * 16 + w];
            if (after != before) { followSet[B * 16 + w] = after; fChanged = 1; }
          }
          if (nullable[sym] == 0) { tailNull = 0; break; }
        }
        if (tailNull != 0) {
          for (let w: i32 = 0; w < 16; w++) {
            let before: i32 = followSet[B * 16 + w];
            let after: i32 = before | followSet[lhs * 16 + w];
            if (after != before) { followSet[B * 16 + w] = after; fChanged = 1; }
          }
        }
      }
    }
  }

  for (let s: i32 = 0; s < stateCount; s++) {
    let curSet: GItemSet = changetype<GItemSet>(load<usize>(statesPtr + ((s * 8) as usize)));
    for (let nt: i32 = 0; nt < numNonTerms; nt++) {
      let target: i32 = gotoTrans[s * MAX_SYMS + nonTermSyms[nt]];
      if (target >= 0) store<i32>(tbl.gotoPtr + (((s * numNonTerms + nt) * 4) as usize), target);
    }
    for (let t: i32 = 0; t < numTerms; t++) {
      let symId: i32 = termSyms[t];
      let acts: ptr<i32> = alloc(16 * 4) as ptr<i32>;
      let actCnt: i32 = 0;
      let shiftTarget: i32 = gotoTrans[s * MAX_SYMS + symId];
      let maxShiftPrec: i32 = 0;
      if (shiftTarget >= 0) {
        for (let it: i32 = 0; it < curSet.count; it++) {
          let pIdS: i32 = load<i32>((curSet.prods as usize) + ((it * 4) as usize));
          let dotS: i32 = load<i32>((curSet.dots as usize) + ((it * 4) as usize));
          let prS: GProd = changetype<GProd>(gc.prodsPtr + ((pIdS * sizeof(GProd)) as usize));
          if (dotS < prS.rhsLen && load<i32>((prS.rhs as usize) + ((dotS * 4) as usize)) == symId && prS.prec > maxShiftPrec) {
            maxShiftPrec = prS.prec;
          }
        }
      }
      let redProds: ptr<i32> = alloc(16 * 4) as ptr<i32>;
      let redCnt: i32 = 0;
      let acceptFound: i32 = 0;
      for (let it: i32 = 0; it < curSet.count; it++) {
        let pId: i32 = load<i32>((curSet.prods as usize) + ((it * 4) as usize));
        let dotR: i32 = load<i32>((curSet.dots as usize) + ((it * 4) as usize));
        let pr: GProd = changetype<GProd>(gc.prodsPtr + ((pId * sizeof(GProd)) as usize));
        if (dotR == pr.rhsLen) {
          if (pId == 0 && symId == 1) { acceptFound = 1; }
          else if (pId != 0 && ((followSet[pr.lhs * 16 + (t >> 5)] >> (t & 31)) & 1) != 0) {
            if (redCnt < 16) { redProds[redCnt] = pId; redCnt += 1; }
          }
        }
      }
      let keepShift: i32 = shiftTarget >= 0 ? 1 : 0;
      let tSym: GSym = changetype<GSym>(gc.symsPtr + ((symId * sizeof(GSym)) as usize));
      let preferElseShift: bool = shiftTarget >= 0 && symLitEq(tSym.namePtr, tSym.nameLen, "else");
      if (acceptFound != 0) { acts[actCnt] = glrAct(ACT_ACCEPT, 0); actCnt += 1; }
      for (let ri: i32 = 0; ri < redCnt; ri++) {
        if (preferElseShift) continue;
        let rp: i32 = redProds[ri];
        let rpr: GProd = changetype<GProd>(gc.prodsPtr + ((rp * sizeof(GProd)) as usize));
        if (shiftTarget >= 0 && maxShiftPrec > 0 && rpr.prec > 0 && rpr.assoc != 2) {
          if (maxShiftPrec > rpr.prec) continue;
          if (maxShiftPrec == rpr.prec && rpr.assoc == 1) continue;
          keepShift = 0;
        }
        acts[actCnt] = glrAct(ACT_REDUCE, rp);
        actCnt += 1;
      }
      if (keepShift != 0) { acts[actCnt] = glrAct(ACT_SHIFT, shiftTarget); actCnt += 1; }
      if (actCnt == 1) {
        store<i32>(tbl.actionPtr + (((s * numTerms + t) * 4) as usize), acts[0]);
      } else if (actCnt > 1) {
        let splitOff: i32 = conflictTop;
        store<i32>(tbl.conflictPtr + ((conflictTop * 4) as usize), actCnt);
        conflictTop += 1;
        for (let a: i32 = 0; a < actCnt; a++) {
          store<i32>(tbl.conflictPtr + ((conflictTop * 4) as usize), acts[a]);
          conflictTop += 1;
        }
        store<i32>(tbl.actionPtr + (((s * numTerms + t) * 4) as usize), glrAct(ACT_SPLIT, splitOff));
        if (firstConf == 0) bufByte(confJson, 44);
        firstConf = 0;
        let tSym: GSym = changetype<GSym>(gc.symsPtr + ((symId * sizeof(GSym)) as usize));
        bufStr(confJson, "{\"state\":"); bufI32(confJson, s);
        bufStr(confJson, ",\"term\":"); bufJsonStr(confJson, tSym.namePtr as ptr<u8>, tSym.nameLen);
        bufStr(confJson, ",\"kind\":"); bufStr(confJson, shiftTarget >= 0 ? "\"shift/reduce\"" : "\"reduce/reduce\"");
        bufByte(confJson, 125);
      }
    }
  }
  bufByte(confJson, 93);

  let termMapPtr: usize = alloc(numTerms * 4 + 8);
  for (let t: i32 = 0; t < numTerms; t++) {
    let s: GSym = changetype<GSym>(gc.symsPtr + ((termSyms[t] * sizeof(GSym)) as usize));
    store<i32>(termMapPtr + ((t * 4) as usize), s.tokKind);
  }

  let resPtr: usize = alloc(sizeof(GlrBuildResult));
  let res: GlrBuildResult = changetype<GlrBuildResult>(resPtr);
  res.gcPtr = gc as usize;
  res.tblPtr = tblPtr;
  res.stateCount = stateCount;
  res.numTerms = numTerms;
  res.numNonTerms = numNonTerms;
  res.conflictTop = conflictTop;
  res.confJson = confJson;
  res.termMapPtr = termMapPtr;
  return resPtr;
}

@unsafe
export fn compileLanguageToGlr(
  symPtr: usize,
  symCount: i32,
  srcPtr: usize,
  srcLen: i32,
  baseDelta: usize
): i32 {
  arenaInit(32);

  let rulesFirstExpr: usize = 0;
  let relSymPtr: usize = symPtr + baseDelta;
  for (let i: i32 = 0; i < symCount; i++) {
    let hdr: SymBlockHeader = changetype<SymBlockHeader>(relSymPtr + ((i * 24) as usize));
    if (symLitEq(reloc(hdr.blkPtr, baseDelta), hdr.blkLen, "rules")) {
      rulesFirstExpr = hdr.firstExpr;
      break;
    }
  }
  if (rulesFirstExpr == 0) return -2;

  let resPtr: usize = buildGlrFromRules(rulesFirstExpr, srcPtr, srcLen, baseDelta);
  if (resPtr == 0) return -3;
  let res: GlrBuildResult = changetype<GlrBuildResult>(resPtr);
  let gc: GlrComp = changetype<GlrComp>(res.gcPtr);
  let tblPtr: usize = res.tblPtr;
  let stateCount: i32 = res.stateCount;
  let numTerms: i32 = res.numTerms;
  let confJson: usize = res.confJson;
  let termMapPtr: usize = res.termMapPtr;

  dslTokenize(gc.lexPtr);
  let arenaPtr: usize = cstNewArena(srcPtr, srcLen, 1024);
  let rootNode: i32 = glrParse(tblPtr, gc.lexPtr, arenaPtr, termMapPtr, numTerms);

  let out: usize = bufNew(32768);
  bufStr(out, "{\"states\":"); bufI32(out, stateCount);
  bufStr(out, ",\"conflicts\":"); bufBytes(out, changetype<Buf>(confJson).data, bufLen(confJson));
  bufStr(out, ",\"tokens\":[");
  let ti: i32 = 0;
  let firstTok: i32 = 1;
  let lcAddr: usize = alloc(8);
  let lc: ptr<i32> = lcAddr as ptr<i32>;
  while (ti < 256) {
    let tok: DslTok = changetype<DslTok>(dslTokAt(gc.lexPtr, ti));
    if (tok.kind == LEX_EOF) break;
    if (firstTok == 0) bufByte(out, 44);
    firstTok = 0;
    lineColAt(srcPtr, tok.start, lc, (lcAddr + 4) as ptr<i32>);
    bufStr(out, "{\"kind\":"); bufI32(out, tok.kind);
    bufStr(out, ",\"text\":"); bufJsonStr(out, (srcPtr + (tok.start as usize)) as ptr<u8>, tok.end - tok.start);
    bufStr(out, ",\"line\":"); bufI32(out, lc[0]);
    bufStr(out, ",\"col\":"); bufI32(out, lc[1]);
    bufByte(out, 125);
    ti += 1;
  }
  bufByte(out, 93);

  bufStr(out, ",\"parseErrors\":[");
  let firstPE: ptr<i32> = alloc(4) as ptr<i32>;
  firstPE[0] = 1;
  collectErrs(out, arenaPtr, rootNode, srcPtr, firstPE, 0);
  bufByte(out, 93);

  bufStr(out, ",\"cst\":");
  emitCstJson(out, arenaPtr, rootNode, srcPtr, gc, 0);
  bufStr(out, "}\n");

  host_print(changetype<Buf>(out).data as usize, bufLen(out));
  return stateCount;
}

function bufHex32(b: usize, v: i32): void {
  let sh: i32 = 28;
  while (sh >= 0) {
    let nib: i32 = (v >> sh) & 15;
    bufByte(b, nib < 10 ? 48 + nib : 87 + nib);
    sh -= 4;
  }
}

@unsafe
function emitSparseHexCall(out: usize, ptrName: ptr<u8>, dataPtr: usize, wordCount: i32): void {
  let inChunk: i32 = 0;
  for (let i: i32 = 0; i < wordCount; i++) {
    let v: i32 = load<i32>(dataPtr + ((i * 4) as usize));
    if (v == 0) continue;
    if (inChunk == 0) {
      bufStr(out, "  decodeSparseHex(\"");
    }
    bufHex32(out, i * 4);
    bufHex32(out, v);
    inChunk += 1;
    if (inChunk >= 128) {
      bufStr(out, "\" as usize, ");
      bufI32(out, inChunk * 16);
      bufStr(out, ", ");
      bufStr(out, ptrName);
      bufStr(out, ");\n");
      inChunk = 0;
    }
  }
  if (inChunk > 0) {
    bufStr(out, "\" as usize, ");
    bufI32(out, inChunk * 16);
    bufStr(out, ", ");
    bufStr(out, ptrName);
    bufStr(out, ");\n");
  }
}

@unsafe
function findTermTokKind(gc: GlrComp, ptr: usize, len: i32): i32 {
  for (let i: i32 = 0; i < gc.symCount; i++) {
    let s: GSym = changetype<GSym>(gc.symsPtr + ((i * sizeof(GSym)) as usize));
    if (s.isTerm != 0 && s.tokKind > 0 && symStrEq(s.namePtr, s.nameLen, ptr, len)) {
      return s.tokKind;
    }
  }
  return -1;
}

@unsafe
function emitLexiconAliases(
  gc: GlrComp,
  symPtr: usize,
  symCount: i32,
  baseDelta: usize,
  outMs: usize,
  outBlobDir: usize
): i32 {
  let emitted: i32 = 0;
  let relSymPtr: usize = symPtr + baseDelta;
  for (let i: i32 = 0; i < symCount; i++) {
    let hdr: SymBlockHeader = changetype<SymBlockHeader>(relSymPtr + ((i * 24) as usize));
    let blkName: usize = reloc(hdr.blkPtr, baseDelta);
    if (!symLitEq(blkName, hdr.blkLen, "lexicon")) continue;
    let cur: usize = hdr.firstExpr;
    while (cur != 0) {
      let rawStmt: SymNode = changetype<SymNode>(reloc(cur, baseDelta));
      let sn: SymNode = changetype<SymNode>(unwrapLexerStmt(cur, baseDelta));
      if (sn.kind == NK_CALL && sn.leftPtr != 0) {
        let cnm: usize = reloc(sn.namePtr, baseDelta);
        if (symLitEq(cnm, sn.nameLen, "alias")) {
          let a1: SymNode = changetype<SymNode>(reloc(sn.leftPtr, baseDelta));
          if (a1.nextPtr != 0) {
            let a2: SymNode = changetype<SymNode>(reloc(a1.nextPtr, baseDelta));
            let locNode: SymNode = a2;
            let langMask: i32 = -1;
            if (a2.nextPtr != 0) {
              // 3-arg form: alias("canonical", "lang", "localized")
              locNode = changetype<SymNode>(reloc(a2.nextPtr, baseDelta));
              if (a2.nameLen > 0) {
                langMask = dslLangTagToMask(reloc(a2.namePtr, baseDelta), a2.nameLen);
              }
            }
            if (a1.nameLen > 0 && locNode.nameLen > 0) {
              let canonPtr: usize = reloc(a1.namePtr, baseDelta);
              let locPtr: usize = reloc(locNode.namePtr, baseDelta);
              let tk: i32 = findTermTokKind(gc, canonPtr, a1.nameLen);
              if (tk > 0) {
                if (outMs != 0) {
                  if (tk < LEX_OP_BASE && langMask != -1) {
                    bufStr(outMs, "  dslAddKeywordLang(lexPtr, ");
                    bufJsonStr(outMs, locPtr as ptr<u8>, locNode.nameLen);
                    bufStr(outMs, " as usize, "); bufI32(outMs, locNode.nameLen);
                    bufStr(outMs, ", "); bufI32(outMs, tk);
                    bufStr(outMs, ", "); bufI32(outMs, langMask); bufStr(outMs, ");\n");
                  } else {
                    if (tk < LEX_OP_BASE) bufStr(outMs, "  dslAddKeyword(lexPtr, ");
                    else bufStr(outMs, "  dslAddOp(lexPtr, ");
                    bufJsonStr(outMs, locPtr as ptr<u8>, locNode.nameLen);
                    bufStr(outMs, " as usize, "); bufI32(outMs, locNode.nameLen);
                    bufStr(outMs, ", "); bufI32(outMs, tk); bufStr(outMs, ");\n");
                  }
                }
                if (outBlobDir != 0) {
                  if (tk < LEX_OP_BASE && langMask != -1) {
                    if (locNode.nameLen <= 251) {
                      bufByte(outBlobDir, 9);
                      bufByte(outBlobDir, locNode.nameLen & 255);
                      bufByte(outBlobDir, tk & 255);
                      bufByte(outBlobDir, (tk >> 8) & 255);
                      bufU32(outBlobDir, langMask);
                      bufBytes(outBlobDir, locPtr as ptr<u8>, locNode.nameLen);
                    }
                  } else {
                    emitLextRec(outBlobDir, tk < LEX_OP_BASE ? 1 : 2, tk, locPtr, locNode.nameLen, 0, 0);
                  }
                }
                emitted += 1;
              }
            }
          }
        }
      }
      cur = rawStmt.nextPtr;
    }
  }
  return emitted;
}

@unsafe
function bufUpperIdent(b: usize, p: usize, len: i32): void {
  for (let i: i32 = 0; i < len; i++) {
    let c: i32 = load<u8>(p + (i as usize)) as i32;
    if (c >= 97 && c <= 122) c -= 32;
    bufByte(b, c);
  }
}

export fn emitLanguageGlrTablesMs(
  symPtr: usize,
  symCount: i32,
  outBufPtr: usize,
  outCap: i32,
  baseDelta: usize
): i32 {
  arenaInit(32);

  let rulesFirstExpr: usize = 0;
  let relSymPtr: usize = symPtr + baseDelta;
  for (let i: i32 = 0; i < symCount; i++) {
    let hdr: SymBlockHeader = changetype<SymBlockHeader>(relSymPtr + ((i * 24) as usize));
    if (symLitEq(reloc(hdr.blkPtr, baseDelta), hdr.blkLen, "rules")) {
      rulesFirstExpr = hdr.firstExpr;
      break;
    }
  }
  if (rulesFirstExpr == 0) return -2;

  let resPtr: usize = buildGlrFromRules(rulesFirstExpr, 0, 0, baseDelta);
  if (resPtr == 0) return -3;
  let res: GlrBuildResult = changetype<GlrBuildResult>(resPtr);
  let gc: GlrComp = changetype<GlrComp>(res.gcPtr);
  let tbl: GlrTable = changetype<GlrTable>(res.tblPtr);

  let out: usize = bufNew(524288);
  bufStr(out, "// Auto-generated compact sparse-hex AOT GLR tables from meta language\n");
  bufStr(out, "import { alloc, arenaInit } from \"../stage0/arena\";\n");
  bufStr(out, "import { dslAddKeyword, dslAddKeywordLang, dslAddOp, dslNewLexer, dslTokenize } from \"../dsl/automata\";\n");
  bufStr(out, "import { CST_ERROR, CstNode, cstNewArena, cstNodePtr } from \"../dsl/linear-cst\";\n");
  bufStr(out, "import { glrPrecSet, glrPrecTableNew, glrSetActivePrecTable } from \"../dsl/glr-disambig\";\n");
  bufStr(out, "import { glrParse, GlrTable } from \"../dsl/glr-runtime\";\n\n");
  bufStr(out, "export const GLR_NUM_STATES: i32 = "); bufI32(out, res.stateCount); bufStr(out, ";\n");
  bufStr(out, "export const GLR_NUM_TERMS: i32 = "); bufI32(out, res.numTerms); bufStr(out, ";\n");
  bufStr(out, "export const GLR_NUM_PRODS: i32 = "); bufI32(out, gc.prodCount); bufStr(out, ";\n\n");

  for (let i: i32 = 0; i < gc.symCount; i++) {
    let s: GSym = changetype<GSym>(gc.symsPtr + ((i * sizeof(GSym)) as usize));
    if (s.isTerm == 0 && s.nameLen > 0 && (load<u8>(s.namePtr) as i32) != 95 && (load<u8>(s.namePtr) as i32) != 36) {
      bufStr(out, "export const CST_R_");
      bufUpperIdent(out, s.namePtr, s.nameLen);
      bufStr(out, ": i32 = ");
      bufI32(out, 100 + i);
      bufStr(out, ";\n");
    } else if (s.isTerm != 0 && s.tokKind >= LEX_KW_BASE && s.tokKind < LEX_OP_BASE && s.nameLen > 0) {
      bufStr(out, "export const TOK_KW_");
      bufUpperIdent(out, s.namePtr, s.nameLen);
      bufStr(out, ": i32 = ");
      bufI32(out, s.tokKind);
      bufStr(out, ";\n");
    }
  }
  bufStr(out, "\nexport fn aotGlrIsNamedRule(kind: i32): bool {\n");
  for (let i: i32 = 0; i < gc.symCount; i++) {
    let s: GSym = changetype<GSym>(gc.symsPtr + ((i * sizeof(GSym)) as usize));
    if (s.isTerm == 0 && s.nameLen > 0 && (load<u8>(s.namePtr) as i32) != 95 && (load<u8>(s.namePtr) as i32) != 36) {
      bufStr(out, "  if (kind == ");
      bufI32(out, 100 + i);
      bufStr(out, ") return true;\n");
    }
  }
  bufStr(out, "  return false;\n}\n\n");

  bufStr(out, "let lastArenaPtr: usize = 0;\n");
  bufStr(out, "let cachedTblPtr: usize = 0;\n");
  bufStr(out, "let cachedTermMapPtr: usize = 0;\n");
  bufStr(out, "let cachedPrecTblPtr: usize = 0;\n");
  bufStr(out, "export fn aotGlrAlloc(bytes: i32): usize { return alloc(bytes); }\n");
  bufStr(out, "export fn aotGlrLastArena(): usize { return lastArenaPtr; }\n");
  bufStr(out, "export fn aotGlrNumStates(): i32 { return "); bufI32(out, res.stateCount); bufStr(out, "; }\n");
  bufStr(out, "export fn aotGlrNumProds(): i32 { return "); bufI32(out, gc.prodCount); bufStr(out, "; }\n\n");
  bufStr(out, "function decodeHexNib(c: i32): i32 {\n");
  bufStr(out, "  if (c >= 48 && c <= 57) return c - 48;\n");
  bufStr(out, "  if (c >= 97 && c <= 102) return c - 87;\n");
  bufStr(out, "  return 0;\n}\n\n");
  bufStr(out, "function decodeHex32(p: usize): i32 {\n");
  bufStr(out, "  let v: i32 = 0;\n");
  bufStr(out, "  for (let k: i32 = 0; k < 8; k++) {\n");
  bufStr(out, "    v = (v << 4) | decodeHexNib(load<u8>(p + (k as usize)) as i32);\n");
  bufStr(out, "  }\n  return v;\n}\n\n");
  bufStr(out, "function decodeSparseHex(hexPtr: usize, hexLen: i32, dstPtr: usize): void {\n");
  bufStr(out, "  let i: i32 = 0;\n");
  bufStr(out, "  while (i + 15 < hexLen) {\n");
  bufStr(out, "    let off: i32 = decodeHex32(hexPtr + (i as usize));\n");
  bufStr(out, "    let val: i32 = decodeHex32(hexPtr + ((i + 8) as usize));\n");
  bufStr(out, "    store<i32>(dstPtr + (off as usize), val);\n");
  bufStr(out, "    i += 16;\n  }\n}\n\n");
  bufStr(out, "export fn aotGlrCountErrors(nodeId: i32, depth: i32): i32 {\n");
  bufStr(out, "  if (lastArenaPtr == 0 || depth > 1024 || nodeId < 0) return 0;\n");
  bufStr(out, "  let n: CstNode = changetype<CstNode>(cstNodePtr(lastArenaPtr, nodeId));\n");
  bufStr(out, "  let cnt: i32 = n.kind == CST_ERROR ? 1 : 0;\n");
  bufStr(out, "  let ch: i32 = n.firstChild;\n");
  bufStr(out, "  while (ch >= 0) {\n");
  bufStr(out, "    cnt += aotGlrCountErrors(ch, depth + 1);\n");
  bufStr(out, "    ch = changetype<CstNode>(cstNodePtr(lastArenaPtr, ch)).nextSibling;\n");
  bufStr(out, "  }\n");
  bufStr(out, "  return cnt;\n}\n\n");
  bufStr(out, "export fn parseWithAotGlr(srcPtr: usize, srcLen: i32): i32 {\n");
  bufStr(out, "  arenaInit(32);\n");
  bufStr(out, "  let lexPtr: usize = dslNewLexer(srcPtr, srcLen);\n");

  for (let i: i32 = 0; i < gc.symCount; i++) {
    let s: GSym = changetype<GSym>(gc.symsPtr + ((i * sizeof(GSym)) as usize));
    if (s.isTerm != 0 && s.tokKind >= LEX_KW_BASE && s.tokKind < 1000) {
      if (s.tokKind < LEX_OP_BASE) bufStr(out, "  dslAddKeyword(lexPtr, ");
      else bufStr(out, "  dslAddOp(lexPtr, ");
      bufJsonStr(out, s.namePtr as ptr<u8>, s.nameLen);
      bufStr(out, " as usize, "); bufI32(out, s.nameLen);
      bufStr(out, ", "); bufI32(out, s.tokKind); bufStr(out, ");\n");
    }
  }
  emitLexiconAliases(gc, symPtr, symCount, baseDelta, out, 0);

  bufStr(out, "  if (cachedTblPtr == 0) {\n");
  bufStr(out, "    let tblPtr: usize = alloc(sizeof(GlrTable));\n");
  bufStr(out, "    let tbl: GlrTable = changetype<GlrTable>(tblPtr);\n");
  bufStr(out, "    tbl.numStates = "); bufI32(out, tbl.numStates); bufStr(out, ";\n");
  bufStr(out, "    tbl.numTerms = "); bufI32(out, tbl.numTerms); bufStr(out, ";\n");
  bufStr(out, "    tbl.numNonTerms = "); bufI32(out, tbl.numNonTerms); bufStr(out, ";\n");
  bufStr(out, "    tbl.actionPtr = alloc("); bufI32(out, tbl.numStates * tbl.numTerms * 4 + 16); bufStr(out, ");\n");
  bufStr(out, "    tbl.gotoPtr = alloc("); bufI32(out, tbl.numStates * tbl.numNonTerms * 4 + 16); bufStr(out, ");\n");
  bufStr(out, "    tbl.ruleLhsPtr = alloc("); bufI32(out, gc.prodCount * 4 + 8); bufStr(out, ");\n");
  bufStr(out, "    tbl.ruleLenPtr = alloc("); bufI32(out, gc.prodCount * 4 + 8); bufStr(out, ");\n");
  bufStr(out, "    tbl.ruleKindPtr = alloc("); bufI32(out, gc.prodCount * 4 + 8); bufStr(out, ");\n");
  bufStr(out, "    tbl.conflictPtr = alloc("); bufI32(out, res.conflictTop * 4 + 16); bufStr(out, ");\n");
  bufStr(out, "    let termMapPtr: usize = alloc("); bufI32(out, res.numTerms * 4 + 8); bufStr(out, ");\n\n");

  emitSparseHexCall(out, "tbl.actionPtr" as ptr<u8>, tbl.actionPtr, tbl.numStates * tbl.numTerms);
  emitSparseHexCall(out, "tbl.gotoPtr" as ptr<u8>, tbl.gotoPtr, tbl.numStates * tbl.numNonTerms);
  emitSparseHexCall(out, "tbl.ruleLhsPtr" as ptr<u8>, tbl.ruleLhsPtr, gc.prodCount);
  emitSparseHexCall(out, "tbl.ruleLenPtr" as ptr<u8>, tbl.ruleLenPtr, gc.prodCount);
  emitSparseHexCall(out, "tbl.ruleKindPtr" as ptr<u8>, tbl.ruleKindPtr, gc.prodCount);
  emitSparseHexCall(out, "tbl.conflictPtr" as ptr<u8>, tbl.conflictPtr, res.conflictTop);
  emitSparseHexCall(out, "termMapPtr" as ptr<u8>, res.termMapPtr, res.numTerms);

  let precCount: i32 = 0;
  for (let pi: i32 = 0; pi < gc.prodCount; pi++) {
    let gp: GProd = changetype<GProd>(gc.prodsPtr + ((pi * sizeof(GProd)) as usize));
    if (gp.prec != 0 && gp.cstKind >= 100) precCount += 1;
  }
  if (precCount > 0) {
    bufStr(out, "    let precTblPtr: usize = glrPrecTableNew("); bufI32(out, precCount + 8); bufStr(out, ");\n");
    for (let pi: i32 = 0; pi < gc.prodCount; pi++) {
      let gp: GProd = changetype<GProd>(gc.prodsPtr + ((pi * sizeof(GProd)) as usize));
      if (gp.prec != 0 && gp.cstKind >= 100) {
        bufStr(out, "    glrPrecSet(precTblPtr, "); bufI32(out, gp.cstKind);
        bufStr(out, ", "); bufI32(out, gp.prec);
        bufStr(out, ", "); bufI32(out, gp.assoc);
        bufStr(out, ", 0);\n");
      }
    }
    bufStr(out, "    cachedPrecTblPtr = precTblPtr;\n");
  }

  bufStr(out, "    cachedTblPtr = tblPtr;\n");
  bufStr(out, "    cachedTermMapPtr = termMapPtr;\n");
  bufStr(out, "  }\n");
  bufStr(out, "  glrSetActivePrecTable(cachedPrecTblPtr);\n");
  bufStr(out, "  dslTokenize(lexPtr);\n");
  bufStr(out, "  lastArenaPtr = cstNewArena(srcPtr, srcLen, 1024);\n");
  bufStr(out, "  return glrParse(cachedTblPtr, lexPtr, lastArenaPtr, cachedTermMapPtr, "); bufI32(out, res.numTerms); bufStr(out, ");\n");
  bufStr(out, "}\n");

  let ob: Buf = changetype<Buf>(out);
  if (ob.len > outCap) return -2;
  let copyLen: i32 = ob.len;
  let outP: ptr<u8> = outBufPtr as ptr<u8>;
  for (let j: i32 = 0; j < copyLen; j++) {
    outP[j] = ob.data[j];
  }
  return copyLen;
}

@unsafe
function unwrapLexerStmt(rawPtr: usize, baseDelta: usize): usize {
  if (rawPtr == 0) return 0;
  let sn: SymNode = changetype<SymNode>(reloc(rawPtr, baseDelta));
  if (sn.kind == NK_EXPR_STMT && sn.leftPtr != 0) {
    return reloc(sn.leftPtr, baseDelta);
  }
  return reloc(rawPtr, baseDelta);
}

@unsafe
function readSymBoolOrInt(nodePtr: usize, baseDelta: usize): i32 {
  if (nodePtr == 0) return 0;
  let n: SymNode = changetype<SymNode>(reloc(nodePtr, baseDelta));
  if (n.kind == NK_INT) return n.intVal;
  let nm: usize = reloc(n.namePtr, baseDelta);
  if (symLitEq(nm, n.nameLen, "true")) return 1;
  if (symLitEq(nm, n.nameLen, "false")) return 0;
  return n.intVal;
}

function emitLextRec(out: usize, recKind: i32, tokId: i32, p1: usize, l1: i32, p2: usize, l2: i32): void {
  let totLen: i32 = (l1 > 0 ? l1 : 0) + (l2 > 0 ? l2 : 0);
  if (totLen > 255) return;
  bufByte(out, recKind);
  bufByte(out, totLen & 255);
  bufByte(out, tokId & 255);
  bufByte(out, (tokId >> 8) & 255);
  if (p1 != 0 && l1 > 0) bufBytes(out, p1 as ptr<u8>, l1);
  if (p2 != 0 && l2 > 0) bufBytes(out, p2 as ptr<u8>, l2);
}

@unsafe
export fn emitLanguageTablesBlob(
  symPtr: usize,
  symCount: i32,
  outBufPtr: usize,
  outCap: i32,
  baseDelta: usize
): i32 {
  arenaInit(32);

  let rulesFirstExpr: usize = 0;
  let lexerFirstExpr: usize = 0;
  let relSymPtr: usize = symPtr + baseDelta;
  for (let i: i32 = 0; i < symCount; i++) {
    let hdr: SymBlockHeader = changetype<SymBlockHeader>(relSymPtr + ((i * 24) as usize));
    let blkName: usize = reloc(hdr.blkPtr, baseDelta);
    if (symLitEq(blkName, hdr.blkLen, "rules") && rulesFirstExpr == 0) {
      rulesFirstExpr = hdr.firstExpr;
    } else if ((symLitEq(blkName, hdr.blkLen, "lexer") || symLitEq(blkName, hdr.blkLen, "extras")) && lexerFirstExpr == 0) {
      lexerFirstExpr = hdr.firstExpr;
    }
  }
  if (rulesFirstExpr == 0) return -2;

  let resPtr: usize = buildGlrFromRules(rulesFirstExpr, 0, 0, baseDelta);
  if (resPtr == 0) return -3;
  let res: GlrBuildResult = changetype<GlrBuildResult>(resPtr);
  let gc: GlrComp = changetype<GlrComp>(res.gcPtr);

  let out: usize = bufNew(262144);
  let coreLen: i32 = glrSerializeTablesBlob(res.tblPtr, gc.prodCount, res.conflictTop, res.termMapPtr, out);
  if (coreLen <= 0) return -4;

  // Append LEXT keyword/operator/directive table so TBLB loaders need zero hardcoded lexer setup
  let lexCount: i32 = 0;
  for (let i: i32 = 0; i < gc.symCount; i++) {
    let s: GSym = changetype<GSym>(gc.symsPtr + ((i * sizeof(GSym)) as usize));
    if (s.isTerm != 0 && s.tokKind >= LEX_KW_BASE && s.tokKind < 1000) {
      lexCount += 1;
    }
  }

  let dirBuf: usize = bufNew(4096);
  let dirCount: i32 = 0;
  let lCur: usize = lexerFirstExpr;
  while (lCur != 0) {
    let rawStmt: SymNode = changetype<SymNode>(reloc(lCur, baseDelta));
    let stmtPtr: usize = unwrapLexerStmt(lCur, baseDelta);
    let sn: SymNode = changetype<SymNode>(stmtPtr);
    if (sn.kind == NK_ASSIGN && sn.leftPtr != 0 && sn.rightPtr != 0) {
      let lhs: SymNode = changetype<SymNode>(reloc(sn.leftPtr, baseDelta));
      let rhs: SymNode = changetype<SymNode>(reloc(sn.rightPtr, baseDelta));
      let lnm: usize = reloc(lhs.namePtr, baseDelta);
      let val: i32 = readSymBoolOrInt(sn.rightPtr, baseDelta);
      if (symLitEq(lnm, lhs.nameLen, "caseInsensitive")) {
        emitLextRec(dirBuf, 3, val, 0, 0, 0, 0); dirCount += 1;
      } else if (symLitEq(lnm, lhs.nameLen, "defaultComments")) {
        emitLextRec(dirBuf, 4, val, 0, 0, 0, 0); dirCount += 1;
      } else if (symLitEq(lnm, lhs.nameLen, "indent")) {
        emitLextRec(dirBuf, 5, val, 0, 0, 0, 0); dirCount += 1;
      } else if (symLitEq(lnm, lhs.nameLen, "lineComment")) {
        if (rhs.kind == NK_STR && rhs.nameLen > 0) {
          emitLextRec(dirBuf, 6, 0, reloc(rhs.namePtr, baseDelta), rhs.nameLen, 0, 0);
          dirCount += 1;
        } else if (rhs.kind == NK_CALL && rhs.leftPtr != 0) {
          let a1: SymNode = changetype<SymNode>(reloc(rhs.leftPtr, baseDelta));
          let col0: i32 = a1.nextPtr != 0 ? readSymBoolOrInt(a1.nextPtr, baseDelta) : 1;
          if (a1.nameLen > 0) {
            emitLextRec(dirBuf, 6, col0, reloc(a1.namePtr, baseDelta), a1.nameLen, 0, 0);
            dirCount += 1;
          }
        }
      } else if (symLitEq(lnm, lhs.nameLen, "blockComment") && rhs.kind == NK_CALL && rhs.leftPtr != 0) {
        let a1: SymNode = changetype<SymNode>(reloc(rhs.leftPtr, baseDelta));
        if (a1.nextPtr != 0) {
          let a2: SymNode = changetype<SymNode>(reloc(a1.nextPtr, baseDelta));
          if (a1.nameLen > 0 && a2.nameLen > 0) {
            emitLextRec(dirBuf, 7, a1.nameLen, reloc(a1.namePtr, baseDelta), a1.nameLen, reloc(a2.namePtr, baseDelta), a2.nameLen);
            dirCount += 1;
          }
        }
      } else if ((symLitEq(lnm, lhs.nameLen, "regex") || symLitEq(lnm, lhs.nameLen, "regexToken")) && rhs.kind == NK_CALL && rhs.leftPtr != 0) {
        let a1: SymNode = changetype<SymNode>(reloc(rhs.leftPtr, baseDelta));
        let tid: i32 = a1.nextPtr != 0 ? readSymBoolOrInt(a1.nextPtr, baseDelta) : 600;
        if (a1.nameLen > 0) {
          emitLextRec(dirBuf, 8, tid, reloc(a1.namePtr, baseDelta), a1.nameLen, 0, 0);
          dirCount += 1;
        }
      }
    } else if (sn.kind == NK_CALL) {
      let cnm: usize = reloc(sn.namePtr, baseDelta);
      if (symLitEq(cnm, sn.nameLen, "lineComment") && sn.leftPtr != 0) {
        let a1: SymNode = changetype<SymNode>(reloc(sn.leftPtr, baseDelta));
        let col0: i32 = a1.nextPtr != 0 ? readSymBoolOrInt(a1.nextPtr, baseDelta) : 0;
        if (a1.nameLen > 0) {
          emitLextRec(dirBuf, 6, col0, reloc(a1.namePtr, baseDelta), a1.nameLen, 0, 0);
          dirCount += 1;
        }
      } else if (symLitEq(cnm, sn.nameLen, "blockComment") && sn.leftPtr != 0) {
        let a1: SymNode = changetype<SymNode>(reloc(sn.leftPtr, baseDelta));
        if (a1.nextPtr != 0) {
          let a2: SymNode = changetype<SymNode>(reloc(a1.nextPtr, baseDelta));
          if (a1.nameLen > 0 && a2.nameLen > 0) {
            emitLextRec(
              dirBuf,
              7,
              a1.nameLen,
              reloc(a1.namePtr, baseDelta),
              a1.nameLen,
              reloc(a2.namePtr, baseDelta),
              a2.nameLen
            );
            dirCount += 1;
          }
        }
      } else if (symLitEq(cnm, sn.nameLen, "regexToken") && sn.leftPtr != 0) {
        let a1: SymNode = changetype<SymNode>(reloc(sn.leftPtr, baseDelta));
        let tid: i32 = a1.nextPtr != 0 ? readSymBoolOrInt(a1.nextPtr, baseDelta) : 600;
        if (a1.nameLen > 0) {
          emitLextRec(dirBuf, 8, tid, reloc(a1.namePtr, baseDelta), a1.nameLen, 0, 0);
          dirCount += 1;
        }
      } else if (symLitEq(cnm, sn.nameLen, "caseInsensitive") && sn.leftPtr != 0) {
        emitLextRec(dirBuf, 3, readSymBoolOrInt(sn.leftPtr, baseDelta), 0, 0, 0, 0);
        dirCount += 1;
      } else if (symLitEq(cnm, sn.nameLen, "defaultComments") && sn.leftPtr != 0) {
        emitLextRec(dirBuf, 4, readSymBoolOrInt(sn.leftPtr, baseDelta), 0, 0, 0, 0);
        dirCount += 1;
      } else if (symLitEq(cnm, sn.nameLen, "indent") && sn.leftPtr != 0) {
        emitLextRec(dirBuf, 5, readSymBoolOrInt(sn.leftPtr, baseDelta), 0, 0, 0, 0);
        dirCount += 1;
      }
    }
    lCur = rawStmt.nextPtr;
  }
  dirCount += emitLexiconAliases(gc, symPtr, symCount, baseDelta, 0, dirBuf);

  bufU32(out, 0x5458454C); // "LEXT"
  bufU32(out, lexCount + dirCount);
  for (let i: i32 = 0; i < gc.symCount; i++) {
    let s: GSym = changetype<GSym>(gc.symsPtr + ((i * sizeof(GSym)) as usize));
    if (s.isTerm != 0 && s.tokKind >= LEX_KW_BASE && s.tokKind < 1000) {
      bufByte(out, s.tokKind < LEX_OP_BASE ? 1 : 2);
      bufByte(out, s.nameLen & 255);
      bufByte(out, s.tokKind & 255);
      bufByte(out, (s.tokKind >> 8) & 255);
      bufBytes(out, s.namePtr as ptr<u8>, s.nameLen);
    }
  }
  if (dirCount > 0) {
    let db: Buf = changetype<Buf>(dirBuf);
    bufBytes(out, db.data, db.len);
  }
  let totalLen: i32 = bufLen(out);
  if (totalLen > outCap) return -2;

  let ob: Buf = changetype<Buf>(out);
  let outP: ptr<u8> = outBufPtr as ptr<u8>;
  for (let j: i32 = 0; j < totalLen; j++) {
    outP[j] = ob.data[j];
  }
  return totalLen;
}
