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

const MAX_SYMS: i32 = 2048;
const MAX_PRODS: i32 = 4096;
const MAX_RHS: i32 = 32;
const MAX_STATES: i32 = 8192;
const MAX_ITEMS: i32 = 1024;
const MAX_FIELDS: i32 = 256;
const RK_ANON_BIT: i32 = 0x40000000;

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
  fieldPtrs: usize;
  fieldLens: ptr<i32>;
  fieldCount: i32;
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

@unsafe
function internFieldName(gc: GlrComp, ptr: usize, len: i32): i32 {
  for (let i: i32 = 0; i < gc.fieldCount; i++) {
    let ep: usize = load<usize>(gc.fieldPtrs + ((i * 8) as usize));
    if (symStrEq(ep, gc.fieldLens[i], ptr, len)) return i + 1;
  }
  if (gc.fieldCount >= MAX_FIELDS - 1) return 0;
  let idx: i32 = gc.fieldCount;
  gc.fieldCount += 1;
  store<usize>(gc.fieldPtrs + ((idx * 8) as usize), ptr);
  gc.fieldLens[idx] = len;
  return idx + 1;
}

@unsafe
function isAnonHelperSym(gc: GlrComp, symId: i32): bool {
  if (symId < 0 || symId >= gc.symCount) return false;
  let s: GSym = changetype<GSym>(gc.symsPtr + ((symId * sizeof(GSym)) as usize));
  if (s.isTerm != 0 || s.nameLen < 3) return false;
  return (load<u8>(s.namePtr) as i32) == 95 &&
    (load<u8>(s.namePtr + 1) as i32) == 95 &&
    (load<u8>(s.namePtr + 2) as i32) == 104;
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
  p.cstKind = (isAnonHelperSym(gc, lhs) && (cstKind & RK_ANON_BIT) == 0) ? (cstKind | RK_ANON_BIT) : cstKind;
  p.prec = prec;
  p.assoc = assoc;
  gc.prodCount += 1;
}

function addProdArr(gc: GlrComp, lhs: i32, syms: ptr<i32>, len: i32): void {
  addProd(gc, lhs, syms, len, 100 + lhs, 0, 0);
}

function addProd1(gc: GlrComp, lhs: i32, s0: i32): void {
  let r: ptr<i32> = alloc(4) as ptr<i32>;
  r[0] = s0;
  addProd(gc, lhs, r, 1, 100 + lhs, 0, 0);
}

function addProd2(gc: GlrComp, lhs: i32, s0: i32, s1: i32): void {
  let r: ptr<i32> = alloc(8) as ptr<i32>;
  r[0] = s0; r[1] = s1;
  addProd(gc, lhs, r, 2, 100 + lhs, 0, 0);
}

function addProd3(gc: GlrComp, lhs: i32, s0: i32, s1: i32, s2: i32): void {
  let r: ptr<i32> = alloc(12) as ptr<i32>;
  r[0] = s0; r[1] = s1; r[2] = s2;
  addProd(gc, lhs, r, 3, 100 + lhs, 0, 0);
}

function addProd4(gc: GlrComp, lhs: i32, s0: i32, s1: i32, s2: i32, s3: i32): void {
  let r: ptr<i32> = alloc(16) as ptr<i32>;
  r[0] = s0; r[1] = s1; r[2] = s2; r[3] = s3;
  addProd(gc, lhs, r, 4, 100 + lhs, 0, 0);
}

function addProd0(gc: GlrComp, lhs: i32): void {
  let r: ptr<i32> = alloc(4) as ptr<i32>;
  addProd(gc, lhs, r, 0, 100 + lhs, 0, 0);
}

@unsafe
function lowerXmlRules(gc: GlrComp, nameSym: i32): i32 {
  let docSym: i32 = newHelperNonTerm(gc);
  let optPrologSym: i32 = newHelperNonTerm(gc);
  let prologSym: i32 = newHelperNonTerm(gc);
  let elemsSym: i32 = newHelperNonTerm(gc);
  let elemSym: i32 = internSym(gc, "xml_elem" as ptr<u8> as usize, 8, 0, 0);
  let attrsSym: i32 = newHelperNonTerm(gc);
  let attrSym: i32 = internSym(gc, "xml_attr" as ptr<u8> as usize, 8, 0, 0);
  let contentsSym: i32 = newHelperNonTerm(gc);
  let contentSym: i32 = newHelperNonTerm(gc);
  let closeTagSym: i32 = newHelperNonTerm(gc);

  let tokLt: i32 = internTermStr(gc, "<" as ptr<u8> as usize, 1);
  let tokGt: i32 = internTermStr(gc, ">" as ptr<u8> as usize, 1);
  let tokEq: i32 = internTermStr(gc, "=" as ptr<u8> as usize, 1);
  let tokClose: i32 = internTermStr(gc, "</" as ptr<u8> as usize, 2);
  let tokSelfClose: i32 = internTermStr(gc, "/>" as ptr<u8> as usize, 2);
  let tokPiOpen: i32 = internTermStr(gc, "<?" as ptr<u8> as usize, 2);
  let tokPiClose: i32 = internTermStr(gc, "?>" as ptr<u8> as usize, 2);
  let tokStr: i32 = internSym(gc, "str_lit" as ptr<u8> as usize, 7, 1, LEX_STR);
  let tokInt: i32 = internSym(gc, "int_lit" as ptr<u8> as usize, 7, 1, LEX_INT);
  let tokFlt: i32 = internSym(gc, "float_lit" as ptr<u8> as usize, 9, 1, LEX_FLOAT);

  // xml_attr -> nameSym "=" str_lit
  addProd3(gc, attrSym, nameSym, tokEq, tokStr);
  addProd2(gc, attrsSym, attrsSym, attrSym);
  addProd0(gc, attrsSym);

  // xml_prolog -> "<?" nameSym xml_attrs "?>"
  addProd4(gc, prologSym, tokPiOpen, nameSym, attrsSym, tokPiClose);
  addProd1(gc, optPrologSym, prologSym);
  addProd0(gc, optPrologSym);

  // closeTag -> "</" nameSym ">"
  addProd3(gc, closeTagSym, tokClose, nameSym, tokGt);

  // xml_elem -> "<" nameSym attrs "/>" | "<" nameSym attrs ">" contents closeTag
  addProd4(gc, elemSym, tokLt, nameSym, attrsSym, tokSelfClose);
  let elemOpen: ptr<i32> = alloc(24) as ptr<i32>;
  elemOpen[0] = tokLt; elemOpen[1] = nameSym; elemOpen[2] = attrsSym;
  elemOpen[3] = tokGt; elemOpen[4] = contentsSym; elemOpen[5] = closeTagSym;
  addProdArr(gc, elemSym, elemOpen, 6);

  addProd1(gc, contentSym, elemSym);
  addProd1(gc, contentSym, nameSym);
  addProd1(gc, contentSym, tokInt);
  addProd1(gc, contentSym, tokFlt);
  addProd1(gc, contentSym, tokStr);
  addProd2(gc, contentsSym, contentsSym, contentSym);
  addProd0(gc, contentsSym);

  addProd2(gc, elemsSym, elemsSym, elemSym);
  addProd0(gc, elemsSym);

  addProd2(gc, docSym, optPrologSym, elemsSym);
  return docSym;
}

