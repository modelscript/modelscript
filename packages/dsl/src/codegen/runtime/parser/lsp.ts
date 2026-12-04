// SPDX-License-Identifier: AGPL-3.0-or-later

import { UnmanagedUint32Array, ChunkedUint32Array, createChunkedUint32Array } from "../core/array";
import {
  atomicChunkAlloc,
  atomicChunkFree,
  FLAG_LSP_TRAVERSED,
  getNodeByteLength,
  getNodeFirstChild,
  getNodeFlags,
  getNodeNextSibling,
  getNodePadding,
  getNodeType,
  setNodeFlags,
  ast_getTextSpan,
  ast_hashSpan,
  cacheNodeStrings,
  ASTNode,
  FLAG_HAS_ERROR,
  FLAG_INVISIBLE,
  FLAG_IS_TAINED,
  FLAG_IS_INSERTED,
  FLAG_IS_LIST,
  FLAG_EXTRACTED,
  FLAG_IS_SHARED,
  getInputBuffer,
  debugLog,
  registerRoot,
  dropRoot,
  cloneNode,
  getNodeMerkleHash,
  getNodeMerkleHashAt,
  stringArenaPtr,
  stringArenaCapacity,
  S,
  evictDocumentArena,
  getDocumentChunkCount,
  setAllocDocument,
  getAllocDocument,
} from "../arena";
import { NODE_TYPE_ERROR, errorCount, t_errorStarts, t_errorEnds, t_errorArg0, t_errorArg1, t_errorArg2, t_errorArg3, getExpectedTokensPoolPtr, getExpectedTokensPoolLen, resetExpectedTokensPool, setAncestorCacheEnabled } from "./engine";
import { inputLength, inputEncoding, HAS_COMPILED_LINTS } from "../parser";
import { UnmanagedMap64To64, createMap64To64, UnmanagedMap64 } from "../core/hashmap";
import { stub_getDefinition, stub_getBinaryBuffer } from "../indexing/stub";

import {
  clearNodeOffsetCache,
  currentLintNode,
  ensureLspBuffers,
  ensureRefBuffers,
  ensureTraverseStack,
  flushBinaryBuffer,
  getEncodingStep,
  getHasErrorSiblingFromStack,
  getHasInsertedSiblingFromStack,
  getInErrorFromStack,
  getInTaintedFromStack,
  getNodeLeadingPad,
  getOffsetFromStack,
  globalAstRoot,
  globalEnclosingClassNode,
  globalEnclosingClassRoot,
  lastParsedAstRoot,
  lsp_clearVisited,
  lsp_getBinaryBuffer,
  lsp_getBinaryLength,
  lsp_invalidateCache,
  lspLastNodeOffset,
  packOffsetStack,
  pushVisitedNode,
  setLastParsedAstRoot,
  t_lspBinaryBuffer,
  t_lspFlatBinaryBufferPtr,
  t_lspOffsetStack,
  t_lspRefDocRoots,
  t_lspRefFileIds,
  t_lspTraverseStack,
} from "./lsp-buffers";
import {
  SemanticTokenRecord,
  lsp_getSemanticTokensResultId,
  lsp_semanticTokens_delta,
  lsp_semanticTokens_full,
  lsp_semanticTokens_range,
} from "./lsp-tokens";
import {
  lsp_applyDiagramEdits,
  lsp_findNodeOffset,
  lsp_formatDocument,
  lsp_getChangedRanges,
  lsp_getCompletionContext,
  lsp_getDiagramData,
  lsp_getDocumentSymbols,
  lsp_getFoldingRanges,
  lsp_getNodeAtByteOffset,
  lsp_getNodeLeadingPad,
  lsp_populateNodeOffsetMap,
} from "./lsp-features";
export {
  clearNodeOffsetCache,
  currentLintNode,
  lsp_setCurrentLintNode,
  getEncodingStep,
  globalAstRoot,
  globalEnclosingClassNode,
  globalEnclosingClassRoot,
  lastParsedAstRoot,
  lsp_getBinaryBuffer,
  lsp_getBinaryLength,
  lsp_invalidateCache,
  lspLastNodeOffset,
  setLastParsedAstRoot,
  t_lspFlatBinaryBufferPtr,
} from "./lsp-buffers";
export {
  SemanticTokenRecord,
  lsp_getSemanticTokensResultId,
  lsp_semanticTokens_delta,
  lsp_semanticTokens_full,
  lsp_semanticTokens_range,
} from "./lsp-tokens";
export {
  lsp_applyDiagramEdits,
  lsp_findNodeOffset,
  lsp_formatDocument,
  lsp_getChangedRanges,
  lsp_getCompletionContext,
  lsp_getDiagramData,
  lsp_getDocumentSymbols,
  lsp_getFoldingRanges,
  lsp_getNodeAtByteOffset,
  lsp_getNodeLeadingPad,
  lsp_populateNodeOffsetMap,
} from "./lsp-features";

// --- Multi-File Document Registry ---
let t_documentRoots: UnmanagedMap64To64 = changetype<UnmanagedMap64To64>(0);

function removeRefIndexForFile(fileId: u32): void {
  if (fileId == 0 || t_refIndexTotalTokens == 0 || changetype<usize>(t_refIndexNodes) == 0) return;
  let writeIdx: u32 = 0;
  let readIdx: u32 = 0;
  while (readIdx + 5 <= t_refIndexTotalTokens) {
    if (t_refIndexNodes[readIdx] != fileId) {
      if (writeIdx != readIdx) {
        t_refIndexNodes[writeIdx] = t_refIndexNodes[readIdx];
        t_refIndexNodes[writeIdx + 1] = t_refIndexNodes[readIdx + 1];
        t_refIndexNodes[writeIdx + 2] = t_refIndexNodes[readIdx + 2];
        t_refIndexNodes[writeIdx + 3] = t_refIndexNodes[readIdx + 3];
        t_refIndexNodes[writeIdx + 4] = t_refIndexNodes[readIdx + 4];
      }
      writeIdx += 5;
    }
    readIdx += 5;
  }
  t_refIndexTotalTokens = writeIdx;
}

