// SPDX-License-Identifier: AGPL-3.0-or-later
// Track C: Linear CST Unparser / Formatter (`msx fmt`).
// Walks CstArena or token streams to reprint formatted code into a Buf.
import {
  alloc,
  arenaInit,
  host_arg_count,
  host_arg_get,
  host_print,
  host_read_file,
  host_write_file,
} from "../stage0/arena";
import { Buf, bufByte, bufBytes, bufLen, bufNew } from "../src/buf";
import { dslAddKeywordLang, dslLangTagToMask, dslLookupKwForLang, dslNewLexer, dslSetLangMask, dslTokAt, dslTokenize, DslTok, LANG_ALL, LANG_AR, LANG_EN, LANG_ES, LANG_FR, LANG_JA, LEX_EOF, LEX_IDENT, LEX_INT, LEX_FLOAT, LEX_KW_BASE, LEX_STR } from "./automata";
import { CstArena, CstNode, cstAddChild, cstNewArena, cstNewNode, cstNodePtr } from "./linear-cst";

struct FmtState {
  outBuf: usize;
  srcPtr: usize;
  indent: i32;
  atLineStart: i32;
  prevByte: i32;
}

function emitIndent(st: FmtState): void {
  for (let i: i32 = 0; i < st.indent; i++) {
    bufByte(st.outBuf, 32);
    bufByte(st.outBuf, 32);
  }
  st.atLineStart = 0;
}

function isWordByte(c: i32): i32 {
  if ((c >= 97 && c <= 122) || (c >= 65 && c <= 90) || (c >= 48 && c <= 57) || c == 95) return 1;
  return 0;
}

@unsafe
function unparseWalk(st: FmtState, arenaPtr: usize, nodeId: i32, depth: i32): void {
  if (depth > 64 || nodeId < 0) return;
  let n: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, nodeId));
  if (n.firstChild < 0 && n.end > n.start) {
    let tokLen: i32 = n.end - n.start;
    let firstCh: i32 = load<u8>(st.srcPtr + (n.start as usize)) as i32;
    let lastCh: i32 = load<u8>(st.srcPtr + ((n.end - 1) as usize)) as i32;

    if (tokLen == 1 && firstCh == 125) { // '}'
      if (st.indent > 0) st.indent -= 1;
      if (st.atLineStart == 0) bufByte(st.outBuf, 10);
      emitIndent(st);
      bufByte(st.outBuf, 125);
      bufByte(st.outBuf, 10);
      st.atLineStart = 1;
      st.prevByte = 125;
      return;
    }

    if (st.atLineStart != 0) {
      emitIndent(st);
    } else {
      let needSpace: i32 = 1;
      if (firstCh == 59 || firstCh == 44 || firstCh == 41 || firstCh == 93 || firstCh == 58 || firstCh == 46) needSpace = 0;
      if (firstCh == 40 && isWordByte(st.prevByte) != 0) needSpace = 0;
      if (st.prevByte == 40 || st.prevByte == 91 || st.prevByte == 46 || st.prevByte == 38 || st.prevByte == 33) needSpace = 0;
      if (needSpace != 0) bufByte(st.outBuf, 32);
    }

    bufBytes(st.outBuf, (st.srcPtr + (n.start as usize)) as ptr<u8>, tokLen);
    st.prevByte = lastCh;

    if (tokLen == 1 && firstCh == 123) { // '{'
      st.indent += 1;
      bufByte(st.outBuf, 10);
      st.atLineStart = 1;
    } else if (tokLen == 1 && firstCh == 59) { // ';'
      bufByte(st.outBuf, 10);
      st.atLineStart = 1;
    }
    return;
  }

  let ch: i32 = n.firstChild;
  while (ch >= 0) {
    unparseWalk(st, arenaPtr, ch, depth + 1);
    ch = changetype<CstNode>(cstNodePtr(arenaPtr, ch)).nextSibling;
  }
}

export fn unparseCst(arenaPtr: usize, rootId: i32, outBuf: usize): i32 {
  let a: CstArena = changetype<CstArena>(arenaPtr);
  let st: FmtState = changetype<FmtState>(alloc(sizeof(FmtState)));
  st.outBuf = outBuf;
  st.srcPtr = a.srcPtr;
  st.indent = 0;
  st.atLineStart = 1;
  st.prevByte = 0;
  unparseWalk(st, arenaPtr, rootId, 0);
  if (st.atLineStart == 0) bufByte(outBuf, 10);
  return bufLen(outBuf);
}

