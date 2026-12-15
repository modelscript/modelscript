// SPDX-License-Identifier: AGPL-3.0-or-later
// Pure ModelScript DSL Grammar -> DFA Lexer + LR(0)/GLR Parse Table Compiler & Debugger.
// Standalone `.dsl` text-file playground CLI (Stage 45); `dsl/language-glr.ms` is the canonical `meta language` SLR(1)/GLR compiler.
// Reads `grammar.dsl` and `instance.txt` via host_read_file, compiles tables, parses, and prints JSON.
import {
  alloc,
  arenaInit,
  host_arg_count,
  host_arg_get,
  host_eprint,
  host_print,
  host_read_file,
  sliceEq,
} from "../stage0/arena";
import { Buf, bufByte, bufBytes, bufI32, bufLen, bufNew, bufStr } from "../src/buf";
import { dslAddOp, dslNewLexer, dslTokAt, dslTokenize, DslTok, LEX_EOF, LEX_IDENT, LEX_INT, LEX_OP_BASE } from "./automata";
import { compileRegexToDfa, dfaMatch } from "./dfa-gen";
import {
  ACT_ACCEPT,
  ACT_ERR,
  ACT_REDUCE,
  ACT_SHIFT,
  ACT_SPLIT,
  glrAct,
  glrParse,
  GlrTable,
} from "./glr-runtime";
import { CST_ERROR, CstNode, cstNewArena, cstNodePtr } from "./linear-cst";

const MAX_SYMS: i32 = 64;
const MAX_PRODS: i32 = 64;
const MAX_RHS: i32 = 12;
const MAX_STATES: i32 = 64;
const MAX_ITEMS: i32 = 48;

struct Sym {
  namePtr: usize;
  nameLen: i32;
  isTerm: i32;   // 1 = terminal, 0 = nonterminal
  tokKind: i32;  // mapped DslTok kind for terminals
  patPtr: usize; // optional regex pattern for custom tokens
  patLen: i32;
}

struct Prod {
  lhs: i32;      // symbol id
  rhsLen: i32;
  rhs: ptr<i32>; // array of symbol ids
}

struct ItemSet {
  count: i32;
  prods: ptr<i32>; // [count]
  dots: ptr<i32>;  // [count]
}