export function lsp_registerDocument(fileId: u32, astRoot: u32): void {
  if (changetype<usize>(t_documentRoots) == 0) {
    t_documentRoots = changetype<UnmanagedMap64To64>(createMap64To64());
  }
  let oldRoot = t_documentRoots.get(fileId as u64) as u32;
  if (oldRoot != 0 && oldRoot != astRoot) {
    dropRoot(oldRoot);
  }
  t_documentRoots.set(fileId as u64, astRoot as u64);
  globalAstRoot = astRoot;

  // Cache all leaf node strings into the stringArena for lexical multi-file fallback
  cacheNodeStrings(astRoot, 0);
  registerRoot(astRoot);
  removeRefIndexForFile(fileId);
  indexDocumentSymbolsForReferences(fileId, astRoot);
  lsp_invalidateCache();
}

export function lsp_unregisterDocument(fileId: u32): void {
  if (changetype<usize>(t_documentRoots) != 0) {
    let oldRoot = t_documentRoots.get(fileId as u64) as u32;
    if (oldRoot != 0) {
      dropRoot(oldRoot);
      if (globalAstRoot == oldRoot) globalAstRoot = 0;
    }
    t_documentRoots.delete(fileId as u64);
  }
  removeRefIndexForFile(fileId);
  lsp_invalidateCache();
}

/**
 * Evicts a document's full AST from the Tier 2 arena while preserving Tier 1 stubs.
 */
export function lsp_evictDocumentAst(fileId: u32): void {
  // Clear visited flags while node pointers are still valid so future lsp_clearVisited()
  // never mutates freed/recycled chunks.
  lsp_clearVisited();
  if (changetype<usize>(t_documentRoots) != 0 && fileId != 0) {
    let oldRoot = t_documentRoots.get(fileId as u64) as u32;
    if (oldRoot != 0) {
      dropRoot(oldRoot);
      if (globalAstRoot == oldRoot) globalAstRoot = 0;
      t_documentRoots.delete(fileId as u64);
    }
  }
  removeRefIndexForFile(fileId);
  evictDocumentArena(fileId);
  clearNodeOffsetCache();
  lsp_invalidateCache();
}

export function lsp_getDocumentChunkCount(fileId: u32): u32 {
  return getDocumentChunkCount(fileId);
}

export function lsp_clearDocuments(): void {
  lsp_clearVisited();
  if (changetype<usize>(t_documentRoots) != 0) {
    t_documentRoots.clear();
  }
  globalAstRoot = 0;
  clearNodeOffsetCache();
  t_refIndexTotalTokens = 0;
  lsp_invalidateCache();
}

export function lsp_getDocumentRoot(fileId: u32): u32 {
  if (changetype<usize>(t_documentRoots) == 0) return globalAstRoot;
  let root = t_documentRoots.get(fileId as u64) as u32;
  return root != 0 ? root : globalAstRoot;
}


// --- L5 Inverted Symbol Index for References ---
let t_refIndexNodes: UnmanagedUint32Array = changetype<UnmanagedUint32Array>(0);
let t_refIndexTotalTokens: u32 = 0;
let t_refIndexCapacity: u32 = 0;

function ensureRefIndexBuffer(requiredCapacity: u32): void {
  if (requiredCapacity > t_refIndexCapacity) {
    let oldPtr = changetype<usize>(t_refIndexNodes);
    let newCap: u32 = t_refIndexCapacity == 0 ? 4096 : (t_refIndexCapacity * 2);
    while (newCap < requiredCapacity) newCap *= 2;
    let newPtr = atomicChunkAlloc(newCap * 4);
    if (t_refIndexTotalTokens > 0 && oldPtr != 0) {
      memory.copy(newPtr, oldPtr, t_refIndexTotalTokens * 4);
    }
    if (oldPtr != 0) atomicChunkFree(oldPtr);
    t_refIndexNodes = changetype<UnmanagedUint32Array>(newPtr);
    t_refIndexCapacity = newCap;
  }
}

export function indexDocumentSymbolsForReferences(fileId: u32, rootNode: u32): void {
  if (rootNode == 0) return;

  ensureLspBuffers();
  let stackTop: u32 = 0;
  ensureTraverseStack(1);
  t_lspTraverseStack.set(0, rootNode);
  t_lspOffsetStack.set(0, getNodeLeadingPad(rootNode));
  stackTop++;

  while (stackTop > 0) {
    stackTop--;
    let current = t_lspTraverseStack.get(stackTop);
    let offset = t_lspOffsetStack.get(stackTop);

    let child = getNodeFirstChild(current);
    if (child == 0) {
      let len = getNodeByteLength(current);
      if (len > 0) {
        let span = ast_getTextSpan(current, offset);
        let hash = ast_hashSpan(span);
        ensureRefIndexBuffer(t_refIndexTotalTokens + 5);
        let idx = t_refIndexTotalTokens;
        t_refIndexNodes[idx] = fileId;
        t_refIndexNodes[idx + 1] = hash;
        t_refIndexNodes[idx + 2] = offset;
        t_refIndexNodes[idx + 3] = len;
        t_refIndexNodes[idx + 4] = current;
        t_refIndexTotalTokens += 5;
      }
    } else {
      let childCount: u32 = 0;
      let countChild = child;
      while (countChild != 0) {
        childCount++;
        countChild = getNodeNextSibling(countChild);
      }
      ensureTraverseStack(stackTop + childCount);
      let currOffset = offset;
      let currChildIdx: i32 = 0;
      while (child != 0) {
        let padVal = getNodePadding(child);
        let lenVal = getNodeByteLength(child);
        if (currChildIdx > 0) {
          currOffset += padVal;
        }
        let childStart = currOffset;
        let slot = stackTop + (childCount - 1 - currChildIdx);
        t_lspTraverseStack[slot] = child;
        t_lspOffsetStack[slot] = childStart;
        currOffset = childStart + lenVal;
        currChildIdx++;
        child = getNodeNextSibling(child);
      }
      stackTop += childCount;
    }
  }
}


