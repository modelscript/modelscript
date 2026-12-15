// SPDX-License-Identifier: AGPL-3.0-or-later
// Standardized LSP Feature, Semantic Token & Buffer Runtime
// Ported from packages/dsl/src/codegen/runtime/parser/{lsp-features,lsp-buffers,lsp-tokens}.ts
import { alloc, scratchAlloc, scratchMark, scratchReset } from "../stage0/arena";
import { bufByte, bufI32, bufStr } from "../src/buf";
import { CST_ERROR, CstArena, CstNode, cstNodePtr } from "./linear-cst";

export const LSP_DIAG_ERROR: i32 = 1;
export const LSP_DIAG_WARN: i32 = 2;
export const LSP_DIAG_INFO: i32 = 3;
export const LSP_DIAG_HINT: i32 = 4;

export struct LspSemToken {
  line: i32;
  col: i32;
  len: i32;
  tokenType: i32;
  modifiers: i32;
}

export struct LspDiag {
  startLine: i32;
  startCol: i32;
  endLine: i32;
  endCol: i32;
  severity: i32;
  code: i32;
  msgPtr: usize;
  msgLen: i32;
}

export struct LspSymbol {
  namePtr: usize;
  nameLen: i32;
  kind: i32;
  startLine: i32;
  startCol: i32;
  endLine: i32;
  endCol: i32;
}

export struct LspFeatureBuf {
  toksPtr: usize;
  tokCount: i32;
  tokCap: i32;
  diagsPtr: usize;
  diagCount: i32;
  diagCap: i32;
  symsPtr: usize;
  symCount: i32;
  symCap: i32;
}

@unsafe
export function lspBufNew(initCap: i32): usize {
  let cap: i32 = initCap > 16 ? initCap : 64;
  let bPtr: usize = alloc(sizeof(LspFeatureBuf));
  let b: LspFeatureBuf = changetype<LspFeatureBuf>(bPtr);
  b.toksPtr = alloc(cap * sizeof(LspSemToken));
  b.tokCount = 0;
  b.tokCap = cap;
  b.diagsPtr = alloc(cap * sizeof(LspDiag));
  b.diagCount = 0;
  b.diagCap = cap;
  b.symsPtr = alloc(cap * sizeof(LspSymbol));
  b.symCount = 0;
  b.symCap = cap;
  return bPtr;
}

@unsafe
export function lspBufReset(bufPtr: usize): void {
  if (bufPtr == 0) return;
  let b: LspFeatureBuf = changetype<LspFeatureBuf>(bufPtr);
  b.tokCount = 0;
  b.diagCount = 0;
  b.symCount = 0;
}

@unsafe
function copyBytes(dst: usize, src: usize, totalBytes: i32): void {
  for (let i: i32 = 0; i < totalBytes; i++) {
    store<u8>(dst + (i as usize), load<u8>(src + (i as usize)));
  }
}

@unsafe
export function lspPushSemToken(
  bufPtr: usize,
  line: i32,
  col: i32,
  len: i32,
  tokenType: i32,
  modifiers: i32
): void {
  if (bufPtr == 0 || len <= 0) return;
  let b: LspFeatureBuf = changetype<LspFeatureBuf>(bufPtr);
  if (b.tokCount >= b.tokCap) {
    let nc: i32 = b.tokCap * 2;
    let np: usize = alloc(nc * sizeof(LspSemToken));
    copyBytes(np, b.toksPtr, b.tokCount * sizeof(LspSemToken));
    b.toksPtr = np;
    b.tokCap = nc;
  }
  let t: LspSemToken = changetype<LspSemToken>(
    b.toksPtr + ((b.tokCount * sizeof(LspSemToken)) as usize)
  );
  t.line = line;
  t.col = col;
  t.len = len;
  t.tokenType = tokenType;
  t.modifiers = modifiers;
  b.tokCount += 1;
}

