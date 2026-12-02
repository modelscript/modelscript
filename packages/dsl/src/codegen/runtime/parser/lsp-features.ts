// SPDX-License-Identifier: AGPL-3.0-or-later

import { UnmanagedUint32Array, createChunkedUint32Array } from "../core/array";
import {
  ast_getTextSpan,
  atomicChunkAlloc,
  FLAG_INVISIBLE,
  FLAG_IS_TAINED,
  FLAG_LSP_TRAVERSED,
  getInputBuffer,
  getNodeByteLength,
  getNodeFirstChild,
  getNodeFlags,
  getNodeMerkleHashAt,
  getNodeNextSibling,
  getNodePadding,
  getNodeType,
  setNodeFlags,
  stringArenaCapacity,
  stringArenaPtr,
} from "../arena";
import { inputLength, MAX_SYMBOL_ID, MAX_TERMINAL_ID, type_is_folding, type_is_outline } from "../parser";
import {
  ensureFindTraverseStack,
  ensureLspBuffers,
  ensureNodeOffsetMap,
  ensureTraverseStack,
  flushBinaryBuffer,
  getInErrorFromStack,
  getNodeLeadingPad,
  getOffsetFromStack,
  globalAstRoot,
  lsp_clearVisited,
  lspLastNodeOffset,
  packOffsetStack,
  pushVisitedNode,
  t_cachedFoldingBuffer,
  t_cachedFoldingCount,
  t_cachedFoldingRoot,
  t_cachedSymbolsBuffer,
  t_cachedSymbolsCount,
  t_cachedSymbolsRoot,
  t_lspBinaryBuffer,
  t_lspFindOffsetStack,
  t_lspFindTraverseStack,
  t_lspOffsetStack,
  t_lspParentStack,
  t_lspTraverseStack,
  t_nodeOffsetMap,
  t_nodeOffsetMapAstRoot,
} from "./lsp-buffers";

/**
 * Extracts all foldable block ranges from the AST.
 * Filters nodes based on the generated `type_is_folding` bitmask map.
 * @returns The number of folding records inside `t_lspBinaryBuffer` (3 u32s per range: start, end, flags).
 */
export function lsp_getFoldingRanges(astRoot: u32): u32 {
  ensureLspBuffers();

  if (astRoot == 0) {
    flushBinaryBuffer();
    return 0;
  }

  // L3 fix: Fast return cached folding ranges if astRoot is unchanged
  if (astRoot == t_cachedFoldingRoot && changetype<usize>(t_cachedFoldingBuffer) != 0 && t_cachedFoldingCount > 0) {
    t_lspBinaryBuffer.clear();
    let cLen = t_cachedFoldingBuffer.length;
    for (let i: u32 = 0; i < cLen; i++) {
      t_lspBinaryBuffer.push(t_cachedFoldingBuffer[i]);
    }
    flushBinaryBuffer();
    return t_cachedFoldingCount;
  }

  globalAstRoot = astRoot;

  let stackTop: u32 = 0;
  t_lspTraverseStack[stackTop] = astRoot;
  t_lspOffsetStack[stackTop] = packOffsetStack(getNodeLeadingPad(astRoot), false, false, false);
  stackTop++;

  while (stackTop > 0) {
    stackTop--;
    let node = load<u32>(changetype<usize>(t_lspTraverseStack) + stackTop * 4);
    let offsetStackVal = load<u32>(changetype<usize>(t_lspOffsetStack) + stackTop * 4);
    let start = getOffsetFromStack(offsetStackVal);
    let inError = getInErrorFromStack(offsetStackVal);

    let flags = getNodeFlags(node);
    if ((flags & FLAG_LSP_TRAVERSED) != 0) continue;
    if ((flags & FLAG_IS_TAINED) != 0) continue;
    setNodeFlags(node, flags | FLAG_LSP_TRAVERSED);


    pushVisitedNode(node);

    let pad = getNodePadding(node);
    let type = getNodeType(node);
    let isErrorNode = type == 0;

    let nodeStart = start;
    let nodeEnd = nodeStart + getNodeByteLength(node);

    // @ts-ignore
    if (!isErrorNode && (type as i32) <= MAX_SYMBOL_ID) {
      // @ts-ignore
      let isFolding = load<u32>(type_is_folding + (type << 2));
      if (isFolding != 0 && !inError && (flags & FLAG_INVISIBLE) == 0) {

        t_lspBinaryBuffer.push(nodeStart);
        t_lspBinaryBuffer.push(nodeEnd);
        t_lspBinaryBuffer.push(isFolding);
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
        t_lspOffsetStack[slot] = packOffsetStack(childStart, isErrorNode || inError, false, false);
        currOffset = childStart + lenVal;
        currChildIdx++;
        child = getNodeNextSibling(child);
      }
      stackTop += childCount;
    }
  }

  lsp_clearVisited();
  flushBinaryBuffer();

  // L3 fix: Cache computed folding ranges
  if (changetype<usize>(t_cachedFoldingBuffer) == 0) {
    t_cachedFoldingBuffer = createChunkedUint32Array(1024);
  } else {
    t_cachedFoldingBuffer.clear();
  }
  let fLen = t_lspBinaryBuffer.length;
  for (let i: u32 = 0; i < fLen; i++) {
    t_cachedFoldingBuffer.push(t_lspBinaryBuffer[i]);
  }
  t_cachedFoldingRoot = astRoot;
  t_cachedFoldingCount = fLen / 3;

  return t_cachedFoldingCount;
}