function lsp_pushDiagnosticRecord(
  start: u32,
  end: u32,
  lintId: u32,
  arg0: u32 = 0,
  arg1: u32 = 0,
  arg2: u32 = 0,
  arg3: u32 = 0,
): void {
  let bufLen = t_lspBinaryBuffer.length;
  if (bufLen >= 10000 * 7) {
    // LSP2 fix: emit a meta-diagnostic once when limit is reached
    if (bufLen == 10000 * 7) {
      t_lspBinaryBuffer.push(0);
      t_lspBinaryBuffer.push(0);
      t_lspBinaryBuffer.push(0x7ffe); // Meta lint ID: diagnostics truncated
      t_lspBinaryBuffer.push(0);
      t_lspBinaryBuffer.push(0);
      t_lspBinaryBuffer.push(0);
      t_lspBinaryBuffer.push(0);
    }
    return;
  }

  // LSP1 fix: check last 4 entries for deduplication
  let entriesToCheck: u32 = (bufLen / 7) > 4 ? 4 : (bufLen / 7);
  for (let i: u32 = 1; i <= entriesToCheck; i++) {
    let offset = bufLen - i * 7;
    let prevStart = t_lspBinaryBuffer[offset];
    let prevEnd = t_lspBinaryBuffer[offset + 1];
    let prevLintId = t_lspBinaryBuffer[offset + 2];
    let prevArg0 = t_lspBinaryBuffer[offset + 3];
    let prevArg1 = t_lspBinaryBuffer[offset + 4];
    if (prevStart == start && prevEnd == end && prevLintId == lintId && prevArg0 == arg0 && prevArg1 == arg1) return;
  }

  t_lspBinaryBuffer.push(start);
  t_lspBinaryBuffer.push(end);
  t_lspBinaryBuffer.push(lintId);
  t_lspBinaryBuffer.push(arg0);
  t_lspBinaryBuffer.push(arg1);
  t_lspBinaryBuffer.push(arg2);
  t_lspBinaryBuffer.push(arg3);
}

/**
 * Allocates an unmanaged diagnostic token into the binary buffer for LSP transfer.
 * Includes logic to merge adjacent or overlapping diagnostics with the same `lintId`.
 * If the buffer capacity is exceeded, it dynamically chunks a larger `t_lspBinaryBuffer`.
 */
export function lsp_allocDiagnostic(start: u32, end: u32, lintId: u32, arg0: u32 = 0, arg1: u32 = 0, arg2: u32 = 0, arg3: u32 = 0): void {
  if (lintId > 0 && lintId < 0x7ffe && arg0 != 0 && arg0 != currentLintNode) {
    let off = lsp_findNodeOffset(globalAstRoot, arg0, 0);
    if (off >= 0) {
      start = off as u32;
      end = start + getNodeByteLength(arg0);
    }
  }
  lsp_pushDiagnosticRecord(start, end, lintId, arg0, arg1, arg2, arg3);
}

/**
 * Allocates a diagnostic highlighting `spanNode` while keeping `arg0` as the message target node.
 */
export function lsp_allocDiagnosticAt(
  spanNode: u32,
  fallbackStart: u32,
  fallbackEnd: u32,
  lintId: u32,
  arg0: u32 = 0,
  arg1: u32 = 0,
  arg2: u32 = 0,
  arg3: u32 = 0,
): void {
  let start: u32 = fallbackStart;
  let end: u32 = fallbackEnd;
  if (spanNode != 0) {
    if (spanNode == currentLintNode) {
      start = fallbackStart;
      end = fallbackEnd;
    } else {
      let off = lsp_findNodeOffset(globalAstRoot, spanNode, 0);
      if (off >= 0) {
        start = off as u32;
        end = start + getNodeByteLength(spanNode);
      }
    }
  }
  lsp_pushDiagnosticRecord(start, end, lintId, arg0, arg1, arg2, arg3);
}

/**
 * Allocates a diagnostic highlighting the first `charLen` characters of the current node
 * while keeping `arg0` as the message target node.
 */
export function lsp_allocDiagnosticPrefix(
  charLen: u32,
  fallbackStart: u32,
  fallbackEnd: u32,
  lintId: u32,
  arg0: u32 = 0,
  arg1: u32 = 0,
  arg2: u32 = 0,
  arg3: u32 = 0,
): void {
  let start: u32 = fallbackStart;
  let end: u32 = start + charLen * getEncodingStep();
  if (fallbackEnd > start && end > fallbackEnd) {
    end = fallbackEnd;
  }
  lsp_pushDiagnosticRecord(start, end, lintId, arg0, arg1, arg2, arg3);
}


/**
 * Extracts and serializes all syntax and grammar diagnostics into a flat `u32` buffer.
 * Traverses the AST looking for injected error nodes and missing ghost nodes.
 * @param astRoot The root node pointer of the parsed tree.
 * @returns The number of `u32` records inside `t_lspBinaryBuffer` (4 u32s per diagnostic).
 */
function lsp_extractDiagnosticsForRoot(astRoot: u32, fileId: u32 = 0, rangeStart: u32 = 0, rangeEnd: u32 = 0): void {
  // The tree is immutable during a lint run; let getAncestors() use a parent table.
  setAncestorCacheEnabled(true);
  lsp_extractDiagnosticsForRootImpl(astRoot, fileId, rangeStart, rangeEnd);
  setAncestorCacheEnabled(false);
}

