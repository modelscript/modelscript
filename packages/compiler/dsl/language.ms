// SPDX-License-Identifier: AGPL-3.0-or-later
// `language` metaclass and its self-hosted DSL grammar compiler.
import { alloc, arenaInit } from "../stage0/arena";
import { NK_ASSIGN, NK_CALL, NK_IDENT, NK_STR } from "../stage0/ast";
import { Buf, bufByte, bufBytes, bufI32, bufNew, bufStr } from "../src/buf";
import {
  dslAddKeyword,
  dslAddOp,
  dslNewLexer,
  dslTokenize,
  LEX_EOF,
  LEX_FLOAT,
  LEX_IDENT,
  LEX_INT,
  LEX_KW_BASE,
  LEX_OP_BASE,
  LEX_STR,
} from "./automata";
import {
  defRule,
  dslParse,
  newGrammar,
  rAlt,
  rBlank,
  rField,
  rMany,
  rNode,
  rOpt,
  rRef,
  rRepeat1,
  rSeq,
  rTok,
} from "./grammar";
import { cstNewArena, CstArena } from "./linear-cst";
import { compileRegexToDfa, dfaMatch } from "./dfa-gen";
import { glrParse } from "./glr-runtime";
import { emitMcpSchemaJson, emitWitIdl } from "./emit-wit-mcp";
import { compileLanguageToGlr, emitLanguageGlrTablesMs, emitLanguageTablesBlob } from "./language-glr";
import { emitSemanticLspJson, emitTextMateJson } from "./semantic-lsp";
import { unparseCst } from "./unparser";
import { fuzzLanguage } from "./fuzzer";
import { SymBlockHeader, SymNode, reloc, symStrEq, symLitEq } from "./sym";

struct RuleNameEntry {
  ptr: usize;
  len: i32;
  id: i32;
  next: usize;
}

struct CompCtx {
  gramPtr: usize;
  lexPtr: usize;
  rulesHead: usize;
  ruleCount: i32;
  kwHead: usize;
  kwCount: i32;
  opHead: usize;
  opCount: i32;
  delta: usize;
}

@unsafe
function internName(headPtr: usize, countPtr: usize, ptr: usize, len: i32, baseKind: i32, isNewPtr: usize): i32 {
  let cur: usize = load<usize>(headPtr);
  while (cur != 0) {
    let e: RuleNameEntry = changetype<RuleNameEntry>(cur);
    if (symStrEq(e.ptr, e.len, ptr, len)) {
      if (isNewPtr != 0) store<i32>(isNewPtr, 0);
      return e.id;
    }
    cur = e.next;
  }
  let idx: i32 = load<i32>(countPtr);
  store<i32>(countPtr, idx + 1);
  let id: i32 = baseKind + idx;
  let nPtr: usize = alloc(16);
  let ne: RuleNameEntry = changetype<RuleNameEntry>(nPtr);
  ne.ptr = ptr;
  ne.len = len;
  ne.id = id;
  ne.next = load<usize>(headPtr);
  store<usize>(headPtr, nPtr);
  if (isNewPtr != 0) store<i32>(isNewPtr, 1);
  return id;
}

@unsafe
function isKeywordStr(ptr: usize, len: i32): bool {
  if (len <= 0) return false;
  let c: i32 = load<u8>(ptr) as i32;
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c == 95;
}

function findRuleId(ctx: CompCtx, ptr: usize, len: i32): i32 {
  let cur: usize = ctx.rulesHead;
  while (cur != 0) {
    let e: RuleNameEntry = changetype<RuleNameEntry>(cur);
    if (symStrEq(e.ptr, e.len, ptr, len)) return e.id;
    cur = e.next;
  }
  return -1;
}