@unsafe
export function lspPushDiag(
  bufPtr: usize,
  startLine: i32,
  startCol: i32,
  endLine: i32,
  endCol: i32,
  severity: i32,
  code: i32,
  msgPtr: usize,
  msgLen: i32
): void {
  if (bufPtr == 0) return;
  let b: LspFeatureBuf = changetype<LspFeatureBuf>(bufPtr);
  if (b.diagCount >= b.diagCap) {
    let nc: i32 = b.diagCap * 2;
    let np: usize = alloc(nc * sizeof(LspDiag));
    copyBytes(np, b.diagsPtr, b.diagCount * sizeof(LspDiag));
    b.diagsPtr = np;
    b.diagCap = nc;
  }
  let d: LspDiag = changetype<LspDiag>(
    b.diagsPtr + ((b.diagCount * sizeof(LspDiag)) as usize)
  );
  d.startLine = startLine;
  d.startCol = startCol;
  d.endLine = endLine;
  d.endCol = endCol;
  d.severity = severity;
  d.code = code;
  d.msgPtr = msgPtr;
  d.msgLen = msgLen;
  b.diagCount += 1;
}

@unsafe
export function lspPushSymbol(
  bufPtr: usize,
  namePtr: usize,
  nameLen: i32,
  kind: i32,
  startLine: i32,
  startCol: i32,
  endLine: i32,
  endCol: i32
): void {
  if (bufPtr == 0) return;
  let b: LspFeatureBuf = changetype<LspFeatureBuf>(bufPtr);
  if (b.symCount >= b.symCap) {
    let nc: i32 = b.symCap * 2;
    let np: usize = alloc(nc * sizeof(LspSymbol));
    copyBytes(np, b.symsPtr, b.symCount * sizeof(LspSymbol));
    b.symsPtr = np;
    b.symCap = nc;
  }
  let s: LspSymbol = changetype<LspSymbol>(
    b.symsPtr + ((b.symCount * sizeof(LspSymbol)) as usize)
  );
  s.namePtr = namePtr;
  s.nameLen = nameLen;
  s.kind = kind;
  s.startLine = startLine;
  s.startCol = startCol;
  s.endLine = endLine;
  s.endCol = endCol;
  b.symCount += 1;
}

@unsafe
function emitJsonEscapedStr(outBufPtr: usize, sPtr: usize, sLen: i32): void {
  bufByte(outBufPtr, 34); // '"'
  if (sPtr != 0 && sLen > 0) {
    for (let i: i32 = 0; i < sLen; i++) {
      let ch: i32 = load<u8>(sPtr + (i as usize)) as i32;
      if (ch == 34 || ch == 92) {
        bufByte(outBufPtr, 92);
        bufByte(outBufPtr, ch);
      } else if (ch == 10) {
        bufStr(outBufPtr, "\\n");
      } else if (ch == 13) {
        bufStr(outBufPtr, "\\r");
      } else if (ch == 9) {
        bufStr(outBufPtr, "\\t");
      } else if (ch >= 32) {
        bufByte(outBufPtr, ch);
      }
    }
  }
  bufByte(outBufPtr, 34); // '"'
}

@unsafe
export function lspEmitSemTokensDelta(bufPtr: usize, outBufPtr: usize): void {
  if (outBufPtr == 0) return;
  bufByte(outBufPtr, 91); // '['
  if (bufPtr != 0) {
    let b: LspFeatureBuf = changetype<LspFeatureBuf>(bufPtr);
    let prevLine: i32 = 0;
    let prevCol: i32 = 0;
    let first: bool = true;
    for (let i: i32 = 0; i < b.tokCount; i++) {
      let t: LspSemToken = changetype<LspSemToken>(
        b.toksPtr + ((i * sizeof(LspSemToken)) as usize)
      );
      if (t.line < prevLine) continue;
      let dLine: i32 = t.line - prevLine;
      let dCol: i32 = dLine == 0 ? t.col - prevCol : t.col;
      if (dCol < 0) continue;

      if (!first) bufByte(outBufPtr, 44);
      first = false;
      bufI32(outBufPtr, dLine);
      bufByte(outBufPtr, 44);
      bufI32(outBufPtr, dCol);
      bufByte(outBufPtr, 44);
      bufI32(outBufPtr, t.len);
      bufByte(outBufPtr, 44);
      bufI32(outBufPtr, t.tokenType);
      bufByte(outBufPtr, 44);
      bufI32(outBufPtr, t.modifiers);

      prevLine = t.line;
      prevCol = t.col;
    }
  }
  bufByte(outBufPtr, 93); // ']'
}

@unsafe
function emitJsonRange(outBufPtr: usize, sl: i32, sc: i32, el: i32, ec: i32): void {
  bufStr(outBufPtr, "{\"start\":{\"line\":");
  bufI32(outBufPtr, sl);
  bufStr(outBufPtr, ",\"character\":");
  bufI32(outBufPtr, sc);
  bufStr(outBufPtr, "},\"end\":{\"line\":");
  bufI32(outBufPtr, el);
  bufStr(outBufPtr, ",\"character\":");
  bufI32(outBufPtr, ec);
  bufStr(outBufPtr, "}}");
}