function lsp_extractDiagnosticsForRootImpl(astRoot: u32, fileId: u32 = 0, rangeStart: u32 = 0, rangeEnd: u32 = 0): void {
  if (astRoot == 0) return;
  globalAstRoot = astRoot;
  clearNodeOffsetCache();


  let prevLen = t_lspBinaryBuffer.length;

  ensureTraverseStack(1);

  let stackTop: u32 = 0;
  lsp_clearVisited();
  t_lspTraverseStack[stackTop] = astRoot;
  t_lspOffsetStack[stackTop] = packOffsetStack(getNodeLeadingPad(astRoot), false, false, false, false);
  stackTop++;

  let lastValidNode: u32 = 0;
  let lastValidNodeStart: u32 = 0;

  while (stackTop > 0) {
    if (t_lspBinaryBuffer.length >= 50000 * 7) {
      break;
    }
    stackTop--;
    let node = load<u32>(changetype<usize>(t_lspTraverseStack) + stackTop * 4);
    let offsetStackVal = load<u32>(changetype<usize>(t_lspOffsetStack) + stackTop * 4);
    let start = getOffsetFromStack(offsetStackVal);
    let inError = getInErrorFromStack(offsetStackVal);
    let hasErrorSibling = getHasErrorSiblingFromStack(offsetStackVal);
    let inTainted = getInTaintedFromStack(offsetStackVal);


    if (stackTop > 500000) { break; }

    let step: u32 = getEncodingStep();
    let flags = getNodeFlags(node);
    let pad = getNodeLeadingPad(node);
    let len = getNodeByteLength(node);
    let nodeStart = start;
    let nodeEnd = nodeStart + len;
    let type = getNodeType(node);

    // Range bounding pruning: if outside range and has no error flags, skip subtree
    if (rangeEnd > rangeStart && (nodeEnd < rangeStart || nodeStart > rangeEnd)) {
      if ((flags & (FLAG_HAS_ERROR | FLAG_IS_TAINED | FLAG_IS_INSERTED)) == 0) {
        if (len > 0 && type != 0) {
          lastValidNode = node;
          lastValidNodeStart = nodeStart;
        }
        continue;
      }
    }

    // Diagnostics fast path: if grammar has no compiled lints, subtrees without error flags can be skipped
    if (!HAS_COMPILED_LINTS && (flags & (FLAG_HAS_ERROR | FLAG_IS_TAINED | FLAG_IS_INSERTED)) == 0 && !inError && !inTainted) {
      if (len > 0 && type != 0) {
        lastValidNode = node;
        lastValidNodeStart = nodeStart;
      }
      continue;
    }

    let firstChild = getNodeFirstChild(node);
    let isLeaf = firstChild == 0;
    let isErrorNode = type == 0 || inError || (isLeaf && ((flags & FLAG_HAS_ERROR) != 0));

    let hasInsertedSibling = getHasInsertedSiblingFromStack(offsetStackVal);

    let isTainted = (flags & FLAG_IS_TAINED) != 0;
    let hasChildError = false;
    if (!isLeaf) {
      let chk = firstChild;
      while (chk != 0) {
        let chkFlags = getNodeFlags(chk);
        let chkType = getNodeType(chk);
        if (chkType == 0 || ((chkFlags & (FLAG_HAS_ERROR | FLAG_IS_INSERTED)) != 0)) {
          hasChildError = true;
          break;
        }
        chk = getNodeNextSibling(chk);
      }
    }
    let isActualError = (type == 0 && !inError) || ((flags & FLAG_IS_INSERTED) != 0) || (isLeaf && (type == 0 || ((flags & FLAG_HAS_ERROR) != 0)) && !inError);
    let allocatedDiag = false;

    if (isActualError) {
      let totalInputBytes: u32 = inputLength;
      let dStart = nodeStart;
      let dEnd = nodeEnd > nodeStart ? nodeEnd : dStart + step;

      if ((flags & FLAG_IS_INSERTED) != 0) {
        let lastLeafStart: u32 = 0;
        let lastLeafEnd: u32 = 0;
        if (lastValidNode != 0) {
          let c = lastValidNode;
          let cStart = lastValidNodeStart;
          let guard = 0;
          while (getNodeFirstChild(c) != 0 && guard++ < 64) {
            let ch = getNodeFirstChild(c);
            let off = cStart;
            let lastCh: u32 = 0;
            let lastChStart: u32 = off;
            let idx = 0;
            while (ch != 0) {
              if (idx > 0) off += getNodeLeadingPad(ch);
              let chLen = getNodeByteLength(ch);
              if (chLen > 0 && (getNodeFlags(ch) & FLAG_IS_INSERTED) == 0) {
                lastCh = ch;
                lastChStart = off;
              }
              off += chLen;
              idx++;
              ch = getNodeNextSibling(ch);
            }
            if (lastCh == 0) break;
            c = lastCh;
            cStart = lastChStart;
          }
          let cLen = getNodeByteLength(c);
          if (cLen > 0) {
            lastLeafStart = cStart;
            lastLeafEnd = cStart + cLen;
          }
        }

        if (lastLeafEnd > lastLeafStart && nodeStart == lastLeafEnd) {
          dStart = lastLeafStart;
          dEnd = lastLeafEnd;
        } else {
          let foundNextLeaf = false;
          let sib = getNodeNextSibling(node);
          let sibOff = nodeStart;
          while (sib != 0 && getNodeByteLength(sib) == 0 && (getNodeFlags(sib) & FLAG_IS_INSERTED) != 0) {
            sibOff += getNodeLeadingPad(sib);
            sib = getNodeNextSibling(sib);
          }
          if (sib != 0 && getNodeByteLength(sib) > 0) {
            sibOff += getNodeLeadingPad(sib);
            let c = sib;
            let guard = 0;
            while (getNodeFirstChild(c) != 0 && guard++ < 64) {
              let ch = getNodeFirstChild(c);
              let idx = 0;
              while (ch != 0 && getNodeByteLength(ch) == 0 && (getNodeFlags(ch) & FLAG_IS_INSERTED) != 0) {
                if (idx > 0) sibOff += getNodeLeadingPad(ch);
                idx++;
                ch = getNodeNextSibling(ch);
              }
              if (ch == 0) break;
              if (idx > 0) sibOff += getNodeLeadingPad(ch);
              c = ch;
            }
            let cLen = getNodeByteLength(c);
            if (cLen > 0) {
              dStart = sibOff;
              dEnd = sibOff + cLen;
              foundNextLeaf = true;
            }
          }
          if (!foundNextLeaf) {
            if (lastLeafEnd > lastLeafStart) {
              dStart = lastLeafStart;
              dEnd = lastLeafEnd;
            } else {
              dStart = nodeStart < totalInputBytes ? nodeStart : (totalInputBytes >= step ? totalInputBytes - step : 0);
              dEnd = dStart + step <= totalInputBytes ? dStart + step : totalInputBytes;
            }
          }
        }
      } else {
        // For ERROR nodes whose leading children are valid (non-error) nodes,
        // narrow dStart past them (including the next child's leading padding).
        if (type == 0 && firstChild != 0) {
          let child = firstChild;
          let childOff: u32 = nodeStart;
          let idx = 0;
          while (child != 0) {
            if (idx > 0) childOff += getNodeLeadingPad(child);
            let cFlags = getNodeFlags(child);
            let cType = getNodeType(child);
            if (cType != 0 && (cFlags & (FLAG_HAS_ERROR | FLAG_IS_INSERTED)) == 0) {
              childOff += getNodeByteLength(child);
            } else {
              break;
            }
            idx++;
            child = getNodeNextSibling(child);
          }
          if (child != 0) {
            if (childOff > dStart && childOff < dEnd) {
              dStart = childOff;
            }
            let cLen = getNodeByteLength(child);
            if (cLen > 0 && childOff + cLen <= dEnd) {
              dEnd = childOff + cLen;
            }
          } else {
            let secondChild = getNodeNextSibling(firstChild);
            if (secondChild != 0) {
              let nextStart = nodeStart + getNodePadding(firstChild) + getNodeByteLength(firstChild) + getNodeLeadingPad(secondChild);
              if (nextStart > dStart && nextStart < dEnd) {
                dStart = nextStart;
              }
            }
          }
        }

        if (dEnd > dStart) {
          while (dStart < dEnd) {
            let ch = peekChar(dStart);
            if (ch == 10 || ch == 13 || ch == 32 || ch == 9 || ch == 0) {
              dStart += step;
            } else {
              break;
            }
          }
          while (dEnd > dStart && dEnd >= step && dEnd - step >= dStart) {
            let ch = peekChar(dEnd - step);
            if (ch == 10 || ch == 13 || ch == 32 || ch == 9 || ch == 0) {
              dEnd -= step;
            } else {
              break;
            }
          }
        }
      }

      if (totalInputBytes > 0 && dEnd > totalInputBytes) {
        dEnd = totalInputBytes;
        if (dEnd > step && dStart >= dEnd) dStart = dEnd - step;
        else if (dStart >= dEnd) dStart = 0;
      }
      let tokType = (type != 0 && type <= (MAX_TERMINAL_ID as u16) ? type : 0);
      let firstTokLen: u32 = (firstChild == 0 && dEnd > dStart) ? (dEnd - dStart) : 0;
      if (firstChild != 0) {
        let chk = firstChild;
        let chkOff: u32 = nodeStart;
        let chkIdx = 0;
        while (chk != 0) {
          if (chkIdx > 0) chkOff += getNodeLeadingPad(chk);
          let chkLen = getNodeByteLength(chk);
          let chkFlags = getNodeFlags(chk);
          if (chkOff + chkLen > dStart && chkLen > 0 && (chkFlags & (FLAG_INVISIBLE | FLAG_IS_INSERTED)) == 0) {
            let leaf = chk;
            let guard = 0;
            while (getNodeFirstChild(leaf) != 0 && guard++ < 64) {
              let lc = getNodeFirstChild(leaf);
              while (lc != 0 && (getNodeByteLength(lc) == 0 || (getNodeFlags(lc) & (FLAG_INVISIBLE | FLAG_IS_INSERTED)) != 0)) {
                lc = getNodeNextSibling(lc);
              }
              if (lc == 0) break;
              leaf = lc;
            }
            let leafType = getNodeType(leaf) & 0x7fff;
            let leafLen = getNodeByteLength(leaf);
            if (leafLen > 0) {
              firstTokLen = leafLen;
              if (leafType <= (MAX_TERMINAL_ID as u16)) {
                tokType = leafType;
              }
            }
            break;
          }
          chkOff += chkLen;
          chkIdx++;
          chk = getNodeNextSibling(chk);
        }
      }
      if ((tokType == 0 || tokType > (MAX_TERMINAL_ID as u16)) && dStart < totalInputBytes) {
        tokType = 0;
      }
      let packedTokInfo: u32 = (tokType as u32) | ((firstTokLen & 0xffff) << 16);

      if (dEnd > dStart) {
        if ((flags & FLAG_IS_INSERTED) != 0) {
          lsp_allocDiagnostic(dStart, dEnd, 0, 1, (type & 0x7fff) as u32);
          allocatedDiag = true;
        } else {
          let diagKind: u32 = 2;
          let exp1: u32 = 0;
          let exp2: u32 = 0;
          if (astRoot == lastParsedAstRoot) {
            for (let ei = 0; ei < errorCount; ei++) {
              if (t_errorStarts[ei] <= dEnd && t_errorEnds[ei] >= dStart) {
                let a0 = changetype<u32>(t_errorArg0) != 0 ? t_errorArg0[ei] : 0;
                if (a0 >= 3 && a0 <= 6) {
                  diagKind = a0;
                  let a1Sym = changetype<u32>(t_errorArg1) != 0 ? t_errorArg1[ei] : 0;
                  if (a1Sym > 0) {
                    packedTokInfo = (a1Sym & 0x7fff) | ((firstTokLen & 0xffff) << 16);
                  }
                  if (changetype<u32>(t_errorArg2) != 0) exp1 = t_errorArg2[ei];
                  if (changetype<u32>(t_errorArg3) != 0) exp2 = t_errorArg3[ei];
                  break;
                }
                if ((changetype<u32>(t_errorArg2) != 0 && t_errorArg2[ei] > 0) || (changetype<u32>(t_errorArg3) != 0 && t_errorArg3[ei] > 0)) {
                  exp1 = t_errorArg2[ei];
                  exp2 = t_errorArg3[ei];
                  break;
                }
              }
            }
          }
          lsp_allocDiagnostic(dStart, dEnd, 0, diagKind, packedTokInfo, exp1, exp2);
          allocatedDiag = true;
        }
      } else if (isLeaf && (type == 0 || ((flags & FLAG_HAS_ERROR) != 0))) {
        let fallbackStart = nodeStart < totalInputBytes ? nodeStart : (totalInputBytes >= step ? totalInputBytes - step : 0);
        let fallbackEnd = fallbackStart + step <= totalInputBytes ? fallbackStart + step : totalInputBytes;
        if (fallbackEnd > fallbackStart) {
          let exp1: u32 = 0;
          let exp2: u32 = 0;
          if (astRoot == lastParsedAstRoot) {
            for (let ei = 0; ei < errorCount; ei++) {
              if (t_errorStarts[ei] <= fallbackEnd && t_errorEnds[ei] >= fallbackStart) {
                if ((changetype<u32>(t_errorArg2) != 0 && t_errorArg2[ei] > 0) || (changetype<u32>(t_errorArg3) != 0 && t_errorArg3[ei] > 0)) {
                  exp1 = t_errorArg2[ei];
                  exp2 = t_errorArg3[ei];
                  break;
                }
              }
            }
          }
          lsp_allocDiagnostic(fallbackStart, fallbackEnd, 0, 2, packedTokInfo, exp1, exp2);
          allocatedDiag = true;
        }
      }

    }

    if (isLeaf && len > 0 && (flags & FLAG_IS_INSERTED) == 0 && type != 0) {
      lastValidNode = node;
      lastValidNodeStart = nodeStart;
    }

    let shouldLint = rangeEnd == 0 || (nodeStart <= rangeEnd && nodeEnd >= rangeStart && (nodeEnd - nodeStart <= (rangeEnd - rangeStart) * 8 + 512));
    if (shouldLint && !isErrorNode && !hasChildError && (flags & FLAG_IS_INSERTED) == 0) {
      currentLintNode = node;
      executeLints(type, node, nodeStart, nodeEnd);
      currentLintNode = 0;
    }

    // Recurse into children (for both error and non-error nodes)
    let child = getNodeFirstChild(node);
    if (child != 0) {
      let childCount: u32 = 0;
      let countChild = child;
      let failsafe1 = 0;
      while (countChild != 0) {
        if (failsafe1++ > 200000) { break; }
        childCount++;
        countChild = getNodeNextSibling(countChild);
      }

      if (childCount > 0) {
        ensureTraverseStack(stackTop + childCount);
        let currOffset = nodeStart;
        let consumedInParent: u32 = 0;
        let currChildIdx = 0;

        let hasAnyInserted = false;
        let hasAnyError = false;
        let chk = child;
        while (chk != 0) {
          let chkFlags = getNodeFlags(chk);
          let chkType = getNodeType(chk);
          if ((chkFlags & FLAG_IS_INSERTED) != 0) hasAnyInserted = true;
          if (chkType == 0 || ((chkFlags & FLAG_HAS_ERROR) != 0)) hasAnyError = true;
          chk = getNodeNextSibling(chk);
        }

        let hasNl = false;
        let scanP = nodeStart;
        while (scanP < nodeEnd && scanP < inputLength) {
          let ch = peekChar(scanP);
          if (ch == 10 || ch == 13) {
            hasNl = true;
            break;
          }
          let cl = peekCharLen(scanP);
          scanP += cl > 0 ? cl : 1;
        }
        let isPureErrorGroup = (type == 0) && allocatedDiag && !hasNl;
        let childInError = inError || isPureErrorGroup;
        let childInTainted = inTainted || isTainted || hasChildError;

        while (child != 0) {
          let padVal = getNodeLeadingPad(child);
          let lenVal = getNodeByteLength(child);
          if (currChildIdx > 0) {
            currOffset += padVal;
          }
          let childStart = currOffset;

          let slot = stackTop + (childCount - 1 - currChildIdx);
          t_lspTraverseStack[slot] = child;
          t_lspOffsetStack[slot] = packOffsetStack(childStart, childInError, hasAnyError, hasAnyInserted, childInTainted);

          currOffset = childStart + lenVal;
          consumedInParent += lenVal;
          currChildIdx++;
          child = getNodeNextSibling(child);
        }
        stackTop += childCount;
      }
    }
  }

  lsp_clearVisited();
  if (fileId != 0) {
     let currentLen = t_lspBinaryBuffer.length;
     let count = (currentLen - prevLen) / 7;
     for (let c: u32 = 0; c < count; c++) {
        let baseIdx = prevLen + c * 7;
        t_lspBinaryBuffer.set(baseIdx + 3, fileId);
     }
  }
}