@unsafe
function compileSymRule(ctxPtr: usize, rawNodePtr: usize): usize {
  if (rawNodePtr == 0) return rBlank();
  let ctx: CompCtx = changetype<CompCtx>(ctxPtr);
  let nodePtr: usize = reloc(rawNodePtr, ctx.delta);
  let n: SymNode = changetype<SymNode>(nodePtr);
  let k: i32 = n.kind;
  let namePtr: usize = reloc(n.namePtr, ctx.delta);

  // NK_STR: keyword, multi-char operator, or single-char punctuation
  if (k == NK_STR) {
    if (n.nameLen == 1) {
      return rTok(1000 + (load<u8>(namePtr) as i32));
    }
    let isNew: usize = alloc(4);
    if (isKeywordStr(namePtr, n.nameLen)) {
      let kwKind: i32 = internName(ctxPtr + 16, ctxPtr + 20, namePtr, n.nameLen, LEX_KW_BASE, isNew);
      if (load<i32>(isNew) != 0) dslAddKeyword(ctx.lexPtr, namePtr, n.nameLen, kwKind);
      return rTok(kwKind);
    }
    let opKind: i32 = internName(ctxPtr + 24, ctxPtr + 28, namePtr, n.nameLen, LEX_OP_BASE, isNew);
    if (load<i32>(isNew) != 0) dslAddOp(ctx.lexPtr, namePtr, n.nameLen, opKind);
    return rTok(opKind);
  }

  // NK_IDENT: built-in terminal or rule reference
  if (k == NK_IDENT) {
    if (symLitEq(namePtr, n.nameLen, "ident")) return rTok(LEX_IDENT);
    if (symLitEq(namePtr, n.nameLen, "int_lit")) return rTok(LEX_INT);
    if (symLitEq(namePtr, n.nameLen, "float_lit")) return rTok(LEX_FLOAT);
    if (symLitEq(namePtr, n.nameLen, "str_lit")) return rTok(LEX_STR);
    if (symLitEq(namePtr, n.nameLen, "eof")) return rTok(LEX_EOF);
    if (symLitEq(namePtr, n.nameLen, "blank")) return rBlank();
    let rid: i32 = findRuleId(ctx, namePtr, n.nameLen);
    if (rid >= 0) return rRef(rid);
    return rBlank();
  }

  // NK_CALL: DSL combinators
  if (k == NK_CALL) {
    let isSeq: bool = symLitEq(namePtr, n.nameLen, "seq");
    let isChoice: bool = symLitEq(namePtr, n.nameLen, "choice");
    if (isSeq || isChoice) {
      let argPtrs: usize = alloc(128);
      let count: i32 = 0;
      let a: usize = n.leftPtr;
      while (a != 0 && count < 32) {
        store<i32>(argPtrs + ((count * 4) as usize), compileSymRule(ctxPtr, a) as i32);
        count += 1;
        a = changetype<SymNode>(reloc(a, ctx.delta)).nextPtr;
      }
      if (count == 0) return rBlank();
      let acc: usize = load<i32>(argPtrs + (((count - 1) * 4) as usize)) as usize;
      let idx: i32 = count - 2;
      while (idx >= 0) {
        let curR: usize = load<i32>(argPtrs + ((idx * 4) as usize)) as usize;
        acc = isSeq ? rSeq(curR, acc) : rAlt(curR, acc);
        idx -= 1;
      }
      return acc;
    }
    if (symLitEq(namePtr, n.nameLen, "repeat")) {
      return rMany(compileSymRule(ctxPtr, n.leftPtr));
    }
    if (symLitEq(namePtr, n.nameLen, "repeat1")) {
      return rRepeat1(compileSymRule(ctxPtr, n.leftPtr));
    }
    if (symLitEq(namePtr, n.nameLen, "optional")) {
      return rOpt(compileSymRule(ctxPtr, n.leftPtr));
    }
    if (symLitEq(namePtr, n.nameLen, "field")) {
      let a1: usize = n.leftPtr;
      let a2: usize = a1 != 0 ? changetype<SymNode>(reloc(a1, ctx.delta)).nextPtr : 0;
      return rField(1, compileSymRule(ctxPtr, a2));
    }
    if (symLitEq(namePtr, n.nameLen, "prec")) {
      let a1: usize = n.leftPtr;
      let a2: usize = a1 != 0 ? changetype<SymNode>(reloc(a1, ctx.delta)).nextPtr : 0;
      return compileSymRule(ctxPtr, a2);
    }
    if (symLitEq(namePtr, n.nameLen, "semanticToken")) {
      let a1: usize = n.leftPtr;
      let a2: usize = a1 != 0 ? changetype<SymNode>(reloc(a1, ctx.delta)).nextPtr : 0;
      return compileSymRule(ctxPtr, a2);
    }
    if (symLitEq(namePtr, n.nameLen, "token")) {
      return compileSymRule(ctxPtr, n.leftPtr);
    }
    if (symLitEq(namePtr, n.nameLen, "blank")) {
      return rBlank();
    }
  }
  return rBlank();
}