@unsafe
export fn formatSource(srcPtr: usize, srcLen: i32, outBuf: usize): i32 {
  let lexPtr: usize = dslNewLexer(srcPtr, srcLen);
  dslTokenize(lexPtr);
  let arenaPtr: usize = cstNewArena(srcPtr, srcLen, 1024);
  let rootId: i32 = cstNewNode(arenaPtr, 1, 0, srcLen);
  let ti: i32 = 0;
  while (ti < 4096) {
    let tok: DslTok = changetype<DslTok>(dslTokAt(lexPtr, ti));
    if (tok.kind == LEX_EOF) break;
    let leaf: i32 = cstNewNode(arenaPtr, tok.kind, tok.start, tok.end);
    cstAddChild(arenaPtr, rootId, leaf);
    ti += 1;
  }
  return unparseCst(arenaPtr, rootId, outBuf);
}

@unsafe
export fn translateSourceWithLexer(
  srcPtr: usize,
  srcLen: i32,
  lexPtr: usize,
  targetLangMask: i32,
  outBuf: usize
): i32 {
  dslTokenize(lexPtr);
  let lenBox: usize = alloc(4);
  let ti: i32 = 0;
  let prevEnd: i32 = 0;
  while (ti < 65536) {
    let tok: DslTok = changetype<DslTok>(dslTokAt(lexPtr, ti));
    if (tok.kind == LEX_EOF) break;
    if (tok.start > prevEnd) {
      bufBytes(outBuf, (srcPtr + (prevEnd as usize)) as ptr<u8>, tok.start - prevEnd);
    }
    let kwPtr: usize = dslLookupKwForLang(lexPtr, tok.kind, targetLangMask, lenBox);
    if (kwPtr != 0) {
      bufBytes(outBuf, kwPtr as ptr<u8>, load<i32>(lenBox));
    } else {
      bufBytes(outBuf, (srcPtr + (tok.start as usize)) as ptr<u8>, tok.end - tok.start);
    }
    prevEnd = tok.end;
    ti += 1;
  }
  if (srcLen > prevEnd) {
    bufBytes(outBuf, (srcPtr + (prevEnd as usize)) as ptr<u8>, srcLen - prevEnd);
  }
  return bufLen(outBuf);
}

@unsafe
export fn unparseSplice(
  srcPtr: usize,
  srcLen: i32,
  startOff: i32,
  endOff: i32,
  replPtr: usize,
  replLen: i32,
  outBuf: usize
): i32 {
  let s: i32 = startOff > 0 ? startOff : 0;
  if (s > srcLen) s = srcLen;
  let e: i32 = endOff >= s ? endOff : s;
  if (e > srcLen) e = srcLen;
  if (s > 0) bufBytes(outBuf, srcPtr as ptr<u8>, s);
  if (replLen > 0) bufBytes(outBuf, replPtr as ptr<u8>, replLen);
  if (e < srcLen) bufBytes(outBuf, (srcPtr + (e as usize)) as ptr<u8>, srcLen - e);
  return bufLen(outBuf);
}

export struct EditOp {
  startOff: i32;
  endOff: i32;
  replPtr: usize;
  replLen: i32;
}

export struct EditSession {
  srcPtr: usize;
  srcLen: i32;
  editsPtr: usize;
  count: i32;
  cap: i32;
}

export fn unparseSessionNew(srcPtr: usize, srcLen: i32): usize {
  let sp: usize = alloc(sizeof(EditSession));
  let s: EditSession = changetype<EditSession>(sp);
  s.srcPtr = srcPtr;
  s.srcLen = srcLen;
  s.cap = 64;
  s.editsPtr = alloc(s.cap * sizeof(EditOp));
  s.count = 0;
  return sp;
}

export fn unparseSessionAdd(
  sessPtr: usize,
  startOff: i32,
  endOff: i32,
  replPtr: usize,
  replLen: i32
): bool {
  if (sessPtr == 0) return false;
  let s: EditSession = changetype<EditSession>(sessPtr);
  if (s.count >= s.cap) {
    let newCap: i32 = s.cap * 2;
    let newArr: usize = alloc(newCap * sizeof(EditOp));
    let oldBytes: ptr<u8> = s.editsPtr as ptr<u8>;
    let newBytes: ptr<u8> = newArr as ptr<u8>;
    let totalB: i32 = s.count * sizeof(EditOp);
    for (let i: i32 = 0; i < totalB; i++) newBytes[i] = oldBytes[i];
    s.editsPtr = newArr;
    s.cap = newCap;
  }
  let st: i32 = startOff > 0 ? startOff : 0;
  if (st > s.srcLen) st = s.srcLen;
  let en: i32 = endOff >= st ? endOff : st;
  if (en > s.srcLen) en = s.srcLen;
  let op: EditOp = changetype<EditOp>(s.editsPtr + ((s.count * sizeof(EditOp)) as usize));
  op.startOff = st;
  op.endOff = en;
  op.replPtr = replPtr;
  op.replLen = replLen > 0 ? replLen : 0;
  s.count += 1;
  return true;
}