/**
 * Traverses the AST to extract diagnostic error locations restricted to a byte range.
 * @param astRoot The root AST node pointer.
 * @param rangeStart The start byte offset of the range.
 * @param rangeEnd The end byte offset of the range.
 * @returns The number of `u32` records inside `t_lspBinaryBuffer` (7 u32s per diagnostic).
 */
export function lsp_getDiagnosticsRange(astRoot: u32, rangeStart: u32, rangeEnd: u32): u32 {
  ensureLspBuffers();
  let extractedSyntaxCount: u32 = 0;
  if (astRoot != 0) {
    globalAstRoot = astRoot;
    lsp_extractDiagnosticsForRoot(astRoot, 0, rangeStart, rangeEnd);
    let totalCount: u32 = t_lspBinaryBuffer.length / 7;
    for (let d: u32 = 0; d < totalCount; d++) {
      if (t_lspBinaryBuffer[d * 7 + 2] == 0) {
        extractedSyntaxCount++;
      }
    }
  }
  if (extractedSyntaxCount == 0 && astRoot != 0 && astRoot == lastParsedAstRoot) {
    for (let i = 0; i < errorCount; i++) {
      let s = t_errorStarts[i];
      let e = t_errorEnds[i];
      if (e > s && (s <= rangeEnd && e >= rangeStart)) {
        let a0 = changetype<u32>(t_errorArg0) != 0 ? t_errorArg0[i] : 0;
        let a1 = changetype<u32>(t_errorArg1) != 0 ? t_errorArg1[i] : 0;
        let a2 = changetype<u32>(t_errorArg2) != 0 ? t_errorArg2[i] : 0;
        let a3 = changetype<u32>(t_errorArg3) != 0 ? t_errorArg3[i] : 0;
        lsp_allocDiagnostic(s, e, 0, a0, a1, a2, a3);
      }
    }
  }
  lsp_clearVisited();
  flushBinaryBuffer();
  return t_lspBinaryBuffer.length / 7;
}