struct StrItem {
  ptr: usize;
  len: i32;
  id: i32;
  next: usize;
}

function newOutBuf(cap: i32): usize { return bufNew(cap); }
function outByte(bPtr: usize, ch: i32): void { bufByte(bPtr, ch); }
function outBytes(bPtr: usize, ptr: usize, len: i32): void { bufBytes(bPtr, ptr as ptr<u8>, len); }
function outStr(bPtr: usize, s: usize): void { bufStr(bPtr, s as ptr<u8>); }
function outInt(bPtr: usize, v: i32): void { bufI32(bPtr, v); }

function kwTokenName(ptr: usize, len: i32): usize {
  if (symLitEq(ptr, len, "fn") || symLitEq(ptr, len, "function")) return "TK_FN";
  if (symLitEq(ptr, len, "if")) return "TK_IF";
  if (symLitEq(ptr, len, "as")) return "TK_AS";
  if (symLitEq(ptr, len, "ir")) return "TK_IR";
  if (symLitEq(ptr, len, "let") || symLitEq(ptr, len, "const")) return "TK_LET";
  if (symLitEq(ptr, len, "for")) return "TK_FOR";
  if (symLitEq(ptr, len, "else")) return "TK_ELSE";
  if (symLitEq(ptr, len, "true")) return "TK_TRUE";
  if (symLitEq(ptr, len, "from")) return "TK_FROM";
  if (symLitEq(ptr, len, "jump")) return "TK_JUMP";
  if (symLitEq(ptr, len, "case")) return "TK_CASE";
  if (symLitEq(ptr, len, "while")) return "TK_WHILE";
  if (symLitEq(ptr, len, "false")) return "TK_FALSE";
  if (symLitEq(ptr, len, "break")) return "TK_BREAK";
  if (symLitEq(ptr, len, "struct") || symLitEq(ptr, len, "class")) return "TK_STRUCT";
  if (symLitEq(ptr, len, "return")) return "TK_RETURN";
  if (symLitEq(ptr, len, "export")) return "TK_EXPORT";
  if (symLitEq(ptr, len, "import")) return "TK_IMPORT";
  if (symLitEq(ptr, len, "entity")) return "TK_ENTITY";
  if (symLitEq(ptr, len, "switch")) return "TK_SWITCH";
  if (symLitEq(ptr, len, "declare")) return "TK_DECLARE";
  if (symLitEq(ptr, len, "default")) return "TK_DEFAULT";
  if (symLitEq(ptr, len, "continue")) return "TK_CONTINUE";
  if (symLitEq(ptr, len, "meta")) return "TK_METACLASS";
  if (symLitEq(ptr, len, "in")) return "TK_IN";
  return 0;
}

@unsafe
function addUniqueStr(headPtr: usize, countPtr: usize, ptr: usize, len: i32): void {
  let cur: usize = load<usize>(headPtr);
  while (cur != 0) {
    let item: StrItem = changetype<StrItem>(cur);
    if (symStrEq(item.ptr, item.len, ptr, len)) return;
    cur = item.next;
  }
  let idx: i32 = load<i32>(countPtr);
  store<i32>(countPtr, idx + 1);
  let nPtr: usize = alloc(16);
  let ni: StrItem = changetype<StrItem>(nPtr);
  ni.ptr = ptr;
  ni.len = len;
  ni.id = idx;
  ni.next = load<usize>(headPtr);
  store<usize>(headPtr, nPtr);
}

