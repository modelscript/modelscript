// SPDX-License-Identifier: AGPL-3.0-or-later

import { ChunkedUint32Array, createChunkedUint32Array } from "../core/array";
import {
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
  inputLength,
  MAX_SYMBOL_ID,
  peekChar,
  peekCharLen,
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

function emitSemanticTokensForNode(targetNode: u32, offset: u32, tokenTypeId: i32, bitmask: i32, inputLength: u32): void {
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
      emitSemanticTokensForNode(curr, start, tokenTypeId, bitmask, inputLength);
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
      emitSemanticTokensForNode(targetNode, offset, tokenTypeId, bitmask, inputLength);
      return;
    }
  }

  let cLen = getNodeByteLength(targetNode);
  if (cLen > 0) {
    if (offset > inputLength) return;
    if (cLen > inputLength || offset + cLen > inputLength || offset + cLen < offset) {
      cLen = inputLength - offset;
    }

    let segStart: u32 = offset;
    let segLen: u32 = 0;
    let i: u32 = 0;
    while (i < cLen) {
      let c = peekChar(offset + i);
      let chLen = peekCharLen(offset + i);
      if (chLen == 0) chLen = 1;
      if (c == 10 || c == 13) {
        if (segLen > 0) {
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
    if (segLen > 0) {
      t_lspBinaryBuffer.push(segStart);
      t_lspBinaryBuffer.push(segLen);
      t_lspBinaryBuffer.push(tokenTypeId);
      t_lspBinaryBuffer.push(bitmask);
    }
  }
}

/**
 * Extracts and serializes Semantic Tokens for syntax highlighting.
 * Operates purely on the unmanaged heap to format tokens strictly ordered by byte offset.
 * Uses static semantic maps (`type_semantics`) embedded by the code generator.
 * @returns The number of semantic token primitives inside `t_lspBinaryBuffer`.
 */
export function lsp_semanticTokens_full(astRoot: u32): u32 {
  ensureLspBuffers();

  if (astRoot == 0) {
    flushBinaryBuffer();
    return 0;
  }
  globalAstRoot = astRoot;

  let stackTop: u32 = 0;
  t_lspTraverseStack[stackTop] = astRoot;
  t_lspOffsetStack[stackTop] = getNodeLeadingPad(astRoot);
  stackTop++;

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
        let childIdx = load<i32>(type_semantic_data + ((semOffset + 1 + i * 3) << 2));
        let tokenTypeId = load<i32>(type_semantic_data + ((semOffset + 1 + i * 3 + 1) << 2));
        let bitmask = load<i32>(type_semantic_data + ((semOffset + 1 + i * 3 + 2) << 2));

        if (childIdx == -1) {
          emitSemanticTokensForNode(node, nodeStart, tokenTypeId, bitmask, inputLength);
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

        if (targetChild != 0) {
          emitSemanticTokensForNode(targetChild, childOffset, tokenTypeId, bitmask, inputLength);
        }
      }
    }

    let child = getNodeFirstChild(node);
    if (child != 0) {
      let childCount: u32 = 0;
      let countChild = child;
      while (countChild != 0) {
        childCount++;
        countChild = getNodeNextSibling(countChild);
      }

      ensureTraverseStack(stackTop + childCount);
      let currOffset = nodeStart;
      let errorFlagBit: u32 = (isErrorNode || inError) ? 0x80000000 : 0;
      let currChildIdx: i32 = 0;
      while (child != 0) {
        let padVal = getNodePadding(child);
        let childByteLen = getNodeByteLength(child);
        if (currChildIdx > 0) {
          currOffset += padVal;
        }
        let childStart = currOffset;
        let slot = stackTop + (childCount - 1 - currChildIdx);
        t_lspTraverseStack[slot] = child;
        t_lspOffsetStack[slot] = childStart | errorFlagBit;
        currOffset = childStart + childByteLen;
        currChildIdx++;
        child = getNodeNextSibling(child);
      }
      stackTop += childCount;
    }
  }

  lsp_clearVisited();
  flushBinaryBuffer();
  sortSemanticTokens(changetype<usize>(t_lspFlatBinaryBuffer), t_lspBinaryBuffer.length / 4);
  return t_lspBinaryBuffer.length / 4;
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

  @inline swapWith(other: SemanticTokenRecord): void {
    let t0 = this.startByte;
    let t1 = this.length;
    let t2 = this.tokenType;
    let t3 = this.modifiers;

    this.startByte = other.startByte;
    this.length = other.length;
    this.tokenType = other.tokenType;
    this.modifiers = other.modifiers;

    other.startByte = t0;
    other.length = t1;
    other.tokenType = t2;
    other.modifiers = t3;
  }
}

function sortSemanticTokens(flatPtr: usize, numTokens: u32): void {
  if (numTokens <= 1) return;

  let numI32 = numTokens as i32;
  // Build max heap
  for (let i: i32 = (numI32 >> 1) - 1; i >= 0; i--) {
    heapifySemanticTokens(flatPtr, numTokens, i as u32);
  }

  // Extract elements from heap one by one
  for (let i = numTokens - 1; i > 0; i--) {
    SemanticTokenRecord.at(flatPtr, 0).swapWith(SemanticTokenRecord.at(flatPtr, i));
    heapifySemanticTokens(flatPtr, i, 0);
  }
}

function heapifySemanticTokens(flatPtr: usize, n: u32, i: u32): void {
  let curr = i;
  while (true) {
    let largest = curr;
    let left = (curr << 1) + 1;
    let right = (curr << 1) + 2;

    if (left < n) {
      let recL = SemanticTokenRecord.at(flatPtr, left);
      let recLargest = SemanticTokenRecord.at(flatPtr, largest);
      if (recL.startByte > recLargest.startByte) largest = left;
    }

    if (right < n) {
      let recR = SemanticTokenRecord.at(flatPtr, right);
      let recLargest = SemanticTokenRecord.at(flatPtr, largest);
      if (recR.startByte > recLargest.startByte) largest = right;
    }

    if (largest != curr) {
      SemanticTokenRecord.at(flatPtr, curr).swapWith(SemanticTokenRecord.at(flatPtr, largest));
      curr = largest;
    } else {
      break;
    }
  }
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