/**
 * Extracts Document Symbols (Outline view) from the AST.
 * Filters nodes based on the generated `type_is_outline` map.
 * @returns The number of outline records inside `t_lspBinaryBuffer` (4 u32s per symbol).
 */
export function lsp_getDocumentSymbols(astRoot: u32): u32 {
  ensureLspBuffers();

  if (astRoot == 0) {
    flushBinaryBuffer();
    return 0;
  }

  // L3 fix: Fast return cached document symbols if astRoot is unchanged
  if (astRoot == t_cachedSymbolsRoot && changetype<usize>(t_cachedSymbolsBuffer) != 0 && t_cachedSymbolsCount > 0) {
    t_lspBinaryBuffer.clear();
    let cLen = t_cachedSymbolsBuffer.length;
    for (let i: u32 = 0; i < cLen; i++) {
      t_lspBinaryBuffer.push(t_cachedSymbolsBuffer[i]);
    }
    flushBinaryBuffer();
    return t_cachedSymbolsCount;
  }

  globalAstRoot = astRoot;

  let stackTop: u32 = 0;
  t_lspTraverseStack[stackTop] = astRoot;
  t_lspOffsetStack[stackTop] = packOffsetStack(getNodeLeadingPad(astRoot), false, false, false);
  stackTop++;

  while (stackTop > 0) {
    stackTop--;
    let node = load<u32>(changetype<usize>(t_lspTraverseStack) + stackTop * 4);
    let offsetStackVal = load<u32>(changetype<usize>(t_lspOffsetStack) + stackTop * 4);
    let start = getOffsetFromStack(offsetStackVal);
    let inError = getInErrorFromStack(offsetStackVal);

    let flags = getNodeFlags(node);
    if ((flags & FLAG_LSP_TRAVERSED) != 0) continue;
    if ((flags & FLAG_IS_TAINED) != 0) continue;
    setNodeFlags(node, flags | FLAG_LSP_TRAVERSED);


    pushVisitedNode(node);

    let pad = getNodePadding(node);
    let type = getNodeType(node);
    let isErrorNode = type == 0;

    let nodeStart = start;
    let nodeEnd = nodeStart + getNodeByteLength(node);

    // @ts-ignore
    if (!isErrorNode && (type as i32) <= MAX_SYMBOL_ID) {
      // @ts-ignore
      let isOutline = load<u32>(type_is_outline + (type << 2));
      if (isOutline != 0 && !inError && (flags & FLAG_INVISIBLE) == 0) {

        t_lspBinaryBuffer.push(nodeStart);
        t_lspBinaryBuffer.push(nodeEnd);
        t_lspBinaryBuffer.push(type);
        t_lspBinaryBuffer.push(node);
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
        t_lspOffsetStack[slot] = packOffsetStack(childStart, isErrorNode || inError, false, false);
        currOffset = childStart + lenVal;
        currChildIdx++;
        child = getNodeNextSibling(child);
      }
      stackTop += childCount;
    }
  }

  lsp_clearVisited();
  flushBinaryBuffer();

  // L3 fix: Cache computed document symbols
  if (changetype<usize>(t_cachedSymbolsBuffer) == 0) {
    t_cachedSymbolsBuffer = createChunkedUint32Array(1024);
  } else {
    t_cachedSymbolsBuffer.clear();
  }
  let sLen = t_lspBinaryBuffer.length;
  for (let i: u32 = 0; i < sLen; i++) {
    t_cachedSymbolsBuffer.push(t_lspBinaryBuffer[i]);
  }
  t_cachedSymbolsRoot = astRoot;
  t_cachedSymbolsCount = sLen / 4;

  return t_cachedSymbolsCount;
}