@unsafe
function collectKeywords(nodePtr: usize, delta: usize, kwHeadPtr: usize, kwCountPtr: usize): void {
  if (nodePtr == 0) return;
  let n: SymNode = changetype<SymNode>(reloc(nodePtr, delta));
  let namePtr: usize = reloc(n.namePtr, delta);
  if (n.kind == NK_STR && isKeywordStr(namePtr, n.nameLen)) {
    if (kwTokenName(namePtr, n.nameLen) != 0) {
      addUniqueStr(kwHeadPtr, kwCountPtr, namePtr, n.nameLen);
    }
  }
  collectKeywords(n.leftPtr, delta, kwHeadPtr, kwCountPtr);
  collectKeywords(n.rightPtr, delta, kwHeadPtr, kwCountPtr);
  collectKeywords(n.nextPtr, delta, kwHeadPtr, kwCountPtr);
}

@unsafe
function compileAndParseImpl(symPtr: usize, symCount: i32, srcPtr: usize, srcLen: i32, baseDelta: usize): i32 {
  arenaInit(32);

  // Locate `rules` symbolic block header
  let rulesFirstExpr: usize = 0;
  let i: i32 = 0;
  let relSymPtr: usize = symPtr + baseDelta;
  while (i < symCount) {
    let hdr: SymBlockHeader = changetype<SymBlockHeader>(relSymPtr + ((i * 24) as usize));
    if (symLitEq(reloc(hdr.blkPtr, baseDelta), hdr.blkLen, "rules")) {
      rulesFirstExpr = hdr.firstExpr;
      break;
    }
    i += 1;
  }
  if (rulesFirstExpr == 0) return -2;

  let ctxPtr: usize = alloc(64);
  let ctx: CompCtx = changetype<CompCtx>(ctxPtr);
  ctx.gramPtr = newGrammar(128);
  ctx.lexPtr = dslNewLexer(srcPtr, srcLen);
  ctx.rulesHead = 0;
  ctx.ruleCount = 0;
  ctx.kwHead = 0;
  ctx.kwCount = 0;
  ctx.opHead = 0;
  ctx.opCount = 0;
  ctx.delta = baseDelta;

  // Pass 1: Collect all rule names and assign IDs
  let cur: usize = rulesFirstExpr;
  while (cur != 0) {
    let stmt: SymNode = changetype<SymNode>(reloc(cur, baseDelta));
    if (stmt.kind == NK_ASSIGN && stmt.leftPtr != 0) {
      let lhs: SymNode = changetype<SymNode>(reloc(stmt.leftPtr, baseDelta));
      if (lhs.kind == NK_IDENT) {
        internName(ctxPtr + 8, ctxPtr + 12, reloc(lhs.namePtr, baseDelta), lhs.nameLen, 0, 0);
      }
    }
    cur = stmt.nextPtr;
  }

  // Pass 2: Compile rule bodies into Grammar
  cur = rulesFirstExpr;
  while (cur != 0) {
    let stmt: SymNode = changetype<SymNode>(reloc(cur, baseDelta));
    if (stmt.kind == NK_ASSIGN && stmt.leftPtr != 0) {
      let lhs: SymNode = changetype<SymNode>(reloc(stmt.leftPtr, baseDelta));
      if (lhs.kind == NK_IDENT) {
        let rid: i32 = findRuleId(ctx, reloc(lhs.namePtr, baseDelta), lhs.nameLen);
        let compiled: usize = compileSymRule(ctxPtr, stmt.rightPtr);
        defRule(ctx.gramPtr, rid, rNode(100 + rid, compiled));
      }
    }
    cur = stmt.nextPtr;
  }

  let progRuleId: i32 = findRuleId(ctx, "program", 7);
  if (progRuleId < 0) return -3;

  dslTokenize(ctx.lexPtr);
  let arena: usize = cstNewArena(srcPtr, srcLen, 512);
  let rootId: i32 = dslParse(ctx.gramPtr, progRuleId, ctx.lexPtr, arena);
  if (rootId < 0) return -4;

  return changetype<CstArena>(arena).nodeCount;
}

