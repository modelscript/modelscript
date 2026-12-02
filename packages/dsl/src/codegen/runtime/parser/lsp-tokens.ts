// SPDX-License-Identifier: AGPL-3.0-or-later

import { ChunkedUint32Array, createChunkedUint32Array } from "../core/array";
import {
  atomicChunkAlloc,
  atomicChunkFree,
  FLAG_HAS_ERROR,
  FLAG_INVISIBLE,
  FLAG_IS_INSERTED,
  FLAG_IS_LIST,
  FLAG_LSP_TRAVERSED,
  getNodeByteLength,
  getNodeFirstChild,
  getNodeFlags,
  getNodeNextSibling,
  getNodePadding,
  getNodeType,
  setNodeFlags,
} from "../arena";
import { NODE_TYPE_ERROR } from "./engine";
import {
  currentScannerState,
  inputLength,
  is_extra_token,
  lexExtraToken,
  lexLen,
  lexPos,
  MAX_SYMBOL_ID,
  MAX_TERMINAL_ID,
  peekChar,
  peekCharLen,
  restoreLexerAuxState,
  saveLexerAuxState,
  setCurrentScannerState,
  setLexLen,
  setLexPos,
  setSrcLexPos,
  srcLexPos,
  type_semantic_data,
  type_semantics,
} from "../parser";
import {
  ensureLspBuffers,
  ensureTraverseStack,
  flushBinaryBuffer,
  getInErrorFromStack,
  getNodeLeadingPad,
  getOffsetFromStack,
  globalAstRoot,
  lsp_clearVisited,
  pushVisitedNode,
  t_lspBinaryBuffer,
  t_lspFlatBinaryBuffer,
  t_lspOffsetStack,
  t_lspTraverseStack,
} from "./lsp-buffers";

function emitSemanticTokenSpan(offset: u32, cLen: u32, tokenTypeId: i32, bitmask: i32, rangeStart: u32, rangeEnd: u32): void {
  if (cLen == 0 || offset >= inputLength) return;
  if (cLen > inputLength || offset + cLen > inputLength || offset + cLen < offset) {
    cLen = inputLength - offset;
  }
  if (offset + cLen <= rangeStart || offset >= rangeEnd) return;

  let segStart: u32 = offset;
  let segLen: u32 = 0;
  let i: u32 = 0;
  while (i < cLen) {
    let c = peekChar(offset + i);
    let chLen = peekCharLen(offset + i);
    if (chLen == 0) chLen = 1;
    if (c == 10 || c == 13) {
      if (segLen > 0 && segStart + segLen > rangeStart && segStart < rangeEnd) {
        t_lspBinaryBuffer.push(segStart);
        t_lspBinaryBuffer.push(segLen);
        t_lspBinaryBuffer.push(tokenTypeId);
        t_lspBinaryBuffer.push(bitmask);
      }
      if (c == 13 && i + chLen < cLen && peekChar(offset + i + chLen) == 10) {
        let nextLen = peekCharLen(offset + i + chLen);
        i += chLen + (nextLen > 0 ? nextLen : 1);
      } else {
        i += chLen;
      }
      segStart = offset + i;
      segLen = 0;
    } else {
      segLen += chLen;
      i += chLen;
    }
  }
  if (segLen > 0 && segStart + segLen > rangeStart && segStart < rangeEnd) {
    t_lspBinaryBuffer.push(segStart);
    t_lspBinaryBuffer.push(segLen);
    t_lspBinaryBuffer.push(tokenTypeId);
    t_lspBinaryBuffer.push(bitmask);
  }
}