/**
 * Performs a deep depth-first search to find the most specific terminal or AST node
 * spanning the given `targetOffset`. Favors structurally significant rules over raw tokens
 * if multiple nodes share the exact same boundaries.
 * @param rootNode The starting AST node.
 * @param targetOffset The absolute byte offset the cursor is hovering over.
 * @returns The target node pointer, or 0 if not found.
 */
export function lsp_getNodeAtByteOffset(rootNode: u32, targetOffset: u32): u32 {
  if (rootNode == 0) return 0;
  globalAstRoot = rootNode;
  lspLastNodeOffset = 0;

  ensureLspBuffers();

  let stackTop: i32 = 0;
  let rootPad = getNodeLeadingPad(rootNode);
  t_lspTraverseStack[0] = rootNode;
  t_lspOffsetStack[0] = rootPad;
  stackTop = 1;

  let bestMatch: u32 = 0;

  while (stackTop > 0) {
    stackTop--;
    let node = t_lspTraverseStack[stackTop];
    let tokenStart = t_lspOffsetStack[stackTop];
    let len = getNodeByteLength(node);
    let tokenEnd = tokenStart + len;

    if (targetOffset >= tokenStart && targetOffset <= tokenEnd) {
       let update = false;
       if (bestMatch == 0) {
          update = true;
       } else {
          let bestLen = getNodeByteLength(bestMatch);
          if (len < bestLen) {
             // LSP3 fix: narrower (more specific) span wins
             update = true;
          } else if (len == bestLen) {
             let bestType = getNodeType(bestMatch);
             let nodeType = getNodeType(node);
             if (bestType > (MAX_TERMINAL_ID as u16) && nodeType <= (MAX_TERMINAL_ID as u16)) {
                update = true;
             }
          }
       }
       if (update) {
          bestMatch = node;
          lspLastNodeOffset = tokenStart;
       }
    }

    if (targetOffset < tokenStart || targetOffset > tokenEnd) {
       continue;
    }

    let child = getNodeFirstChild(node);
    if (child != 0) {
      let childCount: i32 = 0;
      let c = child;
      while (c != 0) { childCount++; c = getNodeNextSibling(c); }

      ensureTraverseStack(stackTop + childCount);
      let currOffset = tokenStart;
      let writeIdx: i32 = stackTop + childCount - 1;
      let isFirstChild = true;
      c = child;
      while (c != 0) {
         let cPad = getNodeLeadingPad(c);
         let cLen = getNodeByteLength(c);
         if (!isFirstChild) {
            currOffset += cPad;
         }
         if (writeIdx >= 0) {
            t_lspTraverseStack[writeIdx] = c;
            t_lspOffsetStack[writeIdx] = currOffset;
            writeIdx--;
         }
         currOffset += cLen;
         isFirstChild = false;
         c = getNodeNextSibling(c);
      }
      stackTop += childCount;
    }
  }

  return bestMatch;
}

/**
 * Locates the absolute start byte offset of `targetNode` relative to `rootNode`.
 *
 * CRITICAL DO NOT MODIFY:
 * NEVER call `ensureLspBuffers()` inside `lsp_findNodeOffset`!
 * `ensureLspBuffers()` clears `t_lspBinaryBuffer`. `lsp_findNodeOffset` is invoked during
 * `executeLints` while `lsp_getDiagnostics` is traversing the AST. Calling `ensureLspBuffers()`
 * here wipes all previously collected diagnostics (such as leading syntax error tokens at byte 0).
 * Always use `ensureFindTraverseStack(1)` instead.
 *
 * @returns The absolute `startByte`, or -1 if the target node is disconnected from the root.
 */
