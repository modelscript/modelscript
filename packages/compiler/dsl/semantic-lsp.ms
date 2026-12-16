// SPDX-License-Identifier: AGPL-3.0-or-later
// Track B: Extract semanticToken / keyword / operator rules & typesys bindings from `meta language`
// to emit Monaco Monarch tokenizer JSON, semanticTokens, and declarative diagnostics.
import { alloc, arenaInit, host_eprint, host_print } from "../stage0/arena";
import { NK_ASSIGN, NK_CALL, NK_STR } from "../stage0/ast";
import { Buf, bufByte, bufBytes, bufI32, bufLen, bufNew, bufStr } from "../src/buf";
import {
  dslAddKeyword,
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
import { reloc, SymBlockHeader, symLitEq, SymNode, symStrEq } from "./sym";

struct SemEntry {
  ptr: usize;
  len: i32;
  kindPtr: usize;
  kindLen: i32;
  tokKind: i32;
  next: usize;
}

struct VarTypeEntry {
  namePtr: usize;
  nameLen: i32;
  tyPtr: usize;
  tyLen: i32;
  next: usize;
}

struct SemCtx {
  kwHead: usize;
  typeHead: usize;
  opHead: usize;
  lexPtr: usize;
  nextKwKind: i32;
  nextOpKind: i32;
  delta: usize;
}

function bufJsonStr(b: usize, p: ptr<u8>, len: i32): void {
  bufByte(b, 34);
  for (let i: i32 = 0; i < len; i++) {
    let c: i32 = p[i] as i32;
    if (c == 34 || c == 92) { bufByte(b, 92); bufByte(b, c); }
    else if (c >= 32) { bufByte(b, c); }
  }
  bufByte(b, 34);
}

function isKwChar(c: i32): bool {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c == 95;
}

@unsafe
function addSemEntry(headPtr: usize, ptr: usize, len: i32, kindPtr: usize, kindLen: i32, tokKind: i32): i32 {
  let cur: usize = load<usize>(headPtr);
  while (cur != 0) {
    let e: SemEntry = changetype<SemEntry>(cur);
    if (symStrEq(e.ptr, e.len, ptr, len)) return e.tokKind;
    cur = e.next;
  }
  let p: usize = alloc(sizeof(SemEntry));
  let e: SemEntry = changetype<SemEntry>(p);
  e.ptr = ptr;
  e.len = len;
  e.kindPtr = kindPtr;
  e.kindLen = kindLen;
  e.tokKind = tokKind;
  e.next = load<usize>(headPtr);
  store<usize>(headPtr, p);
  return tokKind;
}

@unsafe
function collectSemTokens(ctx: SemCtx, rawNodePtr: usize): void {
  if (rawNodePtr == 0) return;
  let n: SymNode = changetype<SymNode>(reloc(rawNodePtr, ctx.delta));
  let namePtr: usize = reloc(n.namePtr, ctx.delta);

  if (n.kind == NK_CALL && symLitEq(namePtr, n.nameLen, "semanticToken")) {
    let a1Ptr: usize = n.leftPtr;
    let a2Ptr: usize = a1Ptr != 0 ? changetype<SymNode>(reloc(a1Ptr, ctx.delta)).nextPtr : 0;
    if (a1Ptr != 0 && a2Ptr != 0) {
      let a1: SymNode = changetype<SymNode>(reloc(a1Ptr, ctx.delta));
      let a2: SymNode = changetype<SymNode>(reloc(a2Ptr, ctx.delta));
      if (a1.kind == NK_STR && a2.kind == NK_STR && a2.nameLen > 0) {
        let kPtr: usize = reloc(a1.namePtr, ctx.delta);
        let lPtr: usize = reloc(a2.namePtr, ctx.delta);
        if (symLitEq(kPtr, a1.nameLen, "type")) {
          let tk: i32 = ctx.nextKwKind;
          let added: i32 = addSemEntry(ctx as usize + 4, lPtr, a2.nameLen, kPtr, a1.nameLen, tk);
          if (added == tk) { ctx.nextKwKind += 1; dslAddKeyword(ctx.lexPtr, lPtr, a2.nameLen, tk); }
        } else if (isKwChar(load<u8>(lPtr) as i32)) {
          let tk: i32 = ctx.nextKwKind;
          let added: i32 = addSemEntry(ctx as usize, lPtr, a2.nameLen, kPtr, a1.nameLen, tk);
          if (added == tk) { ctx.nextKwKind += 1; dslAddKeyword(ctx.lexPtr, lPtr, a2.nameLen, tk); }
        } else if (a2.nameLen > 1) {
          let tk: i32 = ctx.nextOpKind;
          let added: i32 = addSemEntry(ctx as usize + 8, lPtr, a2.nameLen, kPtr, a1.nameLen, tk);
          if (added == tk) { ctx.nextOpKind += 1; dslAddOp(ctx.lexPtr, lPtr, a2.nameLen, tk); }
        }
      }
    }
  } else if (n.kind == NK_STR && n.nameLen > 1) {
    if (isKwChar(load<u8>(namePtr) as i32)) {
      let tk: i32 = ctx.nextKwKind;
      let added: i32 = addSemEntry(ctx as usize, namePtr, n.nameLen, "keyword" as usize, 7, tk);
      if (added == tk) { ctx.nextKwKind += 1; dslAddKeyword(ctx.lexPtr, namePtr, n.nameLen, tk); }
    } else {
      let tk: i32 = ctx.nextOpKind;
      let added: i32 = addSemEntry(ctx as usize + 8, namePtr, n.nameLen, "operator" as usize, 8, tk);
      if (added == tk) { ctx.nextOpKind += 1; dslAddOp(ctx.lexPtr, namePtr, n.nameLen, tk); }
    }
  }

  collectSemTokens(ctx, n.leftPtr);
  collectSemTokens(ctx, n.rightPtr);
  collectSemTokens(ctx, n.nextPtr);
}

function emitEntryListJson(out: usize, head: usize): void {
  bufByte(out, 91);
  let cur: usize = head;
  let first: i32 = 1;
  while (cur != 0) {
    let e: SemEntry = changetype<SemEntry>(cur);
    if (first == 0) bufByte(out, 44);
    first = 0;
    bufJsonStr(out, e.ptr as ptr<u8>, e.len);
    cur = e.next;
  }
  bufByte(out, 93);
}

function findEntryByKind(head: usize, tokKind: i32): usize {
  let cur: usize = head;
  while (cur != 0) {
    let e: SemEntry = changetype<SemEntry>(cur);
    if (e.tokKind == tokKind) return cur;
    cur = e.next;
  }
  return 0;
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
export fn emitSemanticLspJson(
  symPtr: usize,
  symCount: i32,
  srcPtr: usize,
  srcLen: i32,
  baseDelta: usize
): i32 {
  arenaInit(32);

  let rulesFirstExpr: usize = 0;
  let typesFirstExpr: usize = 0;
  let relSymPtr: usize = symPtr + baseDelta;
  for (let i: i32 = 0; i < symCount; i++) {
    let hdr: SymBlockHeader = changetype<SymBlockHeader>(relSymPtr + ((i * 24) as usize));
    let bPtr: usize = reloc(hdr.blkPtr, baseDelta);
    if (symLitEq(bPtr, hdr.blkLen, "rules")) rulesFirstExpr = hdr.firstExpr;
    if (symLitEq(bPtr, hdr.blkLen, "types")) typesFirstExpr = hdr.firstExpr;
  }

  let ctx: SemCtx = changetype<SemCtx>(alloc(sizeof(SemCtx)));
  ctx.kwHead = 0;
  ctx.typeHead = 0;
  ctx.opHead = 0;
  ctx.lexPtr = dslNewLexer(srcPtr, srcLen);
  ctx.nextKwKind = LEX_KW_BASE;
  ctx.nextOpKind = LEX_OP_BASE;
  ctx.delta = baseDelta;

  if (rulesFirstExpr != 0) collectSemTokens(ctx, rulesFirstExpr);
  if (typesFirstExpr != 0) {
    let cur: usize = typesFirstExpr;
    while (cur != 0) {
      let st: SymNode = changetype<SymNode>(reloc(cur, baseDelta));
      if (st.kind == NK_ASSIGN && st.leftPtr != 0) {
        let lhs: SymNode = changetype<SymNode>(reloc(st.leftPtr, baseDelta));
        let tk: i32 = ctx.nextKwKind;
        let added: i32 = addSemEntry(ctx as usize + 4, reloc(lhs.namePtr, baseDelta), lhs.nameLen, "type" as usize, 4, tk);
        if (added == tk) { ctx.nextKwKind += 1; dslAddKeyword(ctx.lexPtr, reloc(lhs.namePtr, baseDelta), lhs.nameLen, tk); }
      }
      cur = st.nextPtr;
    }
  }

  dslTokenize(ctx.lexPtr);

  let out: usize = bufNew(16384);
  bufStr(out, "{\"monarch\":{\"keywords\":");
  emitEntryListJson(out, ctx.kwHead);
  bufStr(out, ",\"types\":");
  emitEntryListJson(out, ctx.typeHead);
  bufStr(out, ",\"operators\":");
  emitEntryListJson(out, ctx.opHead);
  bufStr(out, "},\"semanticTokens\":[");

  let ti: i32 = 0;
  let firstTok: i32 = 1;
  let lcAddr: usize = alloc(8);
  let lc: ptr<i32> = lcAddr as ptr<i32>;
  let defBuf: usize = bufNew(4096);
  let hoverBuf: usize = bufNew(4096);
  let compBuf: usize = bufNew(4096);
  bufByte(defBuf, 91);
  bufByte(hoverBuf, 91);
  bufByte(compBuf, 91);
  let firstDef: i32 = 1;
  let firstHover: i32 = 1;
  let firstComp: i32 = 1;
  let prevWasDeclKw: i32 = 0;

  while (ti < 512) {
    let tok: DslTok = changetype<DslTok>(dslTokAt(ctx.lexPtr, ti));
    if (tok.kind == LEX_EOF) break;
    if (firstTok == 0) bufByte(out, 44);
    firstTok = 0;
    lineColAt(srcPtr, tok.start, lc, (lcAddr + 4) as ptr<i32>);
    let tLen: i32 = tok.end - tok.start;
    let tPtr: ptr<u8> = (srcPtr + (tok.start as usize)) as ptr<u8>;
    let tType: ptr<u8> = "variable" as ptr<u8>;
    let eKw: usize = findEntryByKind(ctx.kwHead, tok.kind);
    let eTy: usize = findEntryByKind(ctx.typeHead, tok.kind);
    let eOp: usize = findEntryByKind(ctx.opHead, tok.kind);
    if (eTy != 0) tType = "type" as ptr<u8>;
    else if (eKw != 0) tType = "keyword" as ptr<u8>;
    else if (eOp != 0 || tok.kind >= 1000) tType = "operator" as ptr<u8>;
    else if (tok.kind == LEX_INT || tok.kind == LEX_FLOAT) tType = "number" as ptr<u8>;
    else if (tok.kind == LEX_STR) tType = "string" as ptr<u8>;

    if (prevWasDeclKw != 0 && tok.kind == LEX_IDENT) {
      if (firstDef == 0) bufByte(defBuf, 44);
      firstDef = 0;
      bufStr(defBuf, "{\"name\":"); bufJsonStr(defBuf, tPtr, tLen);
      bufStr(defBuf, ",\"line\":"); bufI32(defBuf, lc[0]);
      bufStr(defBuf, ",\"col\":"); bufI32(defBuf, lc[1]);
      bufByte(defBuf, 125);

      if (firstComp == 0) bufByte(compBuf, 44);
      firstComp = 0;
      bufStr(compBuf, "{\"label\":"); bufJsonStr(compBuf, tPtr, tLen);
      bufStr(compBuf, ",\"kind\":\"variable\"}");
    }

    if (tok.kind == LEX_IDENT || eKw != 0 || eTy != 0) {
      if (firstHover == 0) bufByte(hoverBuf, 44);
      firstHover = 0;
      bufStr(hoverBuf, "{\"line\":"); bufI32(hoverBuf, lc[0]);
      bufStr(hoverBuf, ",\"col\":"); bufI32(hoverBuf, lc[1]);
      bufStr(hoverBuf, ",\"len\":"); bufI32(hoverBuf, tLen);
      bufStr(hoverBuf, ",\"name\":"); bufJsonStr(hoverBuf, tPtr, tLen);
      bufStr(hoverBuf, ",\"type\":\""); bufStr(hoverBuf, tType);
      bufStr(hoverBuf, "\"}");
    }

    prevWasDeclKw = 0;
    if (eKw != 0 && (symLitEq(tPtr as usize, tLen, "let") || symLitEq(tPtr as usize, tLen, "fn") || symLitEq(tPtr as usize, tLen, "struct") || symLitEq(tPtr as usize, tLen, "const"))) {
      prevWasDeclKw = 1;
    }

    bufStr(out, "{\"line\":"); bufI32(out, lc[0]);
    bufStr(out, ",\"col\":"); bufI32(out, lc[1]);
    bufStr(out, ",\"len\":"); bufI32(out, tLen);
    bufStr(out, ",\"tokenType\":\""); bufStr(out, tType);
    bufStr(out, "\"}");
    ti += 1;
  }
  // Append keywords & types to completions
  let kwCur: usize = ctx.kwHead;
  while (kwCur != 0) {
    let e: SemEntry = changetype<SemEntry>(kwCur);
    if (firstComp == 0) bufByte(compBuf, 44);
    firstComp = 0;
    bufStr(compBuf, "{\"label\":"); bufJsonStr(compBuf, e.ptr as ptr<u8>, e.len);
    bufStr(compBuf, ",\"kind\":\"keyword\"}");
    kwCur = e.next;
  }
  bufByte(defBuf, 93);
  bufByte(hoverBuf, 93);
  bufByte(compBuf, 93);

  bufStr(out, "],\"definitions\":");
  bufBytes(out, changetype<Buf>(defBuf).data, bufLen(defBuf));
  bufStr(out, ",\"hover\":");
  bufBytes(out, changetype<Buf>(hoverBuf).data, bufLen(hoverBuf));
  bufStr(out, ",\"completions\":");
  bufBytes(out, changetype<Buf>(compBuf).data, bufLen(compBuf));

  let diagBuf: usize = bufNew(2048);
  bufByte(diagBuf, 91);
  let firstDiag: i32 = 1;
  if (typesFirstExpr != 0) {
    let tokTotal: i32 = ti;
    let dLcAddr: usize = alloc(16);
    let dLc: ptr<i32> = dLcAddr as ptr<i32>;
    let varHead: usize = 0;
    let j: i32 = 0;
    while (j + 5 < tokTotal) {
      let t0: DslTok = changetype<DslTok>(dslTokAt(ctx.lexPtr, j));
      let t0Ptr: usize = srcPtr + (t0.start as usize);
      let t0Len: i32 = t0.end - t0.start;
      if (symLitEq(t0Ptr, t0Len, "let")) {
        let t1: DslTok = changetype<DslTok>(dslTokAt(ctx.lexPtr, j + 1));
        let t2: DslTok = changetype<DslTok>(dslTokAt(ctx.lexPtr, j + 2));
        let t3: DslTok = changetype<DslTok>(dslTokAt(ctx.lexPtr, j + 3));
        let t4: DslTok = changetype<DslTok>(dslTokAt(ctx.lexPtr, j + 4));
        let t5: DslTok = changetype<DslTok>(dslTokAt(ctx.lexPtr, j + 5));
        let isColon: i32 = (t2.end - t2.start == 1 && load<u8>(srcPtr + (t2.start as usize)) == 58) ? 1 : 0;
        let isEq: i32 = (t4.end - t4.start == 1 && load<u8>(srcPtr + (t4.start as usize)) == 61) ? 1 : 0;
        if (t1.kind == LEX_IDENT && isColon != 0 && isEq != 0) {
          let varPtr: usize = srcPtr + (t1.start as usize);
          let varLen: i32 = t1.end - t1.start;
          let tyPtr: usize = srcPtr + (t3.start as usize);
          let tyLen: i32 = t3.end - t3.start;
          let isNumTy: i32 = (symLitEq(tyPtr, tyLen, "i32") || symLitEq(tyPtr, tyLen, "i64") || symLitEq(tyPtr, tyLen, "f32") || symLitEq(tyPtr, tyLen, "f64") || symLitEq(tyPtr, tyLen, "bool")) ? 1 : 0;
          let isStrTy: i32 = (symLitEq(tyPtr, tyLen, "str") || symLitEq(tyPtr, tyLen, "string")) ? 1 : 0;
          let mismatch: i32 = 0;
          if (isNumTy != 0 && t5.kind == LEX_STR) mismatch = 1;
          else if (isStrTy != 0 && (t5.kind == LEX_INT || t5.kind == LEX_FLOAT)) mismatch = 1;
          else if (t5.kind == LEX_IDENT) {
            let rhsPtr: usize = srcPtr + (t5.start as usize);
            let rhsLen: i32 = t5.end - t5.start;
            let vc: usize = varHead;
            while (vc != 0) {
              let ve: VarTypeEntry = changetype<VarTypeEntry>(vc);
              if (symStrEq(ve.namePtr, ve.nameLen, rhsPtr, rhsLen)) {
                if (!symStrEq(ve.tyPtr, ve.tyLen, tyPtr, tyLen)) mismatch = 1;
                break;
              }
              vc = ve.next;
            }
          }
          let nVar: VarTypeEntry = changetype<VarTypeEntry>(alloc(sizeof(VarTypeEntry)));
          nVar.namePtr = varPtr;
          nVar.nameLen = varLen;
          nVar.tyPtr = tyPtr;
          nVar.tyLen = tyLen;
          nVar.next = varHead;
          varHead = nVar as usize;
          if (mismatch != 0) {
            lineColAt(srcPtr, t5.start, dLc, (dLcAddr + 4) as ptr<i32>);
            lineColAt(srcPtr, t5.end, (dLcAddr + 8) as ptr<i32>, (dLcAddr + 12) as ptr<i32>);
            if (firstDiag == 0) bufByte(diagBuf, 44);
            firstDiag = 0;
            bufStr(diagBuf, "{\"line\":"); bufI32(diagBuf, dLc[0]);
            bufStr(diagBuf, ",\"col\":"); bufI32(diagBuf, dLc[1]);
            bufStr(diagBuf, ",\"endLine\":"); bufI32(diagBuf, dLc[2]);
            bufStr(diagBuf, ",\"endCol\":"); bufI32(diagBuf, dLc[3]);
            bufStr(diagBuf, ",\"message\":\"Type mismatch\"}");

            let eb: usize = bufNew(128);
            bufI32(eb, dLc[0]); bufByte(eb, 58); bufI32(eb, dLc[1]);
            bufByte(eb, 45);
            bufI32(eb, dLc[2]); bufByte(eb, 58); bufI32(eb, dLc[3]);
            bufStr(eb, ": error: Type mismatch\n");
            host_eprint(changetype<Buf>(eb).data as usize, bufLen(eb));
          }
        }
      }
      j += 1;
    }
  }
  bufByte(diagBuf, 93);
  bufStr(out, ",\"diagnostics\":");
  bufBytes(out, changetype<Buf>(diagBuf).data, bufLen(diagBuf));
  bufStr(out, "}\n");

  host_print(changetype<Buf>(out).data as usize, bufLen(out));
  return ti;
}

function emitTmWordRegex(out: usize, head: usize, fallback: ptr<u8>): void {
  bufByte(out, 34); // '"'
  bufByte(out, 92); bufByte(out, 92); bufByte(out, 98); // \\b
  bufByte(out, 40); // '('
  if (head == 0) {
    bufStr(out, fallback);
  } else {
    let cur: usize = head;
    let first: i32 = 1;
    while (cur != 0) {
      let e: SemEntry = changetype<SemEntry>(cur);
      if (first == 0) bufByte(out, 124); // '|'
      first = 0;
      bufBytes(out, e.ptr as ptr<u8>, e.len);
      cur = e.next;
    }
  }
  bufByte(out, 41); // ')'
  bufByte(out, 92); bufByte(out, 92); bufByte(out, 98); // \\b
  bufByte(out, 34); // '"'
}

function emitTmRegexEscaped(out: usize, p: ptr<u8>, len: i32): void {
  for (let i: i32 = 0; i < len; i++) {
    let c: i32 = p[i] as i32;
    if (c == 46 || c == 42 || c == 43 || c == 63 || c == 94 || c == 36 ||
        c == 123 || c == 125 || c == 40 || c == 41 || c == 124 || c == 91 || c == 93 || c == 92) {
      bufByte(out, 92); bufByte(out, 92);
    } else if (c == 34) {
      bufByte(out, 92);
    }
    bufByte(out, c);
  }
}

function emitTmOpRegex(out: usize, head: usize): void {
  bufByte(out, 34); // '"'
  bufByte(out, 40); // '('
  if (head == 0) {
    bufStr(out, "==|!=|<=|>=|&&|\\\\|\\\\||->|=>|\\\\+|\\\\-|\\\\*|/|%|<|>|=|!|&|\\\\^|~");
  } else {
    let cur: usize = head;
    let first: i32 = 1;
    while (cur != 0) {
      let e: SemEntry = changetype<SemEntry>(cur);
      if (first == 0) bufByte(out, 124); // '|'
      first = 0;
      emitTmRegexEscaped(out, e.ptr as ptr<u8>, e.len);
      cur = e.next;
    }
  }
  bufByte(out, 41); // ')'
  bufByte(out, 34); // '"'
}

@unsafe
export fn emitTextMateJson(
  symPtr: usize,
  symCount: i32,
  outBufPtr: usize,
  outCap: i32,
  baseDelta: usize
): i32 {
  arenaInit(32);

  let langNamePtr: usize = "modelscript" as usize;
  let langNameLen: i32 = 11;
  let rulesFirstExpr: usize = 0;
  let typesFirstExpr: usize = 0;
  let relSymPtr: usize = symPtr + baseDelta;
  for (let i: i32 = 0; i < symCount; i++) {
    let hdr: SymBlockHeader = changetype<SymBlockHeader>(relSymPtr + ((i * 24) as usize));
    let bPtr: usize = reloc(hdr.blkPtr, baseDelta);
    if (symLitEq(bPtr, hdr.blkLen, "rules")) rulesFirstExpr = hdr.firstExpr;
    if (symLitEq(bPtr, hdr.blkLen, "types")) typesFirstExpr = hdr.firstExpr;
  }

  let ctx: SemCtx = changetype<SemCtx>(alloc(sizeof(SemCtx)));
  ctx.kwHead = 0;
  ctx.typeHead = 0;
  ctx.opHead = 0;
  ctx.lexPtr = dslNewLexer(0, 0);
  ctx.nextKwKind = LEX_KW_BASE;
  ctx.nextOpKind = LEX_OP_BASE;
  ctx.delta = baseDelta;

  if (rulesFirstExpr != 0) collectSemTokens(ctx, rulesFirstExpr);
  if (typesFirstExpr != 0) {
    let cur: usize = typesFirstExpr;
    while (cur != 0) {
      let st: SymNode = changetype<SymNode>(reloc(cur, baseDelta));
      if (st.kind == NK_ASSIGN && st.leftPtr != 0) {
        let lhs: SymNode = changetype<SymNode>(reloc(st.leftPtr, baseDelta));
        let tk: i32 = ctx.nextKwKind;
        let added: i32 = addSemEntry(ctx as usize + 4, reloc(lhs.namePtr, baseDelta), lhs.nameLen, "type" as usize, 4, tk);
        if (added == tk) ctx.nextKwKind += 1;
      }
      cur = st.nextPtr;
    }
  }

  let out: usize = bufNew(16384);
  bufStr(out, "{\"$schema\":\"https://raw.githubusercontent.com/martinring/tmlanguage/master/tmlanguage.json\",\"name\":");
  bufJsonStr(out, langNamePtr as ptr<u8>, langNameLen);
  bufStr(out, ",\"scopeName\":\"source.modelscript\",\"patterns\":[{\"include\":\"#comments\"},{\"include\":\"#strings\"},{\"include\":\"#numbers\"},{\"include\":\"#keywords\"},{\"include\":\"#types\"},{\"include\":\"#operators\"}],\"repository\":{\"comments\":{\"patterns\":[{\"name\":\"comment.line.double-slash.ms\",\"match\":\"//.*$\"},{\"name\":\"comment.block.ms\",\"begin\":\"/\\\\*\",\"end\":\"\\\\*/\"}]},\"strings\":{\"patterns\":[{\"name\":\"string.quoted.double.ms\",\"match\":");
  bufByte(out, 34); bufByte(out, 92); bufByte(out, 34); bufStr(out, "[^"); bufByte(out, 92); bufByte(out, 34); bufStr(out, "]*"); bufByte(out, 92); bufByte(out, 34); bufByte(out, 34);
  bufStr(out, "}]},\"numbers\":{\"patterns\":[{\"name\":\"constant.numeric.ms\",\"match\":\"\\\\b(0[xX][0-9a-fA-F]+|[0-9]+(\\\\.[0-9]+)?([eE][+-]?[0-9]+)?)\\\\b\"}]},\"keywords\":{\"patterns\":[{\"name\":\"keyword.control.ms\",\"match\":");
  emitTmWordRegex(out, ctx.kwHead, "fn|let|if|else|while|for|return|struct|entity|meta|import|from|export");
  bufStr(out, "}]},\"types\":{\"patterns\":[{\"name\":\"storage.type.ms\",\"match\":");
  emitTmWordRegex(out, ctx.typeHead, "i32|i64|f32|f64|u8|bool|void|usize");
  bufStr(out, "}]},\"operators\":{\"patterns\":[{\"name\":\"keyword.operator.ms\",\"match\":");
  emitTmOpRegex(out, ctx.opHead);
  bufStr(out, "}]}}}\n");

  let ob: Buf = changetype<Buf>(out);
  if (outBufPtr != 0) {
    if (ob.len > outCap) return -2;
    let outP: ptr<u8> = outBufPtr as ptr<u8>;
    for (let j: i32 = 0; j < ob.len; j++) outP[j] = ob.data[j];
  }
  return ob.len;
}