function emitExtraSemanticTokensInRange(gapStart: u32, gapEnd: u32, rangeStart: u32, rangeEnd: u32): void {
  if (gapEnd <= gapStart || gapStart >= inputLength) return;
  if (gapEnd > inputLength) gapEnd = inputLength;
  if (gapEnd <= rangeStart || gapStart >= rangeEnd) return;

  if (gapEnd - gapStart == 1) {
    let ch = peekChar(gapStart);
    if (ch == 32 || ch == 9 || ch == 10 || ch == 13) return;
  }

  let pos = gapStart;
  while (pos < gapEnd) {
    let tok = lexExtraToken(pos);
    if (tok == -2) {
      let tokStart = srcLexPos > pos ? srcLexPos : pos;
      if (tokStart >= gapEnd || tokStart >= rangeEnd) break;
      if (lexLen == 0) {
        pos = tokStart + 1;
        continue;
      }
      let tokEnd = tokStart + lexLen;
      if (tokEnd > gapEnd) tokEnd = gapEnd;
      if (tokEnd > rangeStart) {
        emitSemanticTokenSpan(tokStart, tokEnd - tokStart, 9, 0, rangeStart, rangeEnd);
      }
      pos = tokEnd;
      continue;
    }
    if (tok < 0 || tok > MAX_TERMINAL_ID || load<u8>(is_extra_token + tok) != 1) {
      break;
    }
    let tokStart = srcLexPos > pos ? srcLexPos : pos;
    if (tokStart >= gapEnd || tokStart >= rangeEnd) break;
    if (lexLen == 0) {
      pos = tokStart + 1;
      continue;
    }
    let tokEnd = tokStart + lexLen;
    if (tokEnd > gapEnd) tokEnd = gapEnd;

    if (tokEnd > rangeStart) {
      let semOffset: i32 = -1;
      // @ts-ignore
      if ((tok as i32) <= MAX_SYMBOL_ID) {
        // @ts-ignore
        semOffset = load<i32>(type_semantics + tok * 4);
      }
      if (semOffset != -1) {
        let numSemantics = load<i32>(type_semantic_data + semOffset * 4);
        for (let i = 0; i < numSemantics; i++) {
          let base = semOffset + 1 + i * 4;
          let childIdx = load<i32>(type_semantic_data + (base << 2));
          if (childIdx == -1) {
            let tokenTypeId = load<i32>(type_semantic_data + ((base + 2) << 2));
            let bitmask = load<i32>(type_semantic_data + ((base + 3) << 2));
            emitSemanticTokenSpan(tokStart, tokEnd - tokStart, tokenTypeId, bitmask, rangeStart, rangeEnd);
          }
        }
      }
    }
    pos = tokEnd;
  }
}

function emitSemanticTokensForNode(
  targetNode: u32,
  offset: u32,
  tokenTypeId: i32,
  bitmask: i32,
  inputLength: u32,
  rangeStart: u32,
  rangeEnd: u32,
): void {
  let flags = getNodeFlags(targetNode);
  if ((flags & FLAG_IS_INSERTED) != 0) return;

  if ((flags & FLAG_IS_LIST) != 0) {
    let curr = getNodeFirstChild(targetNode);
    let currOffset = offset;
    let idx = 0;
    while (curr != 0) {
      let cPad = getNodePadding(curr);
      let cLen = getNodeByteLength(curr);
      if (idx > 0) currOffset += cPad;
      let start = currOffset;
      if (start >= rangeEnd) break;
      if (start + cLen > rangeStart) {
        emitSemanticTokensForNode(curr, start, tokenTypeId, bitmask, inputLength, rangeStart, rangeEnd);
      }
      currOffset = start + cLen;
      idx++;
      curr = getNodeNextSibling(curr);
    }
    return;
  }

  while ((flags & FLAG_INVISIBLE) != 0) {
    let inner = getNodeFirstChild(targetNode);
    if (inner == 0) break;
    targetNode = inner;
    flags = getNodeFlags(targetNode);
    if ((flags & FLAG_IS_INSERTED) != 0) return;
    if ((flags & FLAG_IS_LIST) != 0) {
      emitSemanticTokensForNode(targetNode, offset, tokenTypeId, bitmask, inputLength, rangeStart, rangeEnd);
      return;
    }
  }

  let cLen = getNodeByteLength(targetNode);
  if (cLen > 0 && offset + cLen > rangeStart && offset < rangeEnd) {
    emitSemanticTokenSpan(offset, cLen, tokenTypeId, bitmask, rangeStart, rangeEnd);
  }
}

/**
 * Extracts and serializes Semantic Tokens for syntax highlighting restricted to `[rangeStart, rangeEnd)`.
 * Operates purely on the unmanaged heap to format tokens strictly ordered by byte offset.
 * Uses static semantic maps (`type_semantics`) embedded by the code generator.
 * @returns The number of semantic token primitives inside `t_lspBinaryBuffer`.
 */