export function lsp_getNodeLeadingPad(node: u32): u32 {
  return getNodeLeadingPad(node);
}

export function lsp_populateNodeOffsetMap(rootNode: u32, rootOffset: u32 = 0): void {
   if (rootNode == 0) return;
   ensureFindTraverseStack(1);
   let rootStart = (rootOffset == 0) ? getNodeLeadingPad(rootNode) : rootOffset;

   let stackTop: i32 = 0;
   t_lspFindTraverseStack[0] = rootNode;
   t_lspFindOffsetStack[0] = rootStart;
   t_nodeOffsetMap.set(rootNode as u64, rootStart);
   stackTop++;

   let iterations: i32 = 0;
   while (stackTop > 0 && ++iterations < 2000000) {
      stackTop--;
      let current = t_lspFindTraverseStack[stackTop];
      let nodeStart = t_lspFindOffsetStack[stackTop];

      t_nodeOffsetMap.set(current as u64, nodeStart);

      let child = getNodeFirstChild(current);
      if (child != 0) {
         let childCount: i32 = 0;
         let c = child;
         while (c != 0 && childCount < 200000) { childCount++; c = getNodeNextSibling(c); }

         ensureFindTraverseStack(stackTop + childCount);

         let currOffset = nodeStart;
         let idx: i32 = 0;
         c = child;
         while (c != 0 && idx < childCount) {
            let cPad = getNodeLeadingPad(c);
            let cLen = getNodeByteLength(c);
            if (idx > 0) {
               currOffset += cPad;
            }
            let childStart = currOffset;
            let slot = stackTop + (childCount - 1 - idx);
            t_lspFindTraverseStack[slot] = c;
            t_lspFindOffsetStack[slot] = childStart;
            currOffset = childStart + cLen;
            idx++;
            c = getNodeNextSibling(c);
         }
         stackTop += childCount;
      }
   }
}

export function lsp_findNodeOffset(rootNode: u32, targetNode: u32, rootOffset: u32): i32 {
   if (rootNode == 0 || targetNode == 0) return -1;
   if (globalAstRoot == 0) globalAstRoot = rootNode;
   let rootStart = (rootOffset == 0) ? getNodeLeadingPad(rootNode) : rootOffset;
   if (rootNode == targetNode) return rootStart as i32;

   ensureNodeOffsetMap();
   let cacheRoot = globalAstRoot != 0 ? globalAstRoot : rootNode;
   let cacheOffset = cacheRoot == rootNode ? rootOffset : 0;
   if (t_nodeOffsetMapAstRoot != cacheRoot) {
      t_nodeOffsetMap.clear();
      t_nodeOffsetMapAstRoot = cacheRoot;
      lsp_populateNodeOffsetMap(cacheRoot, cacheOffset);
   }
   if (t_nodeOffsetMap.has(targetNode as u64)) {
      return t_nodeOffsetMap.get(targetNode as u64) as i32;
   }
   if (cacheRoot != rootNode) {
      t_nodeOffsetMap.clear();
      t_nodeOffsetMapAstRoot = rootNode;
      lsp_populateNodeOffsetMap(rootNode, rootOffset);
      if (t_nodeOffsetMap.has(targetNode as u64)) {
         return t_nodeOffsetMap.get(targetNode as u64) as i32;
      }
   }
   return -1;
}


/**
 * Triggers document formatting/unparsing.
 * Returns the number of bytes stored in the binary buffer.
 */