@unsafe
function lowerJsonRules(gc: GlrComp): i32 {
  let docSym: i32 = newHelperNonTerm(gc);
  let valSym: i32 = internSym(gc, "json_val" as ptr<u8> as usize, 8, 0, 0);
  let objSym: i32 = internSym(gc, "json_obj" as ptr<u8> as usize, 8, 0, 0);
  let optPairsSym: i32 = newHelperNonTerm(gc);
  let pairsSym: i32 = newHelperNonTerm(gc);
  let pairSym: i32 = internSym(gc, "json_pair" as ptr<u8> as usize, 9, 0, 0);
  let arrSym: i32 = internSym(gc, "json_arr" as ptr<u8> as usize, 8, 0, 0);
  let optElemsSym: i32 = newHelperNonTerm(gc);
  let elemsSym: i32 = newHelperNonTerm(gc);

  let tokLBrace: i32 = internTermStr(gc, "{" as ptr<u8> as usize, 1);
  let tokRBrace: i32 = internTermStr(gc, "}" as ptr<u8> as usize, 1);
  let tokLBrack: i32 = internTermStr(gc, "[" as ptr<u8> as usize, 1);
  let tokRBrack: i32 = internTermStr(gc, "]" as ptr<u8> as usize, 1);
  let tokColon: i32 = internTermStr(gc, ":" as ptr<u8> as usize, 1);
  let tokComma: i32 = internTermStr(gc, "," as ptr<u8> as usize, 1);
  let tokMinus: i32 = internTermStr(gc, "-" as ptr<u8> as usize, 1);
  let tokTrue: i32 = internTermStr(gc, "true" as ptr<u8> as usize, 4);
  let tokFalse: i32 = internTermStr(gc, "false" as ptr<u8> as usize, 5);
  let tokNull: i32 = internTermStr(gc, "null" as ptr<u8> as usize, 4);
  let tokStr: i32 = internSym(gc, "str_lit" as ptr<u8> as usize, 7, 1, LEX_STR);
  let tokInt: i32 = internSym(gc, "int_lit" as ptr<u8> as usize, 7, 1, LEX_INT);
  let tokFlt: i32 = internSym(gc, "float_lit" as ptr<u8> as usize, 9, 1, LEX_FLOAT);

  addProd3(gc, pairSym, tokStr, tokColon, valSym);
  addProd1(gc, pairsSym, pairSym);
  addProd3(gc, pairsSym, pairsSym, tokComma, pairSym);
  addProd1(gc, optPairsSym, pairsSym);
  addProd0(gc, optPairsSym);
  addProd3(gc, objSym, tokLBrace, optPairsSym, tokRBrace);

  addProd1(gc, elemsSym, valSym);
  addProd3(gc, elemsSym, elemsSym, tokComma, valSym);
  addProd1(gc, optElemsSym, elemsSym);
  addProd0(gc, optElemsSym);
  addProd3(gc, arrSym, tokLBrack, optElemsSym, tokRBrack);

  addProd1(gc, valSym, objSym);
  addProd1(gc, valSym, arrSym);
  addProd1(gc, valSym, tokStr);
  addProd1(gc, valSym, tokInt);
  addProd1(gc, valSym, tokFlt);
  addProd2(gc, valSym, tokMinus, tokInt);
  addProd2(gc, valSym, tokMinus, tokFlt);
  addProd1(gc, valSym, tokTrue);
  addProd1(gc, valSym, tokFalse);
  addProd1(gc, valSym, tokNull);

  addProd1(gc, docSym, valSym);
  return docSym;
}