/**
 * Traverses the AST root to extract and serialize diagnostic error locations.
 * Merges adjacent error nodes and writes 7-u32 tuple records into `t_lspBinaryBuffer`.
 * @param astRoot The root AST node pointer.
 * @returns The number of `u32` records inside `t_lspBinaryBuffer` (7 u32s per diagnostic).
 */
export function lsp_getDiagnostics(astRoot: u32): u32 {
  ensureLspBuffers();
  let extractedSyntaxCount: u32 = 0;
  if (astRoot != 0) {
    globalAstRoot = astRoot;
    lsp_extractDiagnosticsForRoot(astRoot, 0, 0, 0);
    let totalCount: u32 = t_lspBinaryBuffer.length / 7;
    for (let d: u32 = 0; d < totalCount; d++) {
      if (t_lspBinaryBuffer[d * 7 + 2] == 0) {
        extractedSyntaxCount++;
      }
    }
  }
  if (extractedSyntaxCount == 0 && astRoot != 0 && astRoot == lastParsedAstRoot) {
    for (let i = 0; i < errorCount; i++) {
      let s = t_errorStarts[i];
      let e = t_errorEnds[i];
      if (e > s) {
        let a0 = changetype<u32>(t_errorArg0) != 0 ? t_errorArg0[i] : 0;
        let a1 = changetype<u32>(t_errorArg1) != 0 ? t_errorArg1[i] : 0;
        let a2 = changetype<u32>(t_errorArg2) != 0 ? t_errorArg2[i] : 0;
        let a3 = changetype<u32>(t_errorArg3) != 0 ? t_errorArg3[i] : 0;
        lsp_allocDiagnostic(s, e, 0, a0, a1, a2, a3);
      }
    }
  }
  lsp_clearVisited();
  flushBinaryBuffer();
  return t_lspBinaryBuffer.length / 7;
}