@unsafe
export fn unparseSessionApply(sessPtr: usize, outBuf: usize): i32 {
  if (sessPtr == 0 || outBuf == 0) return 0;
  let s: EditSession = changetype<EditSession>(sessPtr);
  let n: i32 = s.count;
  let order: ptr<i32> = alloc((n > 0 ? n : 1) * 4) as ptr<i32>;
  for (let i: i32 = 0; i < n; i++) order[i] = i;

  for (let i: i32 = 1; i < n; i++) {
    let keyIdx: i32 = order[i];
    let keyOp: EditOp = changetype<EditOp>(s.editsPtr + ((keyIdx * sizeof(EditOp)) as usize));
    let j: i32 = i - 1;
    while (j >= 0) {
      let curOp: EditOp = changetype<EditOp>(s.editsPtr + ((order[j] * sizeof(EditOp)) as usize));
      if (curOp.startOff < keyOp.startOff || (curOp.startOff == keyOp.startOff && curOp.endOff <= keyOp.endOff)) break;
      order[j + 1] = order[j];
      j -= 1;
    }
    order[j + 1] = keyIdx;
  }

  let cursor: i32 = 0;
  for (let i: i32 = 0; i < n; i++) {
    let op: EditOp = changetype<EditOp>(s.editsPtr + ((order[i] * sizeof(EditOp)) as usize));
    if (op.startOff < cursor) continue;
    if (op.startOff > cursor) {
      bufBytes(outBuf, (s.srcPtr + (cursor as usize)) as ptr<u8>, op.startOff - cursor);
    }
    if (op.replLen > 0 && op.replPtr != 0) {
      bufBytes(outBuf, op.replPtr as ptr<u8>, op.replLen);
    }
    cursor = op.endOff;
  }
  if (cursor < s.srcLen) {
    bufBytes(outBuf, (s.srcPtr + (cursor as usize)) as ptr<u8>, s.srcLen - cursor);
  }
  return bufLen(outBuf);
}

@unsafe
function addBiKw(lexPtr: usize, en: usize, enLen: i32, loc: usize, locLen: i32, mask: i32, id: i32): void {
  dslAddKeywordLang(lexPtr, en, enLen, LEX_KW_BASE + id, LANG_EN);
  dslAddKeywordLang(lexPtr, loc, locLen, LEX_KW_BASE + id, mask);
}