export function lsp_semanticTokens_range(astRoot: u32, rangeStart: u32, rangeEnd: u32): u32 {
  ensureLspBuffers();

  if (rangeEnd > inputLength) rangeEnd = inputLength;
  if (astRoot == 0 || rangeStart >= rangeEnd) {
    flushBinaryBuffer();
    return 0;
  }
  globalAstRoot = astRoot;

  let savedLexPos = lexPos;
  let savedSrcLexPos = srcLexPos;
  let savedLexLen = lexLen;
  let savedScannerState = currentScannerState;
  let savedLexAux = saveLexerAuxState();

  let rootStart = getNodeLeadingPad(astRoot);
  let rootLen = getNodeByteLength(astRoot);
  if (rootStart > 0 && rootStart > rangeStart) {
    emitExtraSemanticTokensInRange(0, rootStart, rangeStart, rangeEnd);
  }

  let stackTop: u32 = 0;
  if (rootStart + rootLen > rangeStart && rootStart < rangeEnd) {
    t_lspTraverseStack[stackTop] = astRoot;
    t_lspOffsetStack[stackTop] = rootStart;
    stackTop++;
  }

  while (stackTop > 0) {
    stackTop--;
    let node = load<u32>(changetype<usize>(t_lspTraverseStack) + stackTop * 4);
    let offsetStackVal = load<u32>(changetype<usize>(t_lspOffsetStack) + stackTop * 4);
    let start = getOffsetFromStack(offsetStackVal);
    let inError = getInErrorFromStack(offsetStackVal);

    let flags = getNodeFlags(node);
    if ((flags & FLAG_LSP_TRAVERSED) != 0) continue;
    setNodeFlags(node, flags | FLAG_LSP_TRAVERSED);

    pushVisitedNode(node);

    let pad = getNodePadding(node);
    let len = getNodeByteLength(node);
    let type = getNodeType(node);
    let isErrorNode = type == 0;
    let nodeStart = start;

    let hasError = (flags & FLAG_HAS_ERROR) != 0;

    let semOffset: i32 = -1;
    // @ts-ignore
    if (!isErrorNode && (type as i32) <= MAX_SYMBOL_ID) {
      // @ts-ignore
      semOffset = load<i32>(type_semantics + type * 4);
    }
    if (semOffset != -1) {
      let numSemantics = load<i32>(type_semantic_data + semOffset * 4);
      for (let i = 0; i < numSemantics; i++) {
        let base = semOffset + 1 + i * 4;
        let childIdx = load<i32>(type_semantic_data + (base << 2));
        let expectedSymId = load<i32>(type_semantic_data + ((base + 1) << 2));
        let tokenTypeId = load<i32>(type_semantic_data + ((base + 2) << 2));
        let bitmask = load<i32>(type_semantic_data + ((base + 3) << 2));

        if (childIdx == -1) {
          emitSemanticTokensForNode(node, nodeStart, tokenTypeId, bitmask, inputLength, rangeStart, rangeEnd);
          continue;
        }

        let child = getNodeFirstChild(node);
        let childCount = 0;
        let targetChild: u32 = 0;
        let currOffset = nodeStart;
        let childOffset: u32 = 0;
        let currChildIdx: i32 = 0;

        while (child != 0) {
          let cPad = getNodePadding(child);
          let cType = getNodeType(child);
          let cFlags = getNodeFlags(child);
          let cLen = getNodeByteLength(child);
          let isExtra = cType == NODE_TYPE_ERROR;

          if (currChildIdx > 0) {
            currOffset += cPad;
          }
          let childStart = currOffset;

          if (!isExtra) {
            if (childCount == childIdx) {
              targetChild = child;
              childOffset = childStart;
              break;
            }
            childCount++;
          }
          currOffset = childStart + cLen;
          currChildIdx++;
          child = getNodeNextSibling(child);
        }

        if (targetChild != 0 && (expectedSymId == 0 || (getNodeType(targetChild) as i32) == expectedSymId)) {
          emitSemanticTokensForNode(targetChild, childOffset, tokenTypeId, bitmask, inputLength, rangeStart, rangeEnd);
        }
      }
    }

    let child = getNodeFirstChild(node);
    if (child != 0) {
      let pushedCount: u32 = 0;
      let currOffset = nodeStart;
      let errorFlagBit: u32 = (isErrorNode || inError) ? 0x80000000 : 0;
      let currChildIdx: i32 = 0;
      while (child != 0) {
        let padVal = getNodePadding(child);
        let childByteLen = getNodeByteLength(child);
        if (currChildIdx > 0) {
          if (padVal > 0 && currOffset < rangeEnd && currOffset + padVal > rangeStart) {
            emitExtraSemanticTokensInRange(currOffset, currOffset + padVal, rangeStart, rangeEnd);
          }
          currOffset += padVal;
        }
        let childStart = currOffset;
        if (childStart >= rangeEnd) break;
        let childEnd = childStart + childByteLen;
        if (childEnd > rangeStart) {
          ensureTraverseStack(stackTop + pushedCount + 1);
          let slot = stackTop + pushedCount;
          t_lspTraverseStack[slot] = child;
          t_lspOffsetStack[slot] = childStart | errorFlagBit;
          pushedCount++;
        }
        currOffset = childEnd;
        currChildIdx++;
        child = getNodeNextSibling(child);
      }
      if (pushedCount > 1) {
        let lo: u32 = stackTop;
        let hi: u32 = stackTop + pushedCount - 1;
        while (lo < hi) {
          let tmpNode = t_lspTraverseStack[lo];
          t_lspTraverseStack[lo] = t_lspTraverseStack[hi];
          t_lspTraverseStack[hi] = tmpNode;
          let tmpOff = t_lspOffsetStack[lo];
          t_lspOffsetStack[lo] = t_lspOffsetStack[hi];
          t_lspOffsetStack[hi] = tmpOff;
          lo++;
          hi--;
        }
      }
      stackTop += pushedCount;
    }
  }

  let trailingStart = rootStart + rootLen;
  if (trailingStart >= rootStart && trailingStart < inputLength && trailingStart < rangeEnd && inputLength > rangeStart) {
    emitExtraSemanticTokensInRange(trailingStart, inputLength, rangeStart, rangeEnd);
  }

  setLexPos(savedLexPos);
  setSrcLexPos(savedSrcLexPos);
  setLexLen(savedLexLen);
  setCurrentScannerState(savedScannerState);
  restoreLexerAuxState(savedLexAux);

  lsp_clearVisited();
  flushBinaryBuffer();
  sortSemanticTokens(changetype<usize>(t_lspFlatBinaryBuffer), t_lspBinaryBuffer.length / 4);
  return t_lspBinaryBuffer.length / 4;
}