/**
 * Triggers a `Go to Definition` LSP request.
 * Locates the node under the cursor, queries the graph for its definition across all registered document roots,
 * and serializes [fileId, startByte, endByte] (3-tuple).
 */
export function lsp_getDefinition(rootNode: u32, targetOffset: u32): u32 {
   let node = lsp_getNodeAtByteOffset(rootNode, targetOffset);
   if (node == 0) return 0;
   globalAstRoot = rootNode;

   let targetOffsetStart = lspLastNodeOffset;
   let targetSpan = ast_getTextSpan(node, targetOffsetStart);
   let targetHash = ast_hashSpan(targetSpan);

   // Fast Tier 1 Stub Resolution
    let stubCount = stub_getDefinition(targetHash, 0);
    if (stubCount >= 3) {
       let stubPtr = stub_getBinaryBuffer();
       let targetFileId = load<u32>(stubPtr + 0);
       let startByte = load<u32>(stubPtr + 4);
       let endByte = load<u32>(stubPtr + 8);
       ensureLspBuffers();
       t_lspBinaryBuffer.push(targetFileId);
       t_lspBinaryBuffer.push(startByte);
       t_lspBinaryBuffer.push(endByte);
       flushBinaryBuffer();
       return 3;
    }

   let defNode = lsp_invokeDefinition(node);
   if (defNode == 0) defNode = node;

   let targetFileId: u32 = 0;
   let startOffset: i32 = -1;

   if (changetype<usize>(t_documentRoots) != 0 && t_documentRoots.size > 0) {
      let cap = t_documentRoots.capacity;
      let keysPtr = t_documentRoots.keys;
      let valsPtr = t_documentRoots.values;
      for (let i: u32 = 0; i < cap; i++) {
         let key = load<u64>(keysPtr + (i * 8));
         if (key != 0) {
            let root = load<u64>(valsPtr + (i * 8)) as u32;
             if (root != 0) {
                globalAstRoot = root;
                let offset = lsp_findNodeOffset(root, defNode, 0);
                if (offset >= 0) {
                   targetFileId = key as u32;
                   startOffset = offset;
                   break;
                }
             }
         }
      }
   }

   if (startOffset < 0) {
      startOffset = lsp_findNodeOffset(rootNode, defNode, 0);
      targetFileId = 0;
   }

   if (startOffset < 0) return 0;

   let start = startOffset as u32;
   let end = start + getNodeByteLength(defNode);

   ensureLspBuffers();

   t_lspBinaryBuffer.push(targetFileId);
   t_lspBinaryBuffer.push(start);
   t_lspBinaryBuffer.push(end);
   flushBinaryBuffer();
   return 3;
}

/**
 * Triggers a `Find All References` LSP request.
 * Resolves the definition for the node under the cursor, then scans all registered document roots
 * to find all identifiers with identical text spans that point back to the exact same definition node.
 * Serializes [fileId, startByte, endByte] (3-tuple) per reference.
 */