@unsafe
function lowerCardDeckRules(gc: GlrComp): i32 {
  let docSym: i32 = newHelperNonTerm(gc);
  let itemsSym: i32 = newHelperNonTerm(gc);
  let itemSym: i32 = newHelperNonTerm(gc);
  let dirSym: i32 = newHelperNonTerm(gc);
  let elemSym: i32 = newHelperNonTerm(gc);
  let argsSym: i32 = newHelperNonTerm(gc);
  let argSym: i32 = newHelperNonTerm(gc);

  let tokDot: i32 = internTermStr(gc, "." as ptr<u8> as usize, 1);
  let tokEq: i32 = internTermStr(gc, "=" as ptr<u8> as usize, 1);
  let tokId: i32 = internSym(gc, "ident" as ptr<u8> as usize, 5, 1, LEX_IDENT);
  let tokStr: i32 = internSym(gc, "str_lit" as ptr<u8> as usize, 7, 1, LEX_STR);
  let tokInt: i32 = internSym(gc, "int_lit" as ptr<u8> as usize, 7, 1, LEX_INT);
  let tokFlt: i32 = internSym(gc, "float_lit" as ptr<u8> as usize, 9, 1, LEX_FLOAT);

  addProd1(gc, argSym, tokFlt);
  addProd1(gc, argSym, tokInt);
  addProd1(gc, argSym, tokStr);
  addProd1(gc, argSym, tokId);
  addProd3(gc, argSym, tokId, tokEq, tokFlt);
  addProd3(gc, argSym, tokId, tokEq, tokInt);
  addProd3(gc, argSym, tokId, tokEq, tokStr);
  addProd3(gc, argSym, tokId, tokEq, tokId);
  addProd2(gc, argsSym, argsSym, argSym);
  addProd0(gc, argsSym);

  addProd3(gc, dirSym, tokDot, tokId, argsSym);
  addProd2(gc, elemSym, tokId, argsSym);
  addProd1(gc, itemSym, dirSym);
  addProd1(gc, itemSym, elemSym);
  addProd2(gc, itemsSym, itemsSym, itemSym);
  addProd0(gc, itemsSym);
  addProd1(gc, docSym, itemsSym);
  return docSym;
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
    if (symLitEq(namePtr, n.nameLen, "field")) {
      let a1: usize = n.leftPtr;
      let a2: usize = a1 != 0 ? changetype<SymNode>(reloc(a1, gc.delta)).nextPtr : 0;
      let fid: i32 = 0;
      if (a1 != 0) {
        let fNode: SymNode = changetype<SymNode>(reloc(a1, gc.delta));
        if (fNode.nameLen > 0) fid = internFieldName(gc, reloc(fNode.namePtr, gc.delta), fNode.nameLen);
      }
      let innerSym: i32 = lowerSymToBnf(gc, a2, precLevel, assocLevel);
      if (fid <= 0) return innerSym;
      let hf: i32 = newHelperNonTerm(gc);
      let rf: ptr<i32> = alloc(4) as ptr<i32>;
      rf[0] = innerSym;
      addProd(gc, hf, rf, 1, (100 + hf) | RK_ANON_BIT | (fid << 16), precLevel, assocLevel);
      return hf;
    }
    if (symLitEq(namePtr, n.nameLen, "semanticToken")) {
      let a1: usize = n.leftPtr;
      let a2: usize = a1 != 0 ? changetype<SymNode>(reloc(a1, gc.delta)).nextPtr : 0;
      return lowerSymToBnf(gc, a2, precLevel, assocLevel);
    }
    if (symLitEq(namePtr, n.nameLen, "token")) return lowerSymToBnf(gc, n.leftPtr, precLevel, assocLevel);
    if (symLitEq(namePtr, n.nameLen, "xmlRules")) {
      let nameSym: i32 = n.leftPtr != 0
        ? lowerSymToBnf(gc, n.leftPtr, 0, 0)
        : internSym(gc, "ident" as ptr<u8> as usize, 5, 1, LEX_IDENT);
      return lowerXmlRules(gc, nameSym);
    }
    if (symLitEq(namePtr, n.nameLen, "jsonRules")) return lowerJsonRules(gc);
    if (symLitEq(namePtr, n.nameLen, "cardDeckRules")) return lowerCardDeckRules(gc);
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
  return buildGlrFromRulesEx(rulesFirstExpr, 0, srcPtr, srcLen, baseDelta);
}