function copySlice(src: usize, len: i32): usize {
  let p: usize = alloc(len + 1);
  for (let i: i32 = 0; i < len; i++) store<u8>(p + i, load<u8>(src + i));
  store<u8>(p + len, 0);
  return p;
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

function isWs(c: i32): i32 {
  return (c == 32 || c == 9 || c == 10 || c == 13) ? 1 : 0;
}

function isIdentChar(c: i32): i32 {
  if ((c >= 97 && c <= 122) || (c >= 65 && c <= 90) || (c >= 48 && c <= 57) || c == 95) return 1;
  return 0;
}

function findOrAddSym(
  symsPtr: usize,
  symCountPtr: usize,
  namePtr: usize,
  nameLen: i32,
  isTerm: i32
): i32 {
  let cnt: i32 = load<i32>(symCountPtr);
  for (let i: i32 = 0; i < cnt; i++) {
    let s: Sym = changetype<Sym>(symsPtr + i * sizeof(Sym));
    if (sliceEq(s.namePtr, s.nameLen, namePtr, nameLen)) {
      if (isTerm != 0) s.isTerm = 1;
      return i;
    }
  }
  if (cnt >= MAX_SYMS) return 0;
  let s: Sym = changetype<Sym>(symsPtr + cnt * sizeof(Sym));
  s.namePtr = copySlice(namePtr, nameLen);
  s.nameLen = nameLen;
  s.isTerm = isTerm;
  s.tokKind = 0;
  s.patPtr = 0;
  s.patLen = 0;
  store<i32>(symCountPtr, cnt + 1);
  return cnt;
}

function itemSetHas(set: ItemSet, prod: i32, dot: i32): i32 {
  for (let i: i32 = 0; i < set.count; i++) {
    if (set.prods[i] == prod && set.dots[i] == dot) return 1;
  }
  return 0;
}

function itemSetAdd(set: ItemSet, prod: i32, dot: i32): void {
  if (itemSetHas(set, prod, dot) != 0) return;
  if (set.count >= MAX_ITEMS) return;
  set.prods[set.count] = prod;
  set.dots[set.count] = dot;
  set.count += 1;
}

function newItemSet(): ItemSet {
  let p: usize = alloc(sizeof(ItemSet));
  let s: ItemSet = changetype<ItemSet>(p);
  s.count = 0;
  s.prods = alloc(MAX_ITEMS * 4) as ptr<i32>;
  s.dots = alloc(MAX_ITEMS * 4) as ptr<i32>;
  return s;
}

function closeItemSet(set: ItemSet, prodsPtr: usize, prodCount: i32, symsPtr: usize): void {
  let changed: i32 = 1;
  while (changed != 0) {
    changed = 0;
    let curCount: i32 = set.count;
    for (let i: i32 = 0; i < curCount; i++) {
      let pId: i32 = set.prods[i];
      let dot: i32 = set.dots[i];
      let pr: Prod = changetype<Prod>(prodsPtr + pId * sizeof(Prod));
      if (dot < pr.rhsLen) {
        let symId: i32 = pr.rhs[dot];
        let sym: Sym = changetype<Sym>(symsPtr + symId * sizeof(Sym));
        if (sym.isTerm == 0) {
          for (let j: i32 = 0; j < prodCount; j++) {
            let pr2: Prod = changetype<Prod>(prodsPtr + j * sizeof(Prod));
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

function itemSetsEqual(a: ItemSet, b: ItemSet): i32 {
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
    if ((load<u8>(srcPtr + i) as i32) == 10) { ln++; cl = 1; }
    else cl++;
  }
  outLine[0] = ln;
  outCol[0] = cl;
}

@unsafe
function emitCstJson(
  out: usize,
  arenaPtr: usize,
  nodeIdx: i32,
  instSrc: usize,
  symsPtr: usize,
  prodsPtr: usize,
  depth: i32
): void {
  if (depth > 48 || nodeIdx < 0) { bufStr(out, "null"); return; }
  let n: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, nodeIdx));
  let kind: i32 = n.kind;

  bufStr(out, "{\"kind\":");
  bufI32(out, kind);
  bufStr(out, ",\"isError\":");
  bufStr(out, kind == CST_ERROR ? "true" : "false");

  if (n.firstChild < 0 && n.end >= n.start) {
    let lcAddr: usize = alloc(8);
    let lc: ptr<i32> = lcAddr as ptr<i32>;
    lineColAt(instSrc, n.start, lc, (lcAddr + 4) as ptr<i32>);
    bufStr(out, ",\"text\":");
    bufJsonStr(out, (instSrc + n.start) as ptr<u8>, n.end - n.start);
    bufStr(out, ",\"line\":");
    bufI32(out, lc[0]);
    bufStr(out, ",\"col\":");
    bufI32(out, lc[1]);
  } else if (kind >= 100) {
    let pId: i32 = kind - 100;
    let pr: Prod = changetype<Prod>(prodsPtr + pId * sizeof(Prod));
    let lhsSym: Sym = changetype<Sym>(symsPtr + pr.lhs * sizeof(Sym));
    bufStr(out, ",\"rule\":");
    bufJsonStr(out, lhsSym.namePtr as ptr<u8>, lhsSym.nameLen);
  }

  bufStr(out, ",\"children\":[");
  let ch: i32 = n.firstChild;
  let firstCh: i32 = 1;
  while (ch >= 0) {
    if (firstCh == 0) bufByte(out, 44);
    firstCh = 0;
    emitCstJson(out, arenaPtr, ch, instSrc, symsPtr, prodsPtr, depth + 1);
    ch = changetype<CstNode>(cstNodePtr(arenaPtr, ch)).nextSibling;
  }
  bufStr(out, "]}");
}

function collectParseErrors(
  out: usize,
  arenaPtr: usize,
  nodeIdx: i32,
  instSrc: usize,
  firstPtr: ptr<i32>,
  depth: i32
): void {
  if (depth > 48 || nodeIdx < 0) return;
  let n: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, nodeIdx));
  if (n.kind == CST_ERROR) {
    let lcAddr: usize = alloc(16);
    let lc: ptr<i32> = lcAddr as ptr<i32>;
    let sOff: i32 = n.start >= 0 ? n.start : 0;
    let eOff: i32 = n.end > sOff ? n.end : sOff + 1;
    lineColAt(instSrc, sOff, lc, (lcAddr + 4) as ptr<i32>);
    lineColAt(instSrc, eOff, (lcAddr + 8) as ptr<i32>, (lcAddr + 12) as ptr<i32>);
    if (firstPtr[0] == 0) bufByte(out, 44);
    firstPtr[0] = 0;
    bufStr(out, "{\"line\":");
    bufI32(out, lc[0]);
    bufStr(out, ",\"col\":");
    bufI32(out, lc[1]);
    bufStr(out, ",\"endLine\":");
    bufI32(out, lc[2]);
    bufStr(out, ",\"endCol\":");
    bufI32(out, lc[3]);
    bufStr(out, ",\"message\":\"Syntax error near token\"}");

    let eb: usize = bufNew(128);
    bufI32(eb, lc[0]);
    bufByte(eb, 58);
    bufI32(eb, lc[1]);
    bufByte(eb, 45);
    bufI32(eb, lc[2]);
    bufByte(eb, 58);
    bufI32(eb, lc[3]);
    bufStr(eb, ": error: Syntax error near token\n");
    host_eprint(changetype<Buf>(eb).data as usize, bufLen(eb));
  }
  let ch: i32 = n.firstChild;
  while (ch >= 0) {
    collectParseErrors(out, arenaPtr, ch, instSrc, firstPtr, depth + 1);
    ch = changetype<CstNode>(cstNodePtr(arenaPtr, ch)).nextSibling;
  }
}

export fn main(): i32 {
  arenaInit(32);

  let gramPath: usize = alloc(256);
  let instPath: usize = alloc(256);
  let gramPathLen: i32 = 0;
  let instPathLen: i32 = 0;

  if (host_arg_count() >= 2) {
    gramPathLen = host_arg_get(0, gramPath, 256);
    instPathLen = host_arg_get(1, instPath, 256);
  } else {
    let gDef: ptr<u8> = "grammar.dsl" as ptr<u8>;
    for (let i: i32 = 0; i < 11; i++) store<u8>(gramPath + i, gDef[i]);
    gramPathLen = 11;
    let iDef: ptr<u8> = "instance.txt" as ptr<u8>;
    for (let i: i32 = 0; i < 12; i++) store<u8>(instPath + i, iDef[i]);
    instPathLen = 12;
  }

  let gramSrc: usize = alloc(131072);
  let gramLen: i32 = host_read_file(gramPath, gramPathLen, gramSrc, 131072);
  let instSrc: usize = alloc(131072);
  let instLen: i32 = host_read_file(instPath, instPathLen, instSrc, 131072);

  if (gramLen < 0 || instLen < 0) {
    let msg: ptr<u8> = "{\"grammarErrors\":[\"Failed to read grammar or instance file\"]}\n" as ptr<u8>;
    host_print(msg as usize, 62);
    return 1;
  }
  return compileAndRunDslLsp(gramSrc, gramLen, instSrc, instLen);
}

export fn compileAndRunDslLsp(gramSrc: usize, gramLen: i32, instSrc: usize, instLen: i32): i32 {
  arenaInit(32);

  let symsPtr: usize = alloc(MAX_SYMS * sizeof(Sym));
  let symCountPtr: usize = alloc(8);
  store<i32>(symCountPtr, 0);

  // Symbol 0: $accept (augmented start), Symbol 1: $eof (terminal)
  findOrAddSym(symsPtr, symCountPtr, "$accept" as usize, 7, 0);
  let eofSym: i32 = findOrAddSym(symsPtr, symCountPtr, "$eof" as usize, 4, 1);
  changetype<Sym>(symsPtr + eofSym * sizeof(Sym)).tokKind = LEX_EOF;

  let prodsPtr: usize = alloc(MAX_PRODS * sizeof(Prod));
  let prodCount: i32 = 1; // prod 0 reserved for $accept -> start

  // Parse grammar.dsl:
  // Supports:
  //   token NAME /regex/;
  //   rule lhs -> sym1 sym2 | sym3;   (or `lhs -> ...;` without `rule`)
  let errOut: usize = bufNew(4096);
  bufByte(errOut, 91); // '['
  let firstErr: i32 = 1;
  let startSym: i32 = -1;

  let pos: i32 = 0;
  while (pos < gramLen) {
    while (pos < gramLen && isWs(load<u8>(gramSrc + pos) as i32) != 0) pos++;
    if (pos >= gramLen) break;
    let ch: i32 = load<u8>(gramSrc + pos) as i32;
    if (ch == 35 || (ch == 47 && pos + 1 < gramLen && (load<u8>(gramSrc + pos + 1) as i32) == 47)) {
      while (pos < gramLen && (load<u8>(gramSrc + pos) as i32) != 10) pos++;
      continue;
    }

    // Read keyword or lhs identifier
    let wStart: i32 = pos;
    while (pos < gramLen && isIdentChar(load<u8>(gramSrc + pos) as i32) != 0) pos++;
    let wLen: i32 = pos - wStart;
    if (wLen == 0) { pos++; continue; }

    if (sliceEq(gramSrc + wStart, wLen, "token", 5)) {
      while (pos < gramLen && isWs(load<u8>(gramSrc + pos) as i32) != 0) pos++;
      let tStart: i32 = pos;
      while (pos < gramLen && isIdentChar(load<u8>(gramSrc + pos) as i32) != 0) pos++;
      let tLen: i32 = pos - tStart;
      let tSymId: i32 = findOrAddSym(symsPtr, symCountPtr, gramSrc + tStart, tLen, 1);
      while (pos < gramLen && isWs(load<u8>(gramSrc + pos) as i32) != 0) pos++;
      if (pos < gramLen && (load<u8>(gramSrc + pos) as i32) == 47) { // '/'
        pos++;
        let pStart: i32 = pos;
        while (pos < gramLen && (load<u8>(gramSrc + pos) as i32) != 47) pos++;
        let pLen: i32 = pos - pStart;
        if (pos < gramLen) pos++;
        let ts: Sym = changetype<Sym>(symsPtr + tSymId * sizeof(Sym));
        ts.patPtr = copySlice(gramSrc + pStart, pLen);
        ts.patLen = pLen;
      }
      while (pos < gramLen && (load<u8>(gramSrc + pos) as i32) != 59) pos++;
      if (pos < gramLen) pos++;
      continue;
    }

    let lhsStart: i32 = wStart;
    let lhsLen: i32 = wLen;
    if (sliceEq(gramSrc + wStart, wLen, "rule", 4)) {
      while (pos < gramLen && isWs(load<u8>(gramSrc + pos) as i32) != 0) pos++;
      lhsStart = pos;
      while (pos < gramLen && isIdentChar(load<u8>(gramSrc + pos) as i32) != 0) pos++;
      lhsLen = pos - lhsStart;
    }

    let lhsId: i32 = findOrAddSym(symsPtr, symCountPtr, gramSrc + lhsStart, lhsLen, 0);
    if (startSym < 0) startSym = lhsId;

    while (pos < gramLen && isWs(load<u8>(gramSrc + pos) as i32) != 0) pos++;
    // Expect '->' or ':'
    if (pos + 1 < gramLen && (load<u8>(gramSrc + pos) as i32) == 45 && (load<u8>(gramSrc + pos + 1) as i32) == 62) {
      pos += 2;
    } else if (pos < gramLen && (load<u8>(gramSrc + pos) as i32) == 58) {
      pos += 1;
    }

    // Parse alternatives until ';'
    let curRhs: ptr<i32> = alloc(MAX_RHS * 4) as ptr<i32>;
    let curLen: i32 = 0;
    while (pos < gramLen) {
      while (pos < gramLen && isWs(load<u8>(gramSrc + pos) as i32) != 0) pos++;
      if (pos >= gramLen) break;
      let c: i32 = load<u8>(gramSrc + pos) as i32;
      if (c == 59 || c == 124) { // ';' or '|'
        if (prodCount < MAX_PRODS) {
          let pr: Prod = changetype<Prod>(prodsPtr + prodCount * sizeof(Prod));
          pr.lhs = lhsId;
          pr.rhsLen = curLen;
          pr.rhs = alloc(MAX_RHS * 4) as ptr<i32>;
          for (let r: i32 = 0; r < curLen; r++) pr.rhs[r] = curRhs[r];
          prodCount++;
        }
        curLen = 0;
        pos++;
        if (c == 59) break;
        continue;
      }
      if (c == 34 || c == 39) { // quoted terminal "..." or '...'
        let q: i32 = c;
        pos++;
        let qStart: i32 = pos;
        while (pos < gramLen && (load<u8>(gramSrc + pos) as i32) != q) pos++;
        let qLen: i32 = pos - qStart;
        if (pos < gramLen) pos++;
        let tId: i32 = findOrAddSym(symsPtr, symCountPtr, gramSrc + qStart, qLen, 1);
        if (curLen < MAX_RHS) { curRhs[curLen] = tId; curLen++; }
        continue;
      }
      if (isIdentChar(c) != 0) {
        let sStart: i32 = pos;
        while (pos < gramLen && isIdentChar(load<u8>(gramSrc + pos) as i32) != 0) pos++;
        let sLen: i32 = pos - sStart;
        let sId: i32 = findOrAddSym(symsPtr, symCountPtr, gramSrc + sStart, sLen, 0);
        if (curLen < MAX_RHS) { curRhs[curLen] = sId; curLen++; }
        continue;
      }
      pos++;
    }
  }
  bufByte(errOut, 93); // ']'

  // Augmented start production: prod 0: $accept -> startSym
  if (startSym < 0) startSym = 0;
  let p0: Prod = changetype<Prod>(prodsPtr);
  p0.lhs = 0;
  p0.rhsLen = 1;
  p0.rhs = alloc(4) as ptr<i32>;
  p0.rhs[0] = startSym;

  let symCount: i32 = load<i32>(symCountPtr);
  // Assign DslTok kinds and register custom operators/DFAs in lexer
  let lexPtr: usize = dslNewLexer(instSrc, instLen);
  let nextCustomKind: i32 = LEX_OP_BASE;
  let termSyms: ptr<i32> = alloc(MAX_SYMS * 4) as ptr<i32>;
  let nonTermSyms: ptr<i32> = alloc(MAX_SYMS * 4) as ptr<i32>;
  let symToLocal: ptr<i32> = alloc(MAX_SYMS * 4) as ptr<i32>;
  let numTerms: i32 = 0;
  let numNonTerms: i32 = 0;

  let dfaList: ptr<usize> = alloc(MAX_SYMS * 8) as ptr<usize>;
  let dfaCount: i32 = 0;

  for (let i: i32 = 0; i < symCount; i++) {
    let s: Sym = changetype<Sym>(symsPtr + i * sizeof(Sym));
    if (s.isTerm != 0) {
      if (i == eofSym) {
        s.tokKind = LEX_EOF;
      } else if (sliceEq(s.namePtr, s.nameLen, "ID", 2) || sliceEq(s.namePtr, s.nameLen, "IDENT", 5)) {
        s.tokKind = LEX_IDENT;
        if (s.patPtr != 0) { dfaList[dfaCount] = compileRegexToDfa(s.patPtr, s.patLen, LEX_IDENT); dfaCount++; }
      } else if (sliceEq(s.namePtr, s.nameLen, "NUM", 3) || sliceEq(s.namePtr, s.nameLen, "INT", 3)) {
        s.tokKind = LEX_INT;
        if (s.patPtr != 0) { dfaList[dfaCount] = compileRegexToDfa(s.patPtr, s.patLen, LEX_INT); dfaCount++; }
      } else {
        s.tokKind = nextCustomKind++;
        if (s.patPtr != 0) {
          dfaList[dfaCount] = compileRegexToDfa(s.patPtr, s.patLen, s.tokKind);
          dfaCount++;
        } else {
          dslAddOp(lexPtr, s.namePtr, s.nameLen, s.tokKind);
        }
      }
      symToLocal[i] = numTerms;
      termSyms[numTerms] = i;
      numTerms++;
    } else {
      symToLocal[i] = numNonTerms;
      nonTermSyms[numNonTerms] = i;
      numNonTerms++;
    }
  }

  // Build LR(0) state machine
  let statesPtr: usize = alloc(MAX_STATES * 8);
  let stateCount: i32 = 1;
  let s0: ItemSet = newItemSet();
  itemSetAdd(s0, 0, 0);
  closeItemSet(s0, prodsPtr, prodCount, symsPtr);
  store<usize>(statesPtr, s0 as usize);

  let gotoTrans: ptr<i32> = alloc(MAX_STATES * MAX_SYMS * 4) as ptr<i32>;
  for (let i: i32 = 0; i < MAX_STATES * MAX_SYMS; i++) gotoTrans[i] = -1;

  let stIdx: i32 = 0;
  while (stIdx < stateCount) {
    let curSet: ItemSet = changetype<ItemSet>(load<usize>(statesPtr + stIdx * 8));
    for (let symId: i32 = 1; symId < symCount; symId++) {
      let nextSet: ItemSet = newItemSet();
      for (let it: i32 = 0; it < curSet.count; it++) {
        let pId: i32 = load<i32>((curSet.prods as usize) + ((it * 4) as usize));
        let dot: i32 = load<i32>((curSet.dots as usize) + ((it * 4) as usize));
        let pr: Prod = changetype<Prod>(prodsPtr + ((pId * sizeof(Prod)) as usize));
        if (dot < pr.rhsLen && load<i32>((pr.rhs as usize) + ((dot * 4) as usize)) == symId) {
          itemSetAdd(nextSet, pId, dot + 1);
        }
      }
      if (nextSet.count > 0) {
        closeItemSet(nextSet, prodsPtr, prodCount, symsPtr);
        let found: i32 = -1;
        for (let k: i32 = 0; k < stateCount; k++) {
          let existing: ItemSet = changetype<ItemSet>(load<usize>(statesPtr + k * 8));
          if (itemSetsEqual(existing, nextSet) != 0) { found = k; break; }
        }
        if (found < 0 && stateCount < MAX_STATES) {
          found = stateCount;
          store<usize>(statesPtr + stateCount * 8, nextSet as usize);
          stateCount++;
        }
        gotoTrans[stIdx * MAX_SYMS + symId] = found;
      }
    }
    stIdx++;
  }

  // Build GlrTable + detect & record shift/reduce and reduce/reduce conflicts
  let tblPtr: usize = alloc(sizeof(GlrTable));
  let tbl: GlrTable = changetype<GlrTable>(tblPtr);
  tbl.numStates = stateCount;
  tbl.numTerms = numTerms;
  tbl.numNonTerms = numNonTerms;
  tbl.actionPtr = alloc(stateCount * numTerms * 4 + 16);
  tbl.gotoPtr = alloc(stateCount * numNonTerms * 4 + 16);
  tbl.ruleLhsPtr = alloc(prodCount * 4 + 8);
  tbl.ruleLenPtr = alloc(prodCount * 4 + 8);
  tbl.ruleKindPtr = alloc(prodCount * 4 + 8);
  tbl.conflictPtr = alloc(4096);
  let conflictTop: i32 = 1;

  for (let p: i32 = 0; p < prodCount; p++) {
    let pr: Prod = changetype<Prod>(prodsPtr + p * sizeof(Prod));
    store<i32>(tbl.ruleLhsPtr + p * 4, symToLocal[pr.lhs]);
    store<i32>(tbl.ruleLenPtr + p * 4, pr.rhsLen);
    store<i32>(tbl.ruleKindPtr + p * 4, 100 + p);
  }

  let confJson: usize = bufNew(4096);
  bufByte(confJson, 91);
  let firstConf: i32 = 1;

  for (let s: i32 = 0; s < stateCount; s++) {
    let curSet: ItemSet = changetype<ItemSet>(load<usize>(statesPtr + s * 8));
    // Fill goto table
    for (let nt: i32 = 0; nt < numNonTerms; nt++) {
      let symId: i32 = nonTermSyms[nt];
      let target: i32 = gotoTrans[s * MAX_SYMS + symId];
      if (target >= 0) store<i32>(tbl.gotoPtr + (s * numNonTerms + nt) * 4, target);
    }
    // Fill action table with GLR conflict splitting
    for (let t: i32 = 0; t < numTerms; t++) {
      let symId: i32 = termSyms[t];
      let acts: ptr<i32> = alloc(16 * 4) as ptr<i32>;
      let actCnt: i32 = 0;

      let shiftTarget: i32 = gotoTrans[s * MAX_SYMS + symId];
      if (shiftTarget >= 0) {
        acts[actCnt] = glrAct(ACT_SHIFT, shiftTarget);
        actCnt++;
      }

      for (let it: i32 = 0; it < curSet.count; it++) {
        let pId: i32 = load<i32>((curSet.prods as usize) + ((it * 4) as usize));
        let dot: i32 = load<i32>((curSet.dots as usize) + ((it * 4) as usize));
        let pr: Prod = changetype<Prod>(prodsPtr + ((pId * sizeof(Prod)) as usize));
        if (dot == pr.rhsLen) {
          if (pId == 0 && symId == eofSym) {
            acts[actCnt] = glrAct(ACT_ACCEPT, 0);
            actCnt++;
          } else if (pId != 0) {
            acts[actCnt] = glrAct(ACT_REDUCE, pId);
            actCnt++;
          }
        }
      }

      if (actCnt == 1) {
        store<i32>(tbl.actionPtr + (s * numTerms + t) * 4, acts[0]);
      } else if (actCnt > 1) {
        let splitOff: i32 = conflictTop;
        store<i32>(tbl.conflictPtr + conflictTop * 4, actCnt);
        conflictTop++;
        for (let a: i32 = 0; a < actCnt; a++) {
          store<i32>(tbl.conflictPtr + conflictTop * 4, acts[a]);
          conflictTop++;
        }
        store<i32>(tbl.actionPtr + (s * numTerms + t) * 4, glrAct(ACT_SPLIT, splitOff));

        if (firstConf == 0) bufByte(confJson, 44);
        firstConf = 0;
        let tSym: Sym = changetype<Sym>(symsPtr + symId * sizeof(Sym));
        bufStr(confJson, "{\"state\":");
        bufI32(confJson, s);
        bufStr(confJson, ",\"term\":");
        bufJsonStr(confJson, tSym.namePtr as ptr<u8>, tSym.nameLen);
        bufStr(confJson, ",\"kind\":");
        bufStr(confJson, shiftTarget >= 0 ? "\"shift/reduce\"" : "\"reduce/reduce\"");
        bufByte(confJson, 125);
      }
    }
  }
  bufByte(confJson, 93);

  // Build termMap for glrParse
  let termMapPtr: usize = alloc(numTerms * 4 + 8);
  for (let t: i32 = 0; t < numTerms; t++) {
    let s: Sym = changetype<Sym>(symsPtr + termSyms[t] * sizeof(Sym));
    store<i32>(termMapPtr + t * 4, s.tokKind);
  }

  // Tokenize instance.txt
  dslTokenize(lexPtr);
  let arenaPtr: usize = cstNewArena(instSrc, instLen, 1024);
  let rootNode: i32 = glrParse(tblPtr, lexPtr, arenaPtr, termMapPtr, numTerms);

  // Emit JSON result
  let out: usize = bufNew(32768);
  bufStr(out, "{\"grammarErrors\":");
  bufBytes(out, changetype<Buf>(errOut).data, bufLen(errOut));
  bufStr(out, ",\"states\":");
  bufI32(out, stateCount);
  bufStr(out, ",\"dfaCount\":");
  bufI32(out, dfaCount);
  bufStr(out, ",\"conflicts\":");
  bufBytes(out, changetype<Buf>(confJson).data, bufLen(confJson));

  bufStr(out, ",\"tokens\":[");
  let ti: i32 = 0;
  let firstTok: i32 = 1;
  let lcAddr: usize = alloc(8);
  let lc: ptr<i32> = lcAddr as ptr<i32>;
  while (ti < 256) {
    let tok: DslTok = changetype<DslTok>(dslTokAt(lexPtr, ti));
    if (tok.kind == LEX_EOF) break;
    if (firstTok == 0) bufByte(out, 44);
    firstTok = 0;
    lineColAt(instSrc, tok.start, lc, (lcAddr + 4) as ptr<i32>);
    bufStr(out, "{\"kind\":");
    bufI32(out, tok.kind);
    bufStr(out, ",\"text\":");
    bufJsonStr(out, (instSrc + tok.start) as ptr<u8>, tok.end - tok.start);
    bufStr(out, ",\"line\":");
    bufI32(out, lc[0]);
    bufStr(out, ",\"col\":");
    bufI32(out, lc[1]);
    bufByte(out, 125);
    ti++;
  }
  bufByte(out, 93);

  bufStr(out, ",\"parseErrors\":[");
  let firstPE: ptr<i32> = alloc(4) as ptr<i32>;
  firstPE[0] = 1;
  collectParseErrors(out, arenaPtr, rootNode, instSrc, firstPE, 0);
  bufByte(out, 93);

  bufStr(out, ",\"cst\":");
  emitCstJson(out, arenaPtr, rootNode, instSrc, symsPtr, prodsPtr, 0);
  bufStr(out, "}\n");

  host_print(changetype<Buf>(out).data as usize, bufLen(out));
  return 0;
}