/**
 * Extracts and serializes Semantic Tokens for syntax highlighting.
 * Operates purely on the unmanaged heap to format tokens strictly ordered by byte offset.
 * Uses static semantic maps (`type_semantics`) embedded by the code generator.
 * @returns The number of semantic token primitives inside `t_lspBinaryBuffer`.
 */
export function lsp_semanticTokens_full(astRoot: u32): u32 {
  return lsp_semanticTokens_range(astRoot, 0, inputLength);
}

/**
 * Unmanaged view over a 16-byte LSP semantic token record in linear memory.
 */
@unmanaged
export class SemanticTokenRecord {
  startByte: u32;
  length: u32;
  tokenType: u32;
  modifiers: u32;

  @inline static at(flatPtr: usize, index: u32): SemanticTokenRecord {
    return changetype<SemanticTokenRecord>(flatPtr + (((index as usize) << 4)));
  }

  @inline copyFrom(other: SemanticTokenRecord): void {
    this.startByte = other.startByte;
    this.length = other.length;
    this.tokenType = other.tokenType;
    this.modifiers = other.modifiers;
  }
}

function sortSemanticTokens(flatPtr: usize, numTokens: u32): void {
  if (numTokens <= 1) return;

  // Stable insertion sort for small token arrays
  if (numTokens <= 32) {
    for (let i: u32 = 1; i < numTokens; i++) {
      let keyRec = SemanticTokenRecord.at(flatPtr, i);
      let k0 = keyRec.startByte;
      let k1 = keyRec.length;
      let k2 = keyRec.tokenType;
      let k3 = keyRec.modifiers;
      let j: i32 = (i as i32) - 1;
      while (j >= 0) {
        let prev = SemanticTokenRecord.at(flatPtr, j as u32);
        if (prev.startByte <= k0) break;
        SemanticTokenRecord.at(flatPtr, (j + 1) as u32).copyFrom(prev);
        j--;
      }
      let dst = SemanticTokenRecord.at(flatPtr, (j + 1) as u32);
      dst.startByte = k0;
      dst.length = k1;
      dst.tokenType = k2;
      dst.modifiers = k3;
    }
    return;
  }

  // Stable bottom-up merge sort preserving outer-node priority on equal startByte
  let byteCount: usize = (numTokens as usize) << 4;
  let tmpPtr = atomicChunkAlloc(byteCount as u32);
  if (tmpPtr == 0) return;

  let src: usize = flatPtr;
  let dst: usize = tmpPtr as usize;
  let width: u32 = 1;
  while (width < numTokens) {
    let i: u32 = 0;
    while (i < numTokens) {
      let left = i;
      let mid = i + width;
      if (mid > numTokens) mid = numTokens;
      let right = i + (width << 1);
      if (right > numTokens) right = numTokens;

      let l = left;
      let r = mid;
      let k = left;
      while (l < mid && r < right) {
        let recL = SemanticTokenRecord.at(src, l);
        let recR = SemanticTokenRecord.at(src, r);
        if (recL.startByte <= recR.startByte) {
          SemanticTokenRecord.at(dst, k++).copyFrom(recL);
          l++;
        } else {
          SemanticTokenRecord.at(dst, k++).copyFrom(recR);
          r++;
        }
      }
      while (l < mid) {
        SemanticTokenRecord.at(dst, k++).copyFrom(SemanticTokenRecord.at(src, l++));
      }
      while (r < right) {
        SemanticTokenRecord.at(dst, k++).copyFrom(SemanticTokenRecord.at(src, r++));
      }
      i += width << 1;
    }
    let swap: usize = src;
    src = dst;
    dst = swap;
    width <<= 1;
  }

  if (src != flatPtr) {
    memory.copy(flatPtr, src, byteCount);
  }
  atomicChunkFree(tmpPtr);
}