@unsafe
function buildGlrFromRulesEx(
  rulesFirstExpr: usize,
  formatsFirstExpr: usize,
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
  gc.fieldPtrs = alloc(MAX_FIELDS * 8);
  gc.fieldLens = alloc(MAX_FIELDS * 4) as ptr<i32>;
  gc.fieldCount = 0;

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

  let effectiveStart: i32 = startSym;
  if (formatsFirstExpr != 0) {
    let dispSym: i32 = internSym(gc, "__fmt_dispatch" as ptr<u8> as usize, 14, 0, 0);
    addProd1(gc, dispSym, startSym);
    let fCur: usize = formatsFirstExpr;
    while (fCur != 0) {
      let fs: SymNode = changetype<SymNode>(reloc(fCur, baseDelta));
      if (fs.kind == NK_ASSIGN && fs.leftPtr != 0 && fs.rightPtr != 0) {
        let fLhs: SymNode = changetype<SymNode>(reloc(fs.leftPtr, baseDelta));
        let fRhs: SymNode = changetype<SymNode>(reloc(fs.rightPtr, baseDelta));
        if (fLhs.kind == NK_IDENT && fRhs.kind == NK_IDENT) {
          let fb: usize = bufNew(64);
          bufStr(fb, "__FMT_");
          bufBytes(fb, reloc(fLhs.namePtr, baseDelta) as ptr<u8>, fLhs.nameLen);
          bufStr(fb, "__");
          let markSym: i32 = internTermStr(gc, changetype<Buf>(fb).data as usize, bufLen(fb));
          let tgtSym: i32 = internSym(gc, reloc(fRhs.namePtr, baseDelta), fRhs.nameLen, 0, 0);
          addProd2(gc, dispSym, markSym, tgtSym);
        }
      }
      fCur = fs.nextPtr;
    }
    effectiveStart = dispSym;
  }

  let p0: GProd = changetype<GProd>(gc.prodsPtr);
  p0.lhs = 0;
  p0.rhsLen = 1;
  p0.rhs = alloc(4) as ptr<i32>;
  p0.rhs[0] = effectiveStart;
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

  let symStride: i32 = gc.symCount;
  let gotoTrans: ptr<i32> = alloc(MAX_STATES * symStride * 4) as ptr<i32>;
  for (let i: i32 = 0; i < MAX_STATES * symStride; i++) gotoTrans[i] = -1;

  let candSet: GItemSet = newItemSet();
  let stIdx: i32 = 0;
  while (stIdx < stateCount) {
    let curSet: GItemSet = changetype<GItemSet>(load<usize>(statesPtr + ((stIdx * 8) as usize)));
    for (let symId: i32 = 1; symId < gc.symCount; symId++) {
      candSet.count = 0;
      for (let it: i32 = 0; it < curSet.count; it++) {
        let pId: i32 = load<i32>((curSet.prods as usize) + ((it * 4) as usize));
        let dot: i32 = load<i32>((curSet.dots as usize) + ((it * 4) as usize));
        let pr: GProd = changetype<GProd>(gc.prodsPtr + ((pId * sizeof(GProd)) as usize));
        if (dot < pr.rhsLen && load<i32>((pr.rhs as usize) + ((dot * 4) as usize)) == symId) itemSetAdd(candSet, pId, dot + 1);
      }
      if (candSet.count > 0) {
        closeItemSet(candSet, gc);
        let found: i32 = -1;
        for (let k: i32 = 0; k < stateCount; k++) {
          let ex: GItemSet = changetype<GItemSet>(load<usize>(statesPtr + ((k * 8) as usize)));
          if (itemSetsEqual(ex, candSet) != 0) { found = k; break; }
        }
        if (found < 0 && stateCount < MAX_STATES) {
          found = stateCount;
          let savedSet: GItemSet = changetype<GItemSet>(alloc(sizeof(GItemSet)));
          savedSet.count = candSet.count;
          savedSet.prods = alloc(candSet.count * 4) as ptr<i32>;
          savedSet.dots = alloc(candSet.count * 4) as ptr<i32>;
          for (let ci: i32 = 0; ci < candSet.count; ci++) {
            savedSet.prods[ci] = candSet.prods[ci];
            savedSet.dots[ci] = candSet.dots[ci];
          }
          store<usize>(statesPtr + ((stateCount * 8) as usize), savedSet as usize);
          stateCount += 1;
        }
        gotoTrans[stIdx * symStride + symId] = found;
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
  tbl.conflictPtr = alloc(262144);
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

  // Compute nullable, FIRST, and FOLLOW bitsets (32 x 32-bit words = 1024 terminals)
  let nullable: ptr<i32> = alloc(MAX_SYMS * 4) as ptr<i32>;
  let firstSet: ptr<i32> = alloc(MAX_SYMS * 128) as ptr<i32>;
  let followSet: ptr<i32> = alloc(MAX_SYMS * 128) as ptr<i32>;
  for (let i: i32 = 0; i < numTerms; i++) {
    let sId: i32 = termSyms[i];
    firstSet[sId * 32 + (i >> 5)] |= 1 << (i & 31);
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
        for (let w: i32 = 0; w < 32; w++) {
          let before: i32 = firstSet[lhs * 32 + w];
          let after: i32 = before | firstSet[sym * 32 + w];
          if (after != before) { firstSet[lhs * 32 + w] = after; fChanged = 1; }
        }
        if (nullable[sym] == 0) { allNull = 0; break; }
      }
      if (allNull != 0 && nullable[lhs] == 0) { nullable[lhs] = 1; fChanged = 1; }
    }
  }
  let eofLocal: i32 = symToLocal[1];
  followSet[0 * 32 + (eofLocal >> 5)] |= 1 << (eofLocal & 31);
  followSet[effectiveStart * 32 + (eofLocal >> 5)] |= 1 << (eofLocal & 31);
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
          for (let w: i32 = 0; w < 32; w++) {
            let before: i32 = followSet[B * 32 + w];
            let after: i32 = before | firstSet[sym * 32 + w];
            if (after != before) { followSet[B * 32 + w] = after; fChanged = 1; }
          }
          if (nullable[sym] == 0) { tailNull = 0; break; }
        }
        if (tailNull != 0) {
          for (let w: i32 = 0; w < 32; w++) {
            let before: i32 = followSet[B * 32 + w];
            let after: i32 = before | followSet[lhs * 32 + w];
            if (after != before) { followSet[B * 32 + w] = after; fChanged = 1; }
          }
        }
      }
    }
  }

  let acts: ptr<i32> = alloc(64 * 4) as ptr<i32>;
  let redProds: ptr<i32> = alloc(64 * 4) as ptr<i32>;
  for (let s: i32 = 0; s < stateCount; s++) {
    let curSet: GItemSet = changetype<GItemSet>(load<usize>(statesPtr + ((s * 8) as usize)));
    for (let nt: i32 = 0; nt < numNonTerms; nt++) {
      let target: i32 = gotoTrans[s * symStride + nonTermSyms[nt]];
      if (target >= 0) store<i32>(tbl.gotoPtr + (((s * numNonTerms + nt) * 4) as usize), target);
    }
    for (let t: i32 = 0; t < numTerms; t++) {
      let symId: i32 = termSyms[t];
      let actCnt: i32 = 0;
      let shiftTarget: i32 = gotoTrans[s * symStride + symId];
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
      let redCnt: i32 = 0;
      let acceptFound: i32 = 0;
      for (let it: i32 = 0; it < curSet.count; it++) {
        let pId: i32 = load<i32>((curSet.prods as usize) + ((it * 4) as usize));
        let dotR: i32 = load<i32>((curSet.dots as usize) + ((it * 4) as usize));
        let pr: GProd = changetype<GProd>(gc.prodsPtr + ((pId * sizeof(GProd)) as usize));
        if (dotR == pr.rhsLen) {
          if (pId == 0 && symId == 1) { acceptFound = 1; }
          else if (pId != 0 && ((followSet[pr.lhs * 32 + (t >> 5)] >> (t & 31)) & 1) != 0) {
            if (redCnt < 64) { redProds[redCnt] = pId; redCnt += 1; }
          }
        }
      }
      let keepShift: i32 = shiftTarget >= 0 ? 1 : 0;
      let tSym: GSym = changetype<GSym>(gc.symsPtr + ((symId * sizeof(GSym)) as usize));
      let preferElseShift: bool = shiftTarget >= 0 && symLitEq(tSym.namePtr, tSym.nameLen, "else");
      if (acceptFound != 0 && actCnt < 64) { acts[actCnt] = glrAct(ACT_ACCEPT, 0); actCnt += 1; }
      for (let ri: i32 = 0; ri < redCnt; ri++) {
        if (preferElseShift) continue;
        let rp: i32 = redProds[ri];
        let rpr: GProd = changetype<GProd>(gc.prodsPtr + ((rp * sizeof(GProd)) as usize));
        if (shiftTarget >= 0 && maxShiftPrec > 0 && rpr.prec > 0 && rpr.assoc != 2) {
          if (maxShiftPrec > rpr.prec) continue;
          if (maxShiftPrec == rpr.prec && rpr.assoc == 1) continue;
          keepShift = 0;
        }
        if (actCnt < 64) {
          acts[actCnt] = glrAct(ACT_REDUCE, rp);
          actCnt += 1;
        }
      }
      if (keepShift != 0 && actCnt < 64) { acts[actCnt] = glrAct(ACT_SHIFT, shiftTarget); actCnt += 1; }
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
  let formatsFirstExpr: usize = 0;
  let relSymPtr: usize = symPtr + baseDelta;
  for (let i: i32 = 0; i < symCount; i++) {
    let hdr: SymBlockHeader = changetype<SymBlockHeader>(relSymPtr + ((i * 24) as usize));
    let bnm: usize = reloc(hdr.blkPtr, baseDelta);
    if (symLitEq(bnm, hdr.blkLen, "rules") && rulesFirstExpr == 0) {
      rulesFirstExpr = hdr.firstExpr;
    } else if (symLitEq(bnm, hdr.blkLen, "formats") && formatsFirstExpr == 0) {
      formatsFirstExpr = hdr.firstExpr;
    }
  }
  if (rulesFirstExpr == 0) return -2;

  let resPtr: usize = buildGlrFromRulesEx(rulesFirstExpr, formatsFirstExpr, srcPtr, srcLen, baseDelta);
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

function encodeB64(v: i32): i32 {
  if (v < 26) return 65 + v;
  if (v < 52) return 71 + v;
  if (v < 62) return v - 4;
  return v == 62 ? 43 : 47;
}

function bufVlq64(b: usize, val: i32): void {
  let u: i32 = val;
  while (true) {
    let chunk: i32 = u & 31;
    u = (u >> 5) & 0x07ffffff;
    if (u != 0) chunk = chunk | 32;
    bufByte(b, encodeB64(chunk));
    if (u == 0) break;
  }
}

@unsafe
function emitSparseHexCall(out: usize, ptrName: ptr<u8>, dataPtr: usize, wordCount: i32): void {
  let inChunk: i32 = 0;
  let prevIdx: i32 = 0;
  let chunkStartPrev: i32 = 0;
  let chunkStrStart: i32 = 0;
  for (let i: i32 = 0; i < wordCount; i++) {
    let v: i32 = load<i32>(dataPtr + ((i * 4) as usize));
    if (v == 0) continue;
    if (inChunk == 0) {
      chunkStartPrev = prevIdx;
      bufStr(out, "  decodeSparseVlq(\"");
      chunkStrStart = bufLen(out);
    }
    bufVlq64(out, i - prevIdx);
    prevIdx = i;
    let hi8: i32 = (v >> 24) & 0xff;
    let lo24: i32 = v & 0xffffff;
    if (hi8 == 0) {
      bufVlq64(out, lo24 << 1);
    } else {
      bufVlq64(out, (lo24 << 1) | 1);
      bufVlq64(out, hi8);
    }
    inChunk += 1;
    if (inChunk >= 512) {
      let sLen: i32 = bufLen(out) - chunkStrStart;
      bufStr(out, "\" as usize, ");
      bufI32(out, sLen);
      bufStr(out, ", ");
      bufStr(out, ptrName);
      bufStr(out, ", ");
      bufI32(out, chunkStartPrev);
      bufStr(out, ");\n");
      inChunk = 0;
    }
  }
  if (inChunk > 0) {
    let sLen: i32 = bufLen(out) - chunkStrStart;
    bufStr(out, "\" as usize, ");
    bufI32(out, sLen);
    bufStr(out, ", ");
    bufStr(out, ptrName);
    bufStr(out, ", ");
    bufI32(out, chunkStartPrev);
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

@unsafe
function bufPascalIdent(b: usize, p: usize, len: i32): void {
  let capNext: bool = true;
  for (let i: i32 = 0; i < len; i++) {
    let c: i32 = load<u8>(p + (i as usize)) as i32;
    if (c == 95) {
      capNext = true;
      continue;
    }
    if (capNext && c >= 97 && c <= 122) c -= 32;
    else if (!capNext && c >= 65 && c <= 90) c += 32;
    bufByte(b, c);
    capNext = false;
  }
}

@unsafe
function emitAotLexerDirectives(out: usize, lexerFirstExpr: usize, baseDelta: usize): void {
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
        bufStr(out, "  dslSetCaseInsensitive(lexPtr, "); bufI32(out, val); bufStr(out, ");\n");
      } else if (symLitEq(lnm, lhs.nameLen, "defaultComments")) {
        bufStr(out, "  dslSetDefaultComments(lexPtr, "); bufI32(out, val); bufStr(out, ");\n");
      } else if (symLitEq(lnm, lhs.nameLen, "singleQuoteIdent")) {
        bufStr(out, "  dslSetSingleQuoteIdent(lexPtr, "); bufI32(out, val); bufStr(out, ");\n");
      } else if (symLitEq(lnm, lhs.nameLen, "lineComment")) {
        if (rhs.kind == NK_STR && rhs.nameLen > 0) {
          bufStr(out, "  dslAddLineComment(lexPtr, ");
          bufJsonStr(out, reloc(rhs.namePtr, baseDelta) as ptr<u8>, rhs.nameLen);
          bufStr(out, " as usize, "); bufI32(out, rhs.nameLen); bufStr(out, ", 0);\n");
        } else if (rhs.kind == NK_CALL && rhs.leftPtr != 0) {
          let a1: SymNode = changetype<SymNode>(reloc(rhs.leftPtr, baseDelta));
          let col0: i32 = a1.nextPtr != 0 ? readSymBoolOrInt(a1.nextPtr, baseDelta) : 1;
          if (a1.nameLen > 0) {
            bufStr(out, "  dslAddLineComment(lexPtr, ");
            bufJsonStr(out, reloc(a1.namePtr, baseDelta) as ptr<u8>, a1.nameLen);
            bufStr(out, " as usize, "); bufI32(out, a1.nameLen); bufStr(out, ", "); bufI32(out, col0); bufStr(out, ");\n");
          }
        }
      } else if (symLitEq(lnm, lhs.nameLen, "blockComment") && rhs.kind == NK_CALL && rhs.leftPtr != 0) {
        let a1: SymNode = changetype<SymNode>(reloc(rhs.leftPtr, baseDelta));
        if (a1.nextPtr != 0) {
          let a2: SymNode = changetype<SymNode>(reloc(a1.nextPtr, baseDelta));
          if (a1.nameLen > 0 && a2.nameLen > 0) {
            bufStr(out, "  dslAddBlockComment(lexPtr, ");
            bufJsonStr(out, reloc(a1.namePtr, baseDelta) as ptr<u8>, a1.nameLen);
            bufStr(out, " as usize, "); bufI32(out, a1.nameLen); bufStr(out, ", ");
            bufJsonStr(out, reloc(a2.namePtr, baseDelta) as ptr<u8>, a2.nameLen);
            bufStr(out, " as usize, "); bufI32(out, a2.nameLen); bufStr(out, ");\n");
          }
        }
      }
    } else if (sn.kind == NK_CALL) {
      let cnm: usize = reloc(sn.namePtr, baseDelta);
      if (symLitEq(cnm, sn.nameLen, "lineComment") && sn.leftPtr != 0) {
        let a1: SymNode = changetype<SymNode>(reloc(sn.leftPtr, baseDelta));
        let col0: i32 = a1.nextPtr != 0 ? readSymBoolOrInt(a1.nextPtr, baseDelta) : 0;
        if (a1.nameLen > 0) {
          bufStr(out, "  dslAddLineComment(lexPtr, ");
          bufJsonStr(out, reloc(a1.namePtr, baseDelta) as ptr<u8>, a1.nameLen);
          bufStr(out, " as usize, "); bufI32(out, a1.nameLen); bufStr(out, ", "); bufI32(out, col0); bufStr(out, ");\n");
        }
      } else if (symLitEq(cnm, sn.nameLen, "blockComment") && sn.leftPtr != 0) {
        let a1: SymNode = changetype<SymNode>(reloc(sn.leftPtr, baseDelta));
        if (a1.nextPtr != 0) {
          let a2: SymNode = changetype<SymNode>(reloc(a1.nextPtr, baseDelta));
          if (a1.nameLen > 0 && a2.nameLen > 0) {
            bufStr(out, "  dslAddBlockComment(lexPtr, ");
            bufJsonStr(out, reloc(a1.namePtr, baseDelta) as ptr<u8>, a1.nameLen);
            bufStr(out, " as usize, "); bufI32(out, a1.nameLen); bufStr(out, ", ");
            bufJsonStr(out, reloc(a2.namePtr, baseDelta) as ptr<u8>, a2.nameLen);
            bufStr(out, " as usize, "); bufI32(out, a2.nameLen); bufStr(out, ");\n");
          }
        }
      } else if (symLitEq(cnm, sn.nameLen, "caseInsensitive") && sn.leftPtr != 0) {
        bufStr(out, "  dslSetCaseInsensitive(lexPtr, "); bufI32(out, readSymBoolOrInt(sn.leftPtr, baseDelta)); bufStr(out, ");\n");
      } else if (symLitEq(cnm, sn.nameLen, "defaultComments") && sn.leftPtr != 0) {
        bufStr(out, "  dslSetDefaultComments(lexPtr, "); bufI32(out, readSymBoolOrInt(sn.leftPtr, baseDelta)); bufStr(out, ");\n");
      } else if (symLitEq(cnm, sn.nameLen, "singleQuoteIdent") && sn.leftPtr != 0) {
        bufStr(out, "  dslSetSingleQuoteIdent(lexPtr, "); bufI32(out, readSymBoolOrInt(sn.leftPtr, baseDelta)); bufStr(out, ");\n");
      }
    }
    lCur = rawStmt.nextPtr;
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
  let lexerFirstExpr: usize = 0;
  let formatsFirstExpr: usize = 0;
  let relSymPtr: usize = symPtr + baseDelta;
  for (let i: i32 = 0; i < symCount; i++) {
    let hdr: SymBlockHeader = changetype<SymBlockHeader>(relSymPtr + ((i * 24) as usize));
    let blkName: usize = reloc(hdr.blkPtr, baseDelta);
    if (symLitEq(blkName, hdr.blkLen, "rules") && rulesFirstExpr == 0) {
      rulesFirstExpr = hdr.firstExpr;
    } else if ((symLitEq(blkName, hdr.blkLen, "lexer") || symLitEq(blkName, hdr.blkLen, "extras")) && lexerFirstExpr == 0) {
      lexerFirstExpr = hdr.firstExpr;
    } else if (symLitEq(blkName, hdr.blkLen, "formats") && formatsFirstExpr == 0) {
      formatsFirstExpr = hdr.firstExpr;
    }
  }
  if (rulesFirstExpr == 0) return -2;

  let resPtr: usize = buildGlrFromRulesEx(rulesFirstExpr, formatsFirstExpr, 0, 0, baseDelta);
  if (resPtr == 0) return -3;
  let res: GlrBuildResult = changetype<GlrBuildResult>(resPtr);
  let gc: GlrComp = changetype<GlrComp>(res.gcPtr);
  let tbl: GlrTable = changetype<GlrTable>(res.tblPtr);

  let out: usize = bufNew(2097152);
  bufStr(out, "// Auto-generated idiomatic ModelScript AOT GLR parser (delta-VLQ64 tables)\n");
  bufStr(out, "import { alloc, arenaInit } from \"../stage0/arena\";\n");
  bufStr(out, "import { dslAddBlockComment, dslAddKeyword, dslAddKeywordLang, dslAddLineComment, dslAddOp, dslNewLexer, dslSetCaseInsensitive, dslSetDefaultComments, dslSetSingleQuoteIdent, dslTokenize } from \"../dsl/automata\";\n");
  bufStr(out, "import { CST_ERROR, CstArena, CstNode, cstChildByField, cstNewArena, cstNewNode, cstNodePtr } from \"../dsl/linear-cst\";\n");
  bufStr(out, "import { glrPrecSet, glrPrecTableNew, glrSetActivePrecTable } from \"../dsl/glr-disambig\";\n");
  bufStr(out, "import { glrParse, GlrTable } from \"../dsl/glr-runtime\";\n\n");
  bufStr(out, "export const GLR_NUM_STATES: i32 = "); bufI32(out, res.stateCount); bufStr(out, ";\n");
  bufStr(out, "export const GLR_NUM_TERMS: i32 = "); bufI32(out, res.numTerms); bufStr(out, ";\n");
  bufStr(out, "export const GLR_NUM_PRODS: i32 = "); bufI32(out, gc.prodCount); bufStr(out, ";\n\n");

  bufStr(out, "export enum AotRuleKind {\n");
  let firstRuleEnum: i32 = 1;
  for (let i: i32 = 0; i < gc.symCount; i++) {
    let s: GSym = changetype<GSym>(gc.symsPtr + ((i * sizeof(GSym)) as usize));
    if (s.isTerm == 0 && s.nameLen > 0 && (load<u8>(s.namePtr) as i32) != 95 && (load<u8>(s.namePtr) as i32) != 36) {
      if (firstRuleEnum == 0) bufStr(out, ",\n");
      firstRuleEnum = 0;
      bufStr(out, "  ");
      bufPascalIdent(out, s.namePtr, s.nameLen);
      bufStr(out, " = ");
      bufI32(out, 100 + i);
    }
  }
  bufStr(out, "\n}\n\n");

  if (gc.fieldCount > 0) {
    bufStr(out, "export enum AotFieldKind {\n");
    for (let fi: i32 = 0; fi < gc.fieldCount; fi++) {
      let fp: usize = load<usize>(gc.fieldPtrs + ((fi * 8) as usize));
      let fl: i32 = gc.fieldLens[fi];
      if (fi > 0) bufStr(out, ",\n");
      bufStr(out, "  ");
      bufPascalIdent(out, fp, fl);
      bufStr(out, " = ");
      bufI32(out, fi + 1);
    }
    bufStr(out, "\n}\n\n");
  }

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

  for (let fi: i32 = 0; fi < gc.fieldCount; fi++) {
    let fp: usize = load<usize>(gc.fieldPtrs + ((fi * 8) as usize));
    let fl: i32 = gc.fieldLens[fi];
    let fid: i32 = fi + 1;
    bufStr(out, "export const CST_F_");
    bufUpperIdent(out, fp, fl);
    bufStr(out, ": i32 = ");
    bufI32(out, fid);
    bufStr(out, ";\n@inline\nexport fn cstField_");
    bufBytes(out, fp as ptr<u8>, fl);
    bufStr(out, "(arenaPtr: usize, nodeId: i32): i32 {\n  return cstChildByField(arenaPtr, nodeId, ");
    bufI32(out, fid);
    bufStr(out, ");\n}\n");
  }
  if (gc.fieldCount > 0) bufStr(out, "\n");

  bufStr(out, "export struct AotParseResult {\n  arena: usize;\n  root: i32;\n  errorCount: i32;\n}\n\n");
  bufStr(out, "let lastArenaPtr: usize = 0;\n");
  bufStr(out, "let lastRootId: i32 = -1;\n");
  bufStr(out, "let cachedTblPtr: usize = 0;\n");
  bufStr(out, "let cachedTermMapPtr: usize = 0;\n");
  bufStr(out, "let cachedPrecTblPtr: usize = 0;\n");
  bufStr(out, "export fn aotGlrAlloc(bytes: i32): usize { return alloc(bytes); }\n");
  bufStr(out, "export fn aotGlrLastArena(): usize { return lastArenaPtr; }\n");
  bufStr(out, "export fn aotGlrLastRoot(): i32 { return lastRootId; }\n");
  bufStr(out, "export fn aotGlrNumStates(): i32 { return "); bufI32(out, res.stateCount); bufStr(out, "; }\n");
  bufStr(out, "export fn aotGlrNumProds(): i32 { return "); bufI32(out, gc.prodCount); bufStr(out, "; }\n\n");
  bufStr(out, "@inline\nfn decodeB64(c: i32): i32 {\n");
  bufStr(out, "  if (c >= 65 && c <= 90) return c - 65;\n");
  bufStr(out, "  if (c >= 97 && c <= 122) return c - 71;\n");
  bufStr(out, "  if (c >= 48 && c <= 57) return c + 4;\n");
  bufStr(out, "  return c == 43 ? 62 : 63;\n}\n\n");
  bufStr(out, "@unsafe\nfn decodeSparseVlq(strPtr: usize, strLen: i32, dstPtr: usize, initIdx: i32): void {\n");
  bufStr(out, "  let curIdx: i32 = initIdx;\n");
  bufStr(out, "  let p: i32 = 0;\n");
  bufStr(out, "  while (p < strLen) {\n");
  bufStr(out, "    let delta: i32 = 0;\n");
  bufStr(out, "    let sh: i32 = 0;\n");
  bufStr(out, "    while (p < strLen) {\n");
  bufStr(out, "      let c: i32 = decodeB64(load<u8>(strPtr + (p as usize)) as i32);\n");
  bufStr(out, "      p += 1;\n");
  bufStr(out, "      delta = delta | ((c & 31) << sh);\n");
  bufStr(out, "      sh += 5;\n");
  bufStr(out, "      if ((c & 32) == 0) break;\n");
  bufStr(out, "    }\n");
  bufStr(out, "    curIdx += delta;\n");
  bufStr(out, "    let loTag: i32 = 0;\n");
  bufStr(out, "    sh = 0;\n");
  bufStr(out, "    while (p < strLen) {\n");
  bufStr(out, "      let c: i32 = decodeB64(load<u8>(strPtr + (p as usize)) as i32);\n");
  bufStr(out, "      p += 1;\n");
  bufStr(out, "      loTag = loTag | ((c & 31) << sh);\n");
  bufStr(out, "      sh += 5;\n");
  bufStr(out, "      if ((c & 32) == 0) break;\n");
  bufStr(out, "    }\n");
  bufStr(out, "    let val: i32 = (loTag >> 1) & 0xffffff;\n");
  bufStr(out, "    if ((loTag & 1) != 0) {\n");
  bufStr(out, "      let hi8: i32 = 0;\n");
  bufStr(out, "      sh = 0;\n");
  bufStr(out, "      while (p < strLen) {\n");
  bufStr(out, "        let c: i32 = decodeB64(load<u8>(strPtr + (p as usize)) as i32);\n");
  bufStr(out, "        p += 1;\n");
  bufStr(out, "        hi8 = hi8 | ((c & 31) << sh);\n");
  bufStr(out, "        sh += 5;\n");
  bufStr(out, "        if ((c & 32) == 0) break;\n");
  bufStr(out, "      }\n");
  bufStr(out, "      val = (hi8 << 24) | val;\n");
  bufStr(out, "    }\n");
  bufStr(out, "    store<i32>(dstPtr + ((curIdx * 4) as usize), val);\n");
  bufStr(out, "  }\n}\n\n");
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
  emitAotLexerDirectives(out, lexerFirstExpr, baseDelta);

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
    let rawK: i32 = gp.cstKind & 0xffff;
    if (gp.prec != 0 && rawK >= 100) precCount += 1;
  }
  if (precCount > 0) {
    bufStr(out, "    let precTblPtr: usize = glrPrecTableNew("); bufI32(out, precCount + 8); bufStr(out, ");\n");
    for (let pi: i32 = 0; pi < gc.prodCount; pi++) {
      let gp: GProd = changetype<GProd>(gc.prodsPtr + ((pi * sizeof(GProd)) as usize));
      let rawK: i32 = gp.cstKind & 0xffff;
      if (gp.prec != 0 && rawK >= 100) {
        bufStr(out, "    glrPrecSet(precTblPtr, "); bufI32(out, rawK);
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
  bufStr(out, "  let initCap: i32 = srcLen > 4096 ? (srcLen >> 2) : 1024;\n");
  bufStr(out, "  lastArenaPtr = cstNewArena(srcPtr, srcLen, initCap);\n");
  bufStr(out, "  lastRootId = glrParse(cachedTblPtr, lexPtr, lastArenaPtr, cachedTermMapPtr, "); bufI32(out, res.numTerms); bufStr(out, ");\n");
  bufStr(out, "  return lastRootId;\n}\n\n");
  bufStr(out, "@unsafe\nexport fn aotGlrCountCstErrors(arenaPtr: usize): i32 {\n");
  bufStr(out, "  if (arenaPtr == 0) return 0;\n");
  bufStr(out, "  let a: CstArena = changetype<CstArena>(arenaPtr);\n");
  bufStr(out, "  let cnt: i32 = 0;\n");
  bufStr(out, "  for (let i: i32 = 0; i < a.nodeCount; i += 1) {\n");
  bufStr(out, "    if (changetype<CstNode>(cstNodePtr(arenaPtr, i)).kind == CST_ERROR) cnt += 1;\n");
  bufStr(out, "  }\n  return cnt;\n}\n\n");
  bufStr(out, "@unsafe\nexport fn aotGlrNodeTextEq(arenaPtr: usize, nodeId: i32, litPtr: usize, litLen: i32): bool {\n");
  bufStr(out, "  if (arenaPtr == 0 || nodeId < 0) return false;\n");
  bufStr(out, "  let a: CstArena = changetype<CstArena>(arenaPtr);\n");
  bufStr(out, "  let n: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, nodeId));\n");
  bufStr(out, "  if (n.end - n.start != litLen) return false;\n");
  bufStr(out, "  for (let i: i32 = 0; i < litLen; i += 1) {\n");
  bufStr(out, "    if (load<u8>(a.srcPtr + ((n.start + i) as usize)) != load<u8>(litPtr + (i as usize))) return false;\n");
  bufStr(out, "  }\n  return true;\n}\n\n");
  bufStr(out, "@unsafe\nexport fn aotGlrParseArena(srcPtr: usize, srcLen: i32): usize {\n");
  bufStr(out, "  let root: i32 = parseWithAotGlr(srcPtr, srcLen);\n");
  bufStr(out, "  if (root < 0 && lastArenaPtr != 0) {\n");
  bufStr(out, "    lastRootId = cstNewNode(lastArenaPtr, CST_ERROR, 0, srcLen);\n");
  bufStr(out, "  }\n  return lastArenaPtr;\n}\n\n");
  bufStr(out, "@unsafe\nexport fn aotGlrParse(srcPtr: usize, srcLen: i32): ptr<AotParseResult> {\n");
  bufStr(out, "  let arena: usize = aotGlrParseArena(srcPtr, srcLen);\n");
  bufStr(out, "  let rp: ptr<AotParseResult> = alloc(sizeof(AotParseResult)) as ptr<AotParseResult>;\n");
  bufStr(out, "  rp.arena = arena;\n");
  bufStr(out, "  rp.root = lastRootId;\n");
  bufStr(out, "  rp.errorCount = aotGlrCountCstErrors(arena);\n");
  bufStr(out, "  return rp;\n}\n\n");
  bufStr(out, "export fn parseWithAotGlrFormat(fmtPtr: usize, fmtLen: i32, srcPtr: usize, srcLen: i32): i32 {\n");
  bufStr(out, "  arenaInit(32);\n");
  bufStr(out, "  if (fmtLen <= 0 || fmtLen > 64) return parseWithAotGlr(srcPtr, srcLen);\n");
  bufStr(out, "  let totalLen: i32 = 6 + fmtLen + 3 + srcLen;\n");
  bufStr(out, "  let tmp: usize = alloc(totalLen + 1);\n");
  bufStr(out, "  store<u8>(tmp, 95); store<u8>(tmp + 1, 95); store<u8>(tmp + 2, 70); store<u8>(tmp + 3, 77); store<u8>(tmp + 4, 84); store<u8>(tmp + 5, 95);\n");
  bufStr(out, "  for (let i: i32 = 0; i < fmtLen; i += 1) store<u8>(tmp + ((6 + i) as usize), load<u8>(fmtPtr + (i as usize)));\n");
  bufStr(out, "  store<u8>(tmp + ((6 + fmtLen) as usize), 95); store<u8>(tmp + ((7 + fmtLen) as usize), 95); store<u8>(tmp + ((8 + fmtLen) as usize), 32);\n");
  bufStr(out, "  let off: i32 = 9 + fmtLen;\n");
  bufStr(out, "  for (let i: i32 = 0; i < srcLen; i += 1) store<u8>(tmp + ((off + i) as usize), load<u8>(srcPtr + (i as usize)));\n");
  bufStr(out, "  store<u8>(tmp + (totalLen as usize), 0);\n");
  bufStr(out, "  return parseWithAotGlr(tmp, totalLen);\n");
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
  let formatsFirstExpr: usize = 0;
  let relSymPtr: usize = symPtr + baseDelta;
  for (let i: i32 = 0; i < symCount; i++) {
    let hdr: SymBlockHeader = changetype<SymBlockHeader>(relSymPtr + ((i * 24) as usize));
    let blkName: usize = reloc(hdr.blkPtr, baseDelta);
    if (symLitEq(blkName, hdr.blkLen, "rules") && rulesFirstExpr == 0) {
      rulesFirstExpr = hdr.firstExpr;
    } else if ((symLitEq(blkName, hdr.blkLen, "lexer") || symLitEq(blkName, hdr.blkLen, "extras")) && lexerFirstExpr == 0) {
      lexerFirstExpr = hdr.firstExpr;
    } else if (symLitEq(blkName, hdr.blkLen, "formats") && formatsFirstExpr == 0) {
      formatsFirstExpr = hdr.firstExpr;
    }
  }
  if (rulesFirstExpr == 0) return -2;

  let resPtr: usize = buildGlrFromRulesEx(rulesFirstExpr, formatsFirstExpr, 0, 0, baseDelta);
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
      } else if (symLitEq(lnm, lhs.nameLen, "singleQuoteIdent")) {
        emitLextRec(dirBuf, 10, val, 0, 0, 0, 0); dirCount += 1;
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
      } else if (symLitEq(cnm, sn.nameLen, "singleQuoteIdent") && sn.leftPtr != 0) {
        emitLextRec(dirBuf, 10, readSymBoolOrInt(sn.leftPtr, baseDelta), 0, 0, 0, 0);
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