export function lsp_getReferences(rootNode: u32, targetOffset: u32): u32 {
   let node = lsp_getNodeAtByteOffset(rootNode, targetOffset);
   if (node == 0) return 0;
   globalAstRoot = rootNode;

   let targetOffsetStart = lspLastNodeOffset;
   let targetSpan = ast_getTextSpan(node, targetOffsetStart);
   let targetHash = ast_hashSpan(targetSpan);
   let targetLen = getNodeByteLength(node);

   // F12 to get the definition
   let defNode = lsp_invokeDefinition(node);
   if (defNode == 0) defNode = node; // If no definition, assume we are on the definition

   ensureLspBuffers();

   // L5 fix: Fast path using inverted symbol index across registered documents
   if (t_refIndexTotalTokens > 0) {
      let totalEntries = t_refIndexTotalTokens / 5;
      for (let i: u32 = 0; i < totalEntries; i++) {
         let base = i * 5;
         let h = t_refIndexNodes[base + 1];
         let l = t_refIndexNodes[base + 3];
         if (h == targetHash && l == targetLen) {
            let nPtr = t_refIndexNodes[base + 4];
            let candidateDef = lsp_invokeDefinition(nPtr);
            if (candidateDef == defNode || candidateDef == 0) {
               t_lspBinaryBuffer.push(t_refIndexNodes[base]);     // fileId
               t_lspBinaryBuffer.push(t_refIndexNodes[base + 2]); // start
               t_lspBinaryBuffer.push(t_refIndexNodes[base + 2] + l); // end
            }
         }
      }
      if (t_lspBinaryBuffer.length > 0) {
         flushBinaryBuffer();
         return t_lspBinaryBuffer.length / 3;
      }
   }

   let numRoots: u32 = 0;
   let allocCap: u32 = 1024;
   if (changetype<usize>(t_documentRoots) != 0 && t_documentRoots.capacity > allocCap) {
      allocCap = t_documentRoots.capacity;
   }
   ensureRefBuffers(allocCap);
   let tempFileIds = t_lspRefFileIds;
   let tempDocRoots = t_lspRefDocRoots;

   if (changetype<usize>(t_documentRoots) != 0 && t_documentRoots.size > 0) {
      let cap = t_documentRoots.capacity;
      let keysPtr = t_documentRoots.keys;
      let valsPtr = t_documentRoots.values;
      for (let i: u32 = 0; i < cap; i++) {
         let key = load<u64>(keysPtr + (i * 8));
         if (key != 0) {
            let root = load<u64>(valsPtr + (i * 8)) as u32;
            if (root != 0) {
               tempFileIds[numRoots] = key as u32;
               tempDocRoots[numRoots] = root;
               numRoots++;
            }
         }
      }
   }

   if (numRoots == 0) {
      tempFileIds[0] = 0;
      tempDocRoots[0] = rootNode;
      numRoots++;
   }

   for (let d: u32 = 0; d < numRoots; d++) {
      let currentFileId = tempFileIds[d];
      let currentRoot = tempDocRoots[d];
      globalAstRoot = currentRoot;

      let stackTop: u32 = 0;
      ensureTraverseStack(1);
      t_lspTraverseStack.set(0, currentRoot);
      t_lspOffsetStack.set(0, 0);
      stackTop++;

      while (stackTop > 0) {
         stackTop--;
         let current = t_lspTraverseStack.get(stackTop);
         let offset = t_lspOffsetStack.get(stackTop);

         let flags = getNodeFlags(current);
         if ((flags & FLAG_LSP_TRAVERSED) != 0) {
            continue;
         }
         setNodeFlags(current, flags | FLAG_LSP_TRAVERSED);
         pushVisitedNode(current);

         let child = getNodeFirstChild(current);

         let len = getNodeByteLength(current);
         let pad = getNodePadding(current);

         // Candidate filtering by length and string hash
         if (len == targetLen) {
            let tokenStart = offset + pad;
            let span = ast_getTextSpan(current, tokenStart);
            if (ast_hashSpan(span) == targetHash) {
               // Semantic verification with text-matching fallback
               let candidateDef = lsp_invokeDefinition(current);
               if (candidateDef == defNode || candidateDef == 0) {
                  // Confirmed reference!
                  t_lspBinaryBuffer.push(currentFileId);
                  t_lspBinaryBuffer.push(tokenStart);
                  t_lspBinaryBuffer.push(tokenStart + len);
               }
            }
         }

         if (child != 0) {
            let childCount = 0;
            let countChild = child;
            while (countChild != 0) {
               childCount++;
               countChild = getNodeNextSibling(countChild);
            }
            ensureTraverseStack(stackTop + childCount);
            let currOffset = offset + pad;
            let c = child;
            let childIdx = 0;
            while (c != 0) {
               let cPad = getNodePadding(c);
               let cLen = cPad + getNodeByteLength(c);
               t_lspTraverseStack.set(stackTop + childCount - 1 - childIdx, c);
               t_lspOffsetStack.set(stackTop + childCount - 1 - childIdx, currOffset);
               childIdx++;
               currOffset += cLen;
               c = getNodeNextSibling(c);
            }
            stackTop += childCount;
         }
      }
   }

   lsp_clearVisited();
   flushBinaryBuffer();
   return t_lspBinaryBuffer.length / 3;
}

/**
 * Re-evaluates diagnostics across all registered workspace document roots.
 * Returns the total number of diagnostics stored in the binary buffer (7 elements per diagnostic).
 */
export function lsp_revalidateWorkspace(): u32 {
   ensureLspBuffers();

   if (changetype<usize>(t_documentRoots) != 0 && t_documentRoots.size > 0) {
      let cap = t_documentRoots.capacity;
      let keysPtr = t_documentRoots.keys;
      let valsPtr = t_documentRoots.values;
      for (let i: u32 = 0; i < cap; i++) {
         let key = load<u64>(keysPtr + (i * 8));
         if (key != 0) {
            let root = load<u64>(valsPtr + (i * 8)) as u32;
            if (root != 0) {
               lsp_extractDiagnosticsForRoot(root, key as u32);
            }
         }
      }
   } else if (globalAstRoot != 0) {
      lsp_extractDiagnosticsForRoot(globalAstRoot, 0);
   }

   flushBinaryBuffer();
   return t_lspBinaryBuffer.length / 7;
}



export function lsp_getExpectedPool(): u32 {
  return getExpectedTokensPoolPtr();
}

export function lsp_getExpectedPoolLen(): u32 {
  return getExpectedTokensPoolLen();
}