@unsafe
function emitStage0Impl(
  symPtr: usize,
  symCount: i32,
  outBufPtr: usize,
  outCap: i32,
  baseDelta: usize
): i32 {
  arenaInit(32);
  let rulesFirstExpr: usize = 0;
  let i: i32 = 0;
  let relSymPtr: usize = symPtr + baseDelta;
  while (i < symCount) {
    let hdr: SymBlockHeader = changetype<SymBlockHeader>(relSymPtr + ((i * 24) as usize));
    if (symLitEq(reloc(hdr.blkPtr, baseDelta), hdr.blkLen, "rules")) {
      rulesFirstExpr = hdr.firstExpr;
      break;
    }
    i += 1;
  }
  if (rulesFirstExpr == 0) return -1;

  let ruleCount: i32 = 0;
  let kwHeadPtr: usize = alloc(8);
  store<usize>(kwHeadPtr, 0);
  let kwCountPtr: usize = alloc(4);
  store<i32>(kwCountPtr, 0);

  let cur: usize = rulesFirstExpr;
  while (cur != 0) {
    let stmt: SymNode = changetype<SymNode>(reloc(cur, baseDelta));
    if (stmt.kind == NK_ASSIGN && stmt.leftPtr != 0) {
      ruleCount += 1;
      collectKeywords(stmt.rightPtr, baseDelta, kwHeadPtr, kwCountPtr);
    }
    cur = stmt.nextPtr;
  }

  let b: usize = newOutBuf(16384);
  outStr(b, "// AUTO-GENERATED BY language.emitStage0 (dsl/language.ms) FROM dsl/modelscript.grammar.ms\n");
  outStr(b, "// Do not edit by hand.\n");
  outStr(b, "import {\n");
  outStr(b, "  TK_AS, TK_BREAK, TK_CASE, TK_CONTINUE, TK_DECLARE, TK_DEFAULT,\n");
  outStr(b, "  TK_ELSE, TK_ENTITY, TK_EXPORT, TK_FALSE, TK_FN, TK_FOR, TK_FROM,\n");
  outStr(b, "  TK_IDENT, TK_IF, TK_IMPORT, TK_IN, TK_IR, TK_JUMP, TK_LET, TK_METACLASS,\n");
  outStr(b, "  TK_RETURN, TK_STRUCT, TK_SWITCH, TK_TRUE, TK_WHILE\n");
  outStr(b, "} from ");
  outByte(b, 34);
  outStr(b, "./lexer");
  outByte(b, 34);
  outStr(b, ";\n\n");

  outStr(b, "export const GR_RULE_COUNT: i32 = ");
  outInt(b, ruleCount);
  outStr(b, ";\n");
  outStr(b, "export const GR_KW_COUNT: i32 = ");
  outInt(b, load<i32>(kwCountPtr));
  outStr(b, ";\n\n");

  outStr(b, "@unsafe\nexport function classifyGeneratedKeyword(ptr: usize, len: i32): i32 {\n");
  let kCur: usize = load<usize>(kwHeadPtr);
  while (kCur != 0) {
    let ki: StrItem = changetype<StrItem>(kCur);
    let tkName: usize = kwTokenName(ki.ptr, ki.len);
    outStr(b, "  if (len == ");
    outInt(b, ki.len);
    let ci: i32 = 0;
    while (ci < ki.len) {
      outStr(b, " && load<u8>(ptr + ");
      outInt(b, ci);
      outStr(b, ") == ");
      outInt(b, load<u8>(ki.ptr + (ci as usize)) as i32);
      ci += 1;
    }
    outStr(b, ") return ");
    outStr(b, tkName);
    outStr(b, "; // ");
    outBytes(b, ki.ptr, ki.len);
    outStr(b, "\n");
    kCur = ki.next;
  }
  outStr(b, "  return TK_IDENT;\n");
  outStr(b, "}\n");

  let ob: Buf = changetype<Buf>(b);
  if (ob.len > outCap) return -2;
  let copyLen: i32 = ob.len;
  let outP: ptr<u8> = outBufPtr as ptr<u8>;
  for (let j: i32 = 0; j < copyLen; j++) {
    outP[j] = ob.data[j];
  }
  return copyLen;
}