@unsafe
function registerTranslatorLexicon(lexPtr: usize): void {
  addBiKw(lexPtr, "fn" as usize, 2, "دالة" as usize, 8, LANG_AR, 1);
  addBiKw(lexPtr, "let" as usize, 3, "متغير" as usize, 10, LANG_AR, 2);
  addBiKw(lexPtr, "const" as usize, 5, "ثابت" as usize, 8, LANG_AR, 3);
  addBiKw(lexPtr, "struct" as usize, 6, "هيكل" as usize, 8, LANG_AR, 4);
  addBiKw(lexPtr, "if" as usize, 2, "اذا" as usize, 6, LANG_AR, 5);
  addBiKw(lexPtr, "else" as usize, 4, "والا" as usize, 8, LANG_AR, 6);
  addBiKw(lexPtr, "while" as usize, 5, "طالما" as usize, 10, LANG_AR, 7);
  addBiKw(lexPtr, "for" as usize, 3, "لكل" as usize, 6, LANG_AR, 8);
  addBiKw(lexPtr, "in" as usize, 2, "في" as usize, 4, LANG_AR, 9);
  addBiKw(lexPtr, "return" as usize, 6, "ارجع" as usize, 8, LANG_AR, 10);
  addBiKw(lexPtr, "true" as usize, 4, "صحيح" as usize, 8, LANG_AR, 11);
  addBiKw(lexPtr, "false" as usize, 5, "خطأ" as usize, 6, LANG_AR, 12);
  addBiKw(lexPtr, "import" as usize, 6, "استورد" as usize, 12, LANG_AR, 13);
  addBiKw(lexPtr, "from" as usize, 4, "من" as usize, 4, LANG_AR, 14);
  addBiKw(lexPtr, "export" as usize, 6, "صدر" as usize, 6, LANG_AR, 15);
  addBiKw(lexPtr, "type" as usize, 4, "نوع" as usize, 6, LANG_AR, 16);
  addBiKw(lexPtr, "match" as usize, 5, "طابق" as usize, 8, LANG_AR, 17);
  addBiKw(lexPtr, "break" as usize, 5, "اكسر" as usize, 8, LANG_AR, 18);
  addBiKw(lexPtr, "continue" as usize, 8, "واصل" as usize, 8, LANG_AR, 19);
  dslAddKeywordLang(lexPtr, "funcion" as usize, 7, LEX_KW_BASE + 1, LANG_ES);
  dslAddKeywordLang(lexPtr, "sea" as usize, 3, LEX_KW_BASE + 2, LANG_ES);
  dslAddKeywordLang(lexPtr, "si" as usize, 2, LEX_KW_BASE + 5, LANG_ES | LANG_FR);
  dslAddKeywordLang(lexPtr, "retornar" as usize, 8, LEX_KW_BASE + 10, LANG_ES);
  dslAddKeywordLang(lexPtr, "fonction" as usize, 8, LEX_KW_BASE + 1, LANG_FR);
  dslAddKeywordLang(lexPtr, "soit" as usize, 4, LEX_KW_BASE + 2, LANG_FR);
  dslAddKeywordLang(lexPtr, "retourner" as usize, 9, LEX_KW_BASE + 10, LANG_FR);
  dslAddKeywordLang(lexPtr, "関数" as usize, 6, LEX_KW_BASE + 1, LANG_JA);
  dslAddKeywordLang(lexPtr, "変数" as usize, 6, LEX_KW_BASE + 2, LANG_JA);
  dslAddKeywordLang(lexPtr, "もし" as usize, 6, LEX_KW_BASE + 5, LANG_JA);
  dslAddKeywordLang(lexPtr, "戻す" as usize, 6, LEX_KW_BASE + 10, LANG_JA);
}

@unsafe
export fn unparserMain(): i32 {
  arenaInit(32);
  let argc: i32 = host_arg_count();
  if (argc < 1) return 1;

  let inPath: usize = alloc(512);
  let inLen: i32 = 0;
  let outPath: usize = alloc(512);
  let outLen: i32 = 0;
  let targetLangMask: i32 = 0;
  let argBuf: usize = alloc(512);

  let ai: i32 = 0;
  while (ai < argc) {
    let al: i32 = host_arg_get(ai, argBuf, 512);
    if (al == 2 && load<u8>(argBuf) == 45 && load<u8>(argBuf + 1) == 111 && ai + 1 < argc) {
      ai += 1;
      outLen = host_arg_get(ai, outPath, 512);
    } else if (
      al > 7 &&
      load<u8>(argBuf) == 45 && load<u8>(argBuf + 1) == 45 &&
      load<u8>(argBuf + 2) == 108 && load<u8>(argBuf + 3) == 97 &&
      load<u8>(argBuf + 4) == 110 && load<u8>(argBuf + 5) == 103 &&
      load<u8>(argBuf + 6) == 61
    ) {
      targetLangMask = dslLangTagToMask(argBuf + 7, al - 7);
    } else if (inLen == 0 && al > 0) {
      for (let k: i32 = 0; k < al; k++) store<u8>(inPath + (k as usize), load<u8>(argBuf + (k as usize)));
      inLen = al;
    }
    ai += 1;
  }
  if (inLen <= 0) return 1;

  let srcBuf: usize = alloc(262144);
  let srcLen: i32 = host_read_file(inPath, inLen, srcBuf, 262144);
  if (srcLen < 0) return 1;

  let outBuf: usize = bufNew(65536);
  if (targetLangMask != 0) {
    let lexPtr: usize = dslNewLexer(srcBuf, srcLen);
    dslSetLangMask(lexPtr, LANG_ALL);
    registerTranslatorLexicon(lexPtr);
    translateSourceWithLexer(srcBuf, srcLen, lexPtr, targetLangMask, outBuf);
  } else {
    formatSource(srcBuf, srcLen, outBuf);
  }

  if (outLen > 0) {
    host_write_file(outPath, outLen, changetype<Buf>(outBuf).data as usize, bufLen(outBuf));
    return 0;
  }

  host_print(changetype<Buf>(outBuf).data as usize, bufLen(outBuf));
  return 0;
}