export function lsp_formatDocument(astRoot: u32, preserveFormatting: u32 = 0): u32 {
  ensureLspBuffers();
  let root = astRoot != 0 ? astRoot : globalAstRoot;
  if (root == 0) return 0;

  let span = ast_getTextSpan(root, 0);
  let start = (span >> 32) as u32;
  let len = (span & 0xffffffff) as u32;
  if (len == 0 && inputLength > 0) {
    len = inputLength;
    start = 0;
  }

  let isOverride =
    stringArenaPtr != 0 &&
    start >= (stringArenaPtr as u32) + 4 &&
    start < ((stringArenaPtr + stringArenaCapacity) as u32);
  let srcPtr: usize = isOverride
    ? (start as usize)
    : getInputBuffer() + ((start as usize) << 1);
  let byteLen: u32 = isOverride ? len : (len << 1);

  let word: u32 = 0;
  let shift: u32 = 0;
  for (let i: u32 = 0; i < byteLen; i++) {
    let b = load<u8>(srcPtr + i);
    word |= (b as u32) << shift;
    shift += 8;
    if (shift == 32) {
      t_lspBinaryBuffer.push(word);
      word = 0;
      shift = 0;
    }
  }
  if (shift > 0) {
    t_lspBinaryBuffer.push(word);
  }

  flushBinaryBuffer();
  return byteLen;
}

// ── 2D Diagram & Visual Modeling Endpoints ──────────────────────────────────

const RECORD_KIND_NODE: u32 = 1;
const RECORD_KIND_EDGE: u32 = 2;
const RECORD_KIND_PORT: u32 = 3;

const ACTION_KIND_MOVE: u32 = 1;
const ACTION_KIND_RESIZE: u32 = 2;
const ACTION_KIND_DELETE: u32 = 3;
const ACTION_KIND_CONNECT: u32 = 4;

/**
 * Extracts 2D diagram entities, spatial placement, and connections for the given AST.
 * Encodes packed binary records into t_lspBinaryBuffer.
 * Returns the total number of records emitted.
 */
export function lsp_getDiagramData(astRoot: u32): u32 {
  ensureLspBuffers();
  if (astRoot == 0) {
    flushBinaryBuffer();
    return 0;
  }
  globalAstRoot = astRoot;

  let stackTop: u32 = 0;
  t_lspTraverseStack[stackTop] = astRoot;
  t_lspOffsetStack[stackTop] = packOffsetStack(getNodeLeadingPad(astRoot), false, false, false);
  stackTop++;

  let recordCount: u32 = 0;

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

    let isVisible = (flags & FLAG_INVISIBLE) == 0;
    let pad = getNodePadding(node);
    let type = getNodeType(node);
    let isErrorNode = type == 0;
    let nodeStart = start;
    let nodeLen = getNodeByteLength(node);
    let nodeEnd = nodeStart + nodeLen;

    // Emits Node Record: [kind=1, nodePtr, typeId, startByte, endByte, x, y, width, height, rotation, labelOffset, labelLength, flags] (13 u32s)
    // @ts-ignore
    if (isVisible && !isErrorNode && !inError && (type as i32) <= MAX_SYMBOL_ID) {
      t_lspBinaryBuffer.push(RECORD_KIND_NODE);
      t_lspBinaryBuffer.push(node);
      t_lspBinaryBuffer.push(type);
      t_lspBinaryBuffer.push(nodeStart);
      t_lspBinaryBuffer.push(nodeEnd);
      t_lspBinaryBuffer.push(0); // default x
      t_lspBinaryBuffer.push(0); // default y
      t_lspBinaryBuffer.push(100); // default width
      t_lspBinaryBuffer.push(60); // default height
      t_lspBinaryBuffer.push(0); // default rotation
      t_lspBinaryBuffer.push(nodeStart); // labelOffset
      t_lspBinaryBuffer.push(nodeLen); // labelLength
      t_lspBinaryBuffer.push(flags as u32);
      recordCount++;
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
        t_lspOffsetStack[slot] = packOffsetStack(childStart, isErrorNode || inError, false, false);
        currOffset = childStart + lenVal;
        currChildIdx++;
        child = getNodeNextSibling(child);
      }
      stackTop += childCount;
    }
  }

  lsp_clearVisited();
  flushBinaryBuffer();
  return recordCount;
}

/**
 * Applies visual diagram edit actions directly to the Arena AST and formats the updated document.
 * @param actionBufferPtr Pointer to packed array of visual actions in WASM memory
 * @param actionCount Number of actions
 * @returns Updated document byte length
 */