export meta language {
  name: i32 = 1;
  version: i32 = 1;

  export fn allocBuf(bytes: i32): usize {
    return alloc(bytes);
  }

  export fn compileRegex(patPtr: usize, patLen: i32, tokKind: i32): usize {
    arenaInit(32);
    return compileRegexToDfa(patPtr, patLen, tokKind);
  }

  export fn matchRegex(dfaPtr: usize, srcPtr: usize, start: i32, srcLen: i32): i32 {
    return dfaMatch(dfaPtr, srcPtr, start, srcLen);
  }

  export fn parseGlr(
    tblPtr: usize,
    lexPtr: usize,
    arenaPtr: usize,
    termMapPtr: usize,
    numTerms: i32
  ): i32 {
    return glrParse(tblPtr, lexPtr, arenaPtr, termMapPtr, numTerms);
  }

  export fn compileAndParse(symPtr: usize, symCount: i32, srcPtr: usize, srcLen: i32, baseDelta: usize): i32 {
    return compileAndParseImpl(symPtr, symCount, srcPtr, srcLen, baseDelta);
  }

  export fn compileToGlr(symPtr: usize, symCount: i32, srcPtr: usize, srcLen: i32, baseDelta: usize): i32 {
    return compileLanguageToGlr(symPtr, symCount, srcPtr, srcLen, baseDelta);
  }

  export fn emitGlrTables(symPtr: usize, symCount: i32, outBufPtr: usize, outCap: i32, baseDelta: usize): i32 {
    return emitLanguageGlrTablesMs(symPtr, symCount, outBufPtr, outCap, baseDelta);
  }

  export fn emitTablesBlob(symPtr: usize, symCount: i32, outBufPtr: usize, outCap: i32, baseDelta: usize): i32 {
    return emitLanguageTablesBlob(symPtr, symCount, outBufPtr, outCap, baseDelta);
  }

  export fn emitSemanticLsp(symPtr: usize, symCount: i32, srcPtr: usize, srcLen: i32, baseDelta: usize): i32 {
    return emitSemanticLspJson(symPtr, symCount, srcPtr, srcLen, baseDelta);
  }

  export fn emitTextMate(symPtr: usize, symCount: i32, outBufPtr: usize, outCap: i32, baseDelta: usize): i32 {
    return emitTextMateJson(symPtr, symCount, outBufPtr, outCap, baseDelta);
  }

  export fn emitWit(symPtr: usize, symCount: i32, outBufPtr: usize, outCap: i32, baseDelta: usize): i32 {
    return emitWitIdl(symPtr, symCount, outBufPtr, outCap, baseDelta);
  }

  export fn emitMcp(symPtr: usize, symCount: i32, outBufPtr: usize, outCap: i32, baseDelta: usize): i32 {
    return emitMcpSchemaJson(symPtr, symCount, outBufPtr, outCap, baseDelta);
  }

  export fn unparse(arenaPtr: usize, rootId: i32, outBuf: usize): i32 {
    return unparseCst(arenaPtr, rootId, outBuf);
  }

  export fn fuzz(symPtr: usize, symCount: i32, seed: i32, maxDepth: i32, outBuf: usize, baseDelta: usize): i32 {
    return fuzzLanguage(symPtr, symCount, seed, maxDepth, outBuf, baseDelta);
  }

  export fn emitStage0(
    symPtr: usize,
    symCount: i32,
    outBufPtr: usize,
    outCap: i32,
    baseDelta: usize
  ): i32 {
    return emitStage0Impl(symPtr, symCount, outBufPtr, outCap, baseDelta);
  }
}