@unsafe
export function lspEmitResponseJson(bufPtr: usize, outBufPtr: usize): void {
  if (outBufPtr == 0) return;
  bufStr(outBufPtr, "{\"semanticTokens\":{\"data\":");
  lspEmitSemTokensDelta(bufPtr, outBufPtr);
  bufStr(outBufPtr, "},\"diagnostics\":[");

  if (bufPtr != 0) {
    let b: LspFeatureBuf = changetype<LspFeatureBuf>(bufPtr);
    for (let i: i32 = 0; i < b.diagCount; i++) {
      if (i > 0) bufByte(outBufPtr, 44);
      let d: LspDiag = changetype<LspDiag>(
        b.diagsPtr + ((i * sizeof(LspDiag)) as usize)
      );
      bufStr(outBufPtr, "{\"range\":");
      emitJsonRange(outBufPtr, d.startLine, d.startCol, d.endLine, d.endCol);
      bufStr(outBufPtr, ",\"severity\":");
      bufI32(outBufPtr, d.severity);
      bufStr(outBufPtr, ",\"code\":");
      bufI32(outBufPtr, d.code);
      bufStr(outBufPtr, ",\"message\":");
      emitJsonEscapedStr(outBufPtr, d.msgPtr, d.msgLen);
      bufByte(outBufPtr, 125); // '}'
    }
  }

  bufStr(outBufPtr, "],\"symbols\":[");
  if (bufPtr != 0) {
    let b: LspFeatureBuf = changetype<LspFeatureBuf>(bufPtr);
    for (let i: i32 = 0; i < b.symCount; i++) {
      if (i > 0) bufByte(outBufPtr, 44);
      let s: LspSymbol = changetype<LspSymbol>(
        b.symsPtr + ((i * sizeof(LspSymbol)) as usize)
      );
      bufStr(outBufPtr, "{\"name\":");
      emitJsonEscapedStr(outBufPtr, s.namePtr, s.nameLen);
      bufStr(outBufPtr, ",\"kind\":");
      bufI32(outBufPtr, s.kind);
      bufStr(outBufPtr, ",\"range\":");
      emitJsonRange(outBufPtr, s.startLine, s.startCol, s.endLine, s.endCol);
      bufByte(outBufPtr, 125); // '}'
    }
  }
  bufStr(outBufPtr, "]}");
}

@unsafe
export function lspCollectCstErrors(bufPtr: usize, arenaPtr: usize, rootId: i32): i32 {
  if (bufPtr == 0 || arenaPtr == 0 || rootId < 0) return 0;
  let a: CstArena = changetype<CstArena>(arenaPtr);
  let mark: usize = scratchMark();
  let cap: i32 = 1024;
  let stack: ptr<i32> = scratchAlloc(cap * 4) as ptr<i32>;
  let sp: i32 = 0;
  stack[sp] = rootId;
  sp += 1;
  let errCount: i32 = 0;

  while (sp > 0) {
    sp -= 1;
    let nid: i32 = stack[sp];
    let n: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, nid));
    if (n.kind == CST_ERROR) {
      let sPos: i32 = n.start >= 0 ? n.start : 0;
      let ePos: i32 = n.end >= sPos ? n.end : sPos;
      let line: i32 = 0;
      let lineStart: i32 = 0;
      let limit: i32 = sPos < a.srcLen ? sPos : a.srcLen;
      for (let i: i32 = 0; i < limit; i++) {
        if ((load<u8>(a.srcPtr + (i as usize)) as i32) == 10) {
          line += 1;
          lineStart = i + 1;
        }
      }
      let col: i32 = sPos - lineStart;
      let eCol: i32 = col + (ePos - sPos);
      lspPushDiag(bufPtr, line, col, line, eCol, LSP_DIAG_ERROR, 1001, 0, 0);
      errCount += 1;
    }
    let c: i32 = n.firstChild;
    while (c >= 0 && sp < cap) {
      stack[sp] = c;
      sp += 1;
      c = changetype<CstNode>(cstNodePtr(arenaPtr, c)).nextSibling;
    }
  }
  scratchReset(mark);
  return errCount;
}