export function lsp_applyDiagramEdits(actionBufferPtr: u32, actionCount: u32): u32 {
  ensureLspBuffers();
  if (actionBufferPtr == 0 || actionCount == 0) return lsp_formatDocument(globalAstRoot);

  let offset: u32 = 0;
  for (let i: u32 = 0; i < actionCount; i++) {
    let actionKind = load<u32>(actionBufferPtr + offset);
    offset += 4;

    if (actionKind == ACTION_KIND_MOVE || actionKind == ACTION_KIND_RESIZE) {
      let targetNode = load<u32>(actionBufferPtr + offset);
      offset += 24; // targetNode + newX + newY + newW + newH + newRot

      if (targetNode != 0) {
        let flags = getNodeFlags(targetNode);
        setNodeFlags(targetNode, flags | FLAG_IS_TAINED);
      }
    } else if (actionKind == ACTION_KIND_DELETE) {
      let targetNode = load<u32>(actionBufferPtr + offset);
      offset += 4;
      if (targetNode != 0) {
        let flags = getNodeFlags(targetNode);
        setNodeFlags(targetNode, flags | FLAG_INVISIBLE | FLAG_IS_TAINED);
      }
    } else if (actionKind == ACTION_KIND_CONNECT) {
      offset += 24;
      if (globalAstRoot != 0) {
        let flags = getNodeFlags(globalAstRoot);
        setNodeFlags(globalAstRoot, flags | FLAG_IS_TAINED);
      }
    }
  }

  return lsp_formatDocument(globalAstRoot);
}

/**
 * Generic Completion Context Query.
 * Locates the node around cursorOffset, determines if it is a member/navigation access,
 * and serializes [targetStartByte, targetEndByte, replaceStartByte, replaceEndByte] into t_lspBinaryBuffer.
 * Returns 4 if a target is found, or 0 if top-level / keyword context.
 */
export function lsp_getCompletionContext(rootNode: u32, cursorOffset: u32): u32 {
  if (rootNode == 0) return 0;
  globalAstRoot = rootNode;
  ensureLspBuffers();

  let targetOffset: u32 = (cursorOffset > 0) ? cursorOffset - 1 : 0;

  ensureTraverseStack(2);
  let stackTop: i32 = 0;
  t_lspTraverseStack[0] = rootNode;
  t_lspOffsetStack[0] = getNodeLeadingPad(rootNode);
  t_lspParentStack[0] = 0;
  stackTop = 1;

  let bestMatch: u32 = 0;
  let bestParent: u32 = 0;
  let bestStart: u32 = 0;

  while (stackTop > 0) {
    stackTop--;
    let node = t_lspTraverseStack[stackTop];
    let tokenStart = t_lspOffsetStack[stackTop];
    let parent: u32 = t_lspParentStack[stackTop];
    let len = getNodeByteLength(node);
    let tokenEnd = tokenStart + len;

    if (targetOffset >= tokenStart && targetOffset <= tokenEnd) {
       let update = true;
       if (bestMatch != 0) {
          let bestLen = getNodeByteLength(bestMatch);
          if (tokenStart == bestStart && len == bestLen) {
             let bestType = getNodeType(bestMatch);
             let nodeType = getNodeType(node);
             if (bestType > (MAX_TERMINAL_ID as u16) && nodeType <= (MAX_TERMINAL_ID as u16)) {
                update = true;
             } else if (bestType <= (MAX_TERMINAL_ID as u16) && nodeType > (MAX_TERMINAL_ID as u16)) {
                update = false;
             }
          }
       }
       if (update) {
          bestMatch = node;
          bestParent = parent;
          bestStart = tokenStart;
       }
    }

    if (targetOffset < tokenStart || targetOffset > tokenEnd) {
       continue;
    }

    let child = getNodeFirstChild(node);
    if (child != 0) {
      let childCount: i32 = 0;
      let c = child;
      while (c != 0) { childCount++; c = getNodeNextSibling(c); }

      ensureTraverseStack(stackTop + childCount);
      let currOffset = tokenStart;
      let writeIdx: i32 = stackTop + childCount - 1;
      let isFirstChild = true;
      c = child;
      while (c != 0) {
         let cPad = getNodeLeadingPad(c);
         let cLen = getNodeByteLength(c);
         if (!isFirstChild) {
            currOffset += cPad;
         }
         if (writeIdx >= 0) {
            t_lspTraverseStack[writeIdx] = c;
            t_lspOffsetStack[writeIdx] = currOffset;
            t_lspParentStack[writeIdx] = node;
            writeIdx--;
         }
         currOffset += cLen;
         isFirstChild = false;
         c = getNodeNextSibling(c);
      }
      stackTop += childCount;
    }
  }

  if (bestMatch == 0) return 0;

  let nodeType = getNodeType(bestMatch);
  let targetNode: u32 = 0;
  let replaceStart: u32 = cursorOffset;
  let replaceEnd: u32 = cursorOffset;

  // Case 1: Cursor is directly at or after a punctuation terminal
  if (nodeType <= (MAX_TERMINAL_ID as u16)) {
    if (bestParent != 0) {
      let firstChild = getNodeFirstChild(bestParent);
      if (firstChild != 0 && firstChild != bestMatch) {
        let prev: u32 = firstChild;
        let c: u32 = getNodeNextSibling(firstChild);
        while (c != 0 && c != bestMatch) {
          prev = c;
          c = getNodeNextSibling(c);
        }
        if (prev != 0 && prev != bestMatch) {
          targetNode = prev;
          replaceStart = bestStart + getNodeByteLength(bestMatch);
          replaceEnd = cursorOffset;
        }
      }
    }
  } else {
    // Case 2: Cursor is inside an identifier that has an operator sibling to the left
    if (bestParent != 0) {
      let firstChild = getNodeFirstChild(bestParent);
      let prevOp: u32 = 0;
      let prevTarget: u32 = 0;
      let c = firstChild;
      while (c != 0 && c != bestMatch) {
        let cType = getNodeType(c);
        if (cType <= (MAX_TERMINAL_ID as u16)) {
          prevOp = c;
        } else {
          prevTarget = c;
        }
        c = getNodeNextSibling(c);
      }
      if (prevOp != 0 && prevTarget != 0) {
        targetNode = prevTarget;
        replaceStart = bestStart;
        replaceEnd = bestStart + getNodeByteLength(bestMatch);
      }
    }
  }

  if (targetNode == 0) return 0;

  let targetStart = lsp_findNodeOffset(rootNode, targetNode, 0);
  if (targetStart < 0) return 0;
  let targetEnd = (targetStart as u32) + getNodeByteLength(targetNode);

  t_lspBinaryBuffer.push(targetStart as u32);
  t_lspBinaryBuffer.push(targetEnd as u32);
  t_lspBinaryBuffer.push(replaceStart);
  t_lspBinaryBuffer.push(replaceEnd);
  flushBinaryBuffer();

  return 4;
}