// ----------------------------------------------------------------------------
// Tier 4 Item 12: Semantic Tokens Delta Protocol
// ----------------------------------------------------------------------------

let t_prevSemanticTokens: ChunkedUint32Array = changetype<ChunkedUint32Array>(0);
let t_currentResultId: u32 = 0;

export function lsp_semanticTokens_delta(astRoot: u32, prevResultId: u32): u32 {
  ensureLspBuffers();

  if (prevResultId == 0 || prevResultId != t_currentResultId || changetype<usize>(t_prevSemanticTokens) == 0 || t_prevSemanticTokens.length == 0) {
    t_currentResultId++;
    let numTokens = lsp_semanticTokens_full(astRoot);
    if (changetype<usize>(t_prevSemanticTokens) == 0) {
      t_prevSemanticTokens = createChunkedUint32Array(1024);
    } else {
      t_prevSemanticTokens.clear();
    }
    let totalInts = numTokens * 4;
    let flatPtr = changetype<usize>(t_lspFlatBinaryBuffer);
    for (let i: u32 = 0; i < totalInts; i++) {
      t_prevSemanticTokens.push(load<u32>(flatPtr + (i << 2)));
    }
    return 0; // 0 edits signals client to request full
  }

  let currTokensCount = lsp_semanticTokens_full(astRoot);
  let currTotalInts = currTokensCount * 4;
  let prevTotalInts = t_prevSemanticTokens.length;
  let currFlatPtr = changetype<usize>(t_lspFlatBinaryBuffer);

  let prefixLen: u32 = 0;
  while (prefixLen < prevTotalInts && prefixLen < currTotalInts) {
    let pVal = t_prevSemanticTokens[prefixLen];
    let cVal = load<u32>(currFlatPtr + (prefixLen << 2));
    if (pVal != cVal) break;
    prefixLen++;
  }

  let suffixLen: u32 = 0;
  while (suffixLen < (prevTotalInts - prefixLen) && suffixLen < (currTotalInts - prefixLen)) {
    let pVal = t_prevSemanticTokens[prevTotalInts - 1 - suffixLen];
    let cVal = load<u32>(currFlatPtr + ((currTotalInts - 1 - suffixLen) << 2));
    if (pVal != cVal) break;
    suffixLen++;
  }

  t_lspBinaryBuffer.clear();
  let deleteCount = prevTotalInts - prefixLen - suffixLen;
  let insertCount = currTotalInts - prefixLen - suffixLen;

  if (deleteCount > 0 || insertCount > 0) {
    t_lspBinaryBuffer.push(prefixLen);
    t_lspBinaryBuffer.push(deleteCount);
    t_lspBinaryBuffer.push(insertCount);
    for (let i: u32 = 0; i < insertCount; i++) {
      t_lspBinaryBuffer.push(load<u32>(currFlatPtr + ((prefixLen + i) << 2)));
    }
  }

  t_prevSemanticTokens.clear();
  for (let i: u32 = 0; i < currTotalInts; i++) {
    t_prevSemanticTokens.push(load<u32>(currFlatPtr + (i << 2)));
  }
  t_currentResultId++;

  flushBinaryBuffer();
  return (deleteCount > 0 || insertCount > 0) ? 1 : 0;
}

export function lsp_getSemanticTokensResultId(): u32 {
  return t_currentResultId;
}