// ----------------------------------------------------------------------------
// Tier 4 Item 14: Changed Ranges Computation (Tree Diffing)
// ----------------------------------------------------------------------------

function pushCoalescedChangedRange(start: u32, end: u32): void {
  let len = t_lspBinaryBuffer.length;
  if (len >= 2) {
    let lastStart = t_lspBinaryBuffer[len - 2];
    let lastEnd = t_lspBinaryBuffer[len - 1];
    // If adjacent or overlapping, merge
    if (start <= lastEnd) {
      if (end > lastEnd) {
        t_lspBinaryBuffer[len - 1] = end;
      }
      return;
    }
  }
  t_lspBinaryBuffer.push(start);
  t_lspBinaryBuffer.push(end);
}

/**
 * Compares oldTree and newTree and serializes changed byte ranges into t_lspBinaryBuffer.
 * Each range is a pair of [startByte, endByte].
 * Returns the number of changed ranges.
 */
let t_diffOStack: UnmanagedUint32Array = changetype<UnmanagedUint32Array>(0);
let t_diffNStack: UnmanagedUint32Array = changetype<UnmanagedUint32Array>(0);
let t_diffOOffsetStack: UnmanagedUint32Array = changetype<UnmanagedUint32Array>(0);
let t_diffNOffsetStack: UnmanagedUint32Array = changetype<UnmanagedUint32Array>(0);

export function lsp_getChangedRanges(oldTree: u32, newTree: u32): u32 {
  ensureLspBuffers();
  t_lspBinaryBuffer.clear();

  if (oldTree == 0 || newTree == 0) {
    if (newTree != 0) {
      let pad = getNodePadding(newTree);
      let len = getNodeByteLength(newTree);
      t_lspBinaryBuffer.push(pad);
      t_lspBinaryBuffer.push(pad + len);
    }
    flushBinaryBuffer();
    return t_lspBinaryBuffer.length / 2;
  }

  if (oldTree == newTree) {
    flushBinaryBuffer();
    return 0;
  }

  let oldMerkle = getNodeMerkleHashAt(oldTree, getNodePadding(oldTree));
  let newMerkle = getNodeMerkleHashAt(newTree, getNodePadding(newTree));
  if (oldMerkle != 0 && oldMerkle == newMerkle) {
    flushBinaryBuffer();
    return 0;
  }

  let maxStack: u32 = 2048;
  if (changetype<usize>(t_diffOStack) == 0) {
    t_diffOStack = changetype<UnmanagedUint32Array>(atomicChunkAlloc(maxStack * 4));
    t_diffNStack = changetype<UnmanagedUint32Array>(atomicChunkAlloc(maxStack * 4));
    t_diffOOffsetStack = changetype<UnmanagedUint32Array>(atomicChunkAlloc(maxStack * 4));
    t_diffNOffsetStack = changetype<UnmanagedUint32Array>(atomicChunkAlloc(maxStack * 4));
  }
  let oStack = t_diffOStack;
  let nStack = t_diffNStack;
  let oOffsetStack = t_diffOOffsetStack;
  let nOffsetStack = t_diffNOffsetStack;
  let sp: u32 = 0;

  oStack[0] = oldTree;
  nStack[0] = newTree;
  oOffsetStack[0] = getNodePadding(oldTree);
  nOffsetStack[0] = getNodePadding(newTree);
  sp++;

  while (sp > 0) {
    sp--;
    let oNode = oStack[sp];
    let nNode = nStack[sp];
    let oStart = oOffsetStack[sp];
    let nStart = nOffsetStack[sp];

    if (oNode == nNode) continue;

    let oM = getNodeMerkleHashAt(oNode, oStart);
    let nM = getNodeMerkleHashAt(nNode, nStart);
    if (oM != 0 && oM == nM) continue;

    let oType = getNodeType(oNode);
    let nType = getNodeType(nNode);
    let oLen = getNodeByteLength(oNode);
    let nLen = getNodeByteLength(nNode);

    let oChild = getNodeFirstChild(oNode);
    let nChild = getNodeFirstChild(nNode);

    if (oType != nType || oChild == 0 || nChild == 0) {
      let rStart = nStart < oStart ? nStart : oStart;
      let oEnd = oStart + oLen;
      let nEnd = nStart + nLen;
      let rEnd = nEnd > oEnd ? nEnd : oEnd;
      pushCoalescedChangedRange(rStart, rEnd);
      continue;
    }

    let oChildCount: u32 = 0;
    let oc = oChild;
    while (oc != 0) { oChildCount++; oc = getNodeNextSibling(oc); }

    let nChildCount: u32 = 0;
    let nc = nChild;
    while (nc != 0) { nChildCount++; nc = getNodeNextSibling(nc); }

    if (oChildCount == nChildCount && sp + oChildCount < maxStack) {
      let currO = oStart;
      let curOChild = oChild;
      let currN = nStart;
      let curNChild = nChild;
      for (let i: u32 = 0; i < oChildCount; i++) {
        if (i > 0) {
          currO += getNodePadding(curOChild);
          currN += getNodePadding(curNChild);
        }
        let slot = sp + (oChildCount - 1 - i);
        oStack[slot] = curOChild;
        nStack[slot] = curNChild;
        oOffsetStack[slot] = currO;
        nOffsetStack[slot] = currN;
        currO += getNodeByteLength(curOChild);
        currN += getNodeByteLength(curNChild);
        curOChild = getNodeNextSibling(curOChild);
        curNChild = getNodeNextSibling(curNChild);
      }
      sp += oChildCount;
    } else {
      let rStart = nStart < oStart ? nStart : oStart;
      let oEnd = oStart + oLen;
      let nEnd = nStart + nLen;
      let rEnd = nEnd > oEnd ? nEnd : oEnd;
      pushCoalescedChangedRange(rStart, rEnd);
    }
  }

  flushBinaryBuffer();
  return t_lspBinaryBuffer.length / 2;
}

