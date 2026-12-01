// SPDX-License-Identifier: AGPL-3.0-or-later

import { UnmanagedUint16Array, UnmanagedUint32Array, UnmanagedUint8Array } from "../core/array";
import {
  getNodeByteLength,
  getNodeFirstChild,
  getNodeFlags,
  getNodeLeadingPad,
  getNodeNextSibling,
  getNodePadding,
  getNodeType,
  isExtracted,
  markExtracted,
} from "./arena_accessors";
import {
  ASTNode,
  deriveLeafMerkleHigh,
  EPHEMERAL_FLAGS,
  FLAG_IS_LEAF,
  inputEncoding,
  isLeafNode,
  LeafNode,
  OVERRIDE_FLOAT,
  OVERRIDE_INT,
  OVERRIDE_STRING,
} from "./node_types";
import {
  allocScopeArenaBlock,
  allocStringArenaSlot,
  getInputBuffer,
  S,
  scopeArenaPtr,
  stringArenaCapacity,
  stringArenaPtr,
} from "./shared_state";
import {
  ast_markDirty,
  getNodeOverrideFloat,
  getNodeOverrideInt,
  getNodeOverrideString,
  getNodeOverrideType,
  getNodeScopeOffset,
  logFloatMutation,
  logSideTableMutation,
  setNodeOverrideFloat,
  setNodeOverrideInt,
  setNodeOverrideString,
  setNodeOverrideType,
  setNodeScopeOffset,
} from "./side_tables";

export function ast_extractLiteralString(ptr: u32, sourcePtr: usize, lenBytes: u32, encoding: u8): void {
  if (ptr != 0 && getNodeOverrideType(ptr) != OVERRIDE_STRING) {
    let byteSize = 4 + lenBytes;
    let handle = allocStringArenaSlot(byteSize);
    let headerLen = encoding == 0 ? lenBytes | 0x80000000 : lenBytes;
    store<u32>(stringArenaPtr + handle, headerLen);
    memory.copy(stringArenaPtr + handle + 4, sourcePtr, lenBytes);

    setNodeOverrideString(ptr, handle);
    setNodeOverrideType(ptr, OVERRIDE_STRING);
    ast_markDirty(ptr);
  }
}

export function ast_setLiteralString(ptr: u32, val: string): void {
  if (ptr != 0) {
    logSideTableMutation(ptr, 1, getNodeOverrideType(ptr));
    logSideTableMutation(ptr, 2, getNodeOverrideString(ptr));
    let lenBytes = val.length << 1;
    let byteSize = 4 + lenBytes;
    let handle = allocStringArenaSlot(byteSize);

    store<u32>(stringArenaPtr + handle, lenBytes);
    memory.copy(stringArenaPtr + handle + 4, changetype<usize>(val), lenBytes);

    setNodeOverrideString(ptr, handle);
    setNodeOverrideType(ptr, OVERRIDE_STRING);
    ast_markDirty(ptr);
  }
}

export function arena_allocStringBytes(srcPtr: usize, lenBytes: u32): u32 {
  if (srcPtr == 0 || lenBytes == 0) return 0;
  let byteSize = 4 + lenBytes;
  let handle = allocStringArenaSlot(byteSize);

  store<u32>(stringArenaPtr + handle, lenBytes);
  memory.copy(stringArenaPtr + handle + 4, srcPtr, lenBytes);
  return handle;
}

export function arena_allocStringBytesUtf8(srcPtr: usize, lenBytes: u32): u32 {
  if (srcPtr == 0 || lenBytes == 0) return 0;
  let byteSize = 4 + lenBytes;
  let handle = allocStringArenaSlot(byteSize);

  store<u32>(stringArenaPtr + handle, lenBytes | 0x80000000);
  memory.copy(stringArenaPtr + handle + 4, srcPtr, lenBytes);
  return handle;
}

export function ast_setLiteralFloat(ptr: u32, val: f64): void {
  if (ptr != 0) {
    logSideTableMutation(ptr, 1, getNodeOverrideType(ptr));
    logFloatMutation(ptr, getNodeOverrideFloat(ptr));
    setNodeOverrideFloat(ptr, val);
    setNodeOverrideType(ptr, OVERRIDE_FLOAT);
    ast_markDirty(ptr);
  }
}

export function ast_setLiteralInt(ptr: u32, val: i32): void {
  if (ptr != 0) {
    logSideTableMutation(ptr, 1, getNodeOverrideType(ptr));
    logSideTableMutation(ptr, 3, getNodeOverrideInt(ptr) as u32);
    setNodeOverrideInt(ptr, val);
    setNodeOverrideType(ptr, OVERRIDE_INT);
    ast_markDirty(ptr);
  }
}

export function ast_getTextSpan(ptr: u32, absoluteStart: u32 = 0xffffffff): u64 {
  if (ptr == 0) return 0;

  let type = getNodeOverrideType(ptr);
  if (type == OVERRIDE_STRING) {
    let handle = getNodeOverrideString(ptr);
    let lenBytes = load<u32>(stringArenaPtr + handle) & 0x7fffffff;
    let start = stringArenaPtr + handle + 4;
    return (u64(start) << 32) | u64(lenBytes);
  }

  if (absoluteStart != 0xffffffff) {
    let len = getNodeByteLength(ptr);
    if (len == 0) return 0;
    return (u64(absoluteStart) << 32) | u64(len);
  }

  return 0;
}

export function getNodeTextSlice(nodePtr: u32, outBuffer: usize): u32 {
  if (nodePtr == 0 || outBuffer == 0) return 0;
  let span = ast_getTextSpan(nodePtr);
  if (span == 0) return 0;
  let ptr = (span >> 32) as usize;
  let len = (span & 0xffffffff) as u32;
  if (len == 0) return 0;
  let isOverride =
    stringArenaPtr != 0 && ptr >= stringArenaPtr && ptr < stringArenaPtr + (stringArenaCapacity as usize);
  if (!isOverride) {
    ptr = getInputBuffer() + (ptr << 1);
    len = len << 1;
  }
  memory.copy(outBuffer, ptr, len);
  return len;
}

export function cacheNodeStrings(nodeId: u32, absoluteStart: u32): void {
  cacheNodeStringsInner(nodeId, absoluteStart, 0);
}

function cacheNodeStringsInner(nodeId: u32, absoluteStart: u32, depth: i32): void {
  if (nodeId == 0 || depth > 200) return;
  if (isExtracted(nodeId)) return;
  markExtracted(nodeId);

  let child = getNodeFirstChild(nodeId);

  if (child == 0 && getNodeByteLength(nodeId) > 0) {
    if (inputEncoding == 0) {
      let ptr = getInputBuffer() + (absoluteStart as usize);
      let len = getNodeByteLength(nodeId);
      ast_extractLiteralString(nodeId, ptr, len, 0);
    } else {
      let ptr = getInputBuffer() + ((absoluteStart as usize) << 1);
      let len = getNodeByteLength(nodeId) << 1;
      ast_extractLiteralString(nodeId, ptr, len, 1);
    }
  }

  let currentOffset = absoluteStart - getNodePadding(nodeId);

  while (child != 0) {
    currentOffset += getNodePadding(child);
    cacheNodeStringsInner(child, currentOffset, depth + 1);
    currentOffset += getNodeByteLength(child);
    child = getNodeNextSibling(child);
  }
}

export function ast_hashSpan(span: u64, hash: u32 = 2166136261): u32 {
  if (span == 0) return hash;
  let ptr = (span >> 32) as u32;
  let len = (span & 0xffffffff) as u32;

  let isOverride =
    stringArenaPtr != 0 &&
    ptr >= (stringArenaPtr as u32) &&
    ptr < (stringArenaPtr as u32) + (stringArenaCapacity as u32);
  let encoding: u8 = 1;

  if (isOverride) {
    let rawLen = load<u32>(ptr - 4);
    encoding = (rawLen & 0x80000000) != 0 ? 0 : 1;
  } else {
    ptr = (getInputBuffer() as u32) + (ptr << 1);
    len = len << 1;
    encoding = 1;
  }

  if (encoding == 0) {
    let u8Arr = changetype<UnmanagedUint8Array>(ptr);
    let i: u32 = 0;
    while (i < len) {
      let b1 = u8Arr[i];
      let cp: u32 = 0;
      if (b1 < 0x80) {
        cp = b1;
        i++;
      } else if ((b1 & 0xe0) == 0xc0) {
        if (i + 1 >= len) break;
        let b2 = u8Arr[i + 1];
        cp = ((b1 & 0x1f) << 6) | (b2 & 0x3f);
        i += 2;
      } else if ((b1 & 0xf0) == 0xe0) {
        if (i + 2 >= len) break;
        let b2 = u8Arr[i + 1];
        let b3 = u8Arr[i + 2];
        cp = ((b1 & 0x0f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f);
        i += 3;
      } else {
        if (i + 3 >= len) break;
        let b2 = u8Arr[i + 1];
        let b3 = u8Arr[i + 2];
        let b4 = u8Arr[i + 3];
        cp = ((b1 & 0x07) << 18) | ((b2 & 0x3f) << 12) | ((b3 & 0x3f) << 6) | (b4 & 0x3f);
        i += 4;
      }
      hash ^= cp;
      hash = hash * 16777619;
    }
  } else if (encoding == 1) {
    let u16Arr = changetype<UnmanagedUint16Array>(ptr);
    let i: u32 = 0;
    while (i < len) {
      let u1 = u16Arr[i >> 1];
      let cp: u32 = u1;
      i += 2;
      if (u1 >= 0xd800 && u1 <= 0xdbff && i < len) {
        let u2 = u16Arr[i >> 1];
        if (u2 >= 0xdc00 && u2 <= 0xdfff) {
          cp = 0x10000 + (((u1 & 0x3ff) << 10) | (u2 & 0x3ff));
          i += 2;
        }
      }
      hash ^= cp;
      hash = hash * 16777619;
    }
  } else {
    let u32Arr = changetype<UnmanagedUint32Array>(ptr);
    for (let i: u32 = 0; i < len; i += 4) {
      let cp = u32Arr[i >> 2];
      hash ^= cp;
      hash = hash * 16777619;
    }
  }

  return hash;
}

export function ast_hashByte(byte: u8, hash: u32 = 2166136261): u32 {
  hash ^= byte;
  return hash * 16777619;
}

export function hashNodeTextAt(nodeId: u32, absoluteStart: u32): u32 {
  if (nodeId == 0) return 0;
  let span = ast_getTextSpan(nodeId, absoluteStart);
  return ast_hashSpan(span);
}

export function isNodeTextEqualAt(nodeA: u32, absoluteStartA: u32, nodeB: u32, absoluteStartB: u32): boolean {
  if (nodeA == nodeB) return true;
  if (nodeA == 0 || nodeB == 0) return false;

  let spanA = ast_getTextSpan(nodeA, absoluteStartA);
  let spanB = ast_getTextSpan(nodeB, absoluteStartB);
  if (spanA == 0 || spanB == 0) return false;

  let lenA = (spanA & 0xffffffff) as u32;
  let lenB = (spanB & 0xffffffff) as u32;
  let ptrA = (spanA >> 32) as u32;
  let ptrB = (spanB >> 32) as u32;

  let isOverrideA =
    stringArenaPtr != 0 &&
    ptrA >= (stringArenaPtr as u32) &&
    ptrA < (stringArenaPtr as u32) + (stringArenaCapacity as u32);
  let isOverrideB =
    stringArenaPtr != 0 &&
    ptrB >= (stringArenaPtr as u32) &&
    ptrB < (stringArenaPtr as u32) + (stringArenaCapacity as u32);

  let inBufCap = S().currentInputBufferSize;
  if (!isOverrideA) {
    ptrA = ptrA << 1;
    lenA = lenA << 1;
    if (ptrA >= inBufCap || ptrA + lenA > inBufCap) return false;
    ptrA += getInputBuffer() as u32;
  } else {
    let arenaEnd = (stringArenaPtr as u32) + (stringArenaCapacity as u32);
    if (ptrA + lenA > arenaEnd) return false;
  }
  if (!isOverrideB) {
    ptrB = ptrB << 1;
    lenB = lenB << 1;
    if (ptrB >= inBufCap || ptrB + lenB > inBufCap) return false;
    ptrB += getInputBuffer() as u32;
  } else {
    let arenaEnd = (stringArenaPtr as u32) + (stringArenaCapacity as u32);
    if (ptrB + lenB > arenaEnd) return false;
  }

  if (lenA != lenB) return false;

  let ptrA_arr = changetype<UnmanagedUint8Array>(ptrA);
  let ptrB_arr = changetype<UnmanagedUint8Array>(ptrB);

  for (let i: u32 = 0; i < lenA; i++) {
    if (ptrA_arr[i] != ptrB_arr[i]) return false;
  }
  return true;
}

// --- Merkle Hashing ---

export function computeNodeMerkleHashAt(nodeId: u32, absoluteStart: u32): u64 {
  if (nodeId == 0) return 0;
  let leaf = isLeafNode(nodeId);
  if (leaf) {
    let lNode = changetype<LeafNode>(nodeId);
    if (lNode.merkleLow != 0) {
      let hi = deriveLeafMerkleHigh(lNode.merkleLow);
      return (lNode.merkleLow as u64) | ((hi as u64) << 32);
    }
  } else {
    let node = changetype<ASTNode>(nodeId);
    if (node.merkleLow != 0 || node.merkleHigh != 0) {
      return (node.merkleLow as u64) | ((node.merkleHigh as u64) << 32);
    }
  }
  let h: u64 = 0xcbf29ce484222325;

  let semanticFlags = getNodeFlags(nodeId) & ~(EPHEMERAL_FLAGS | FLAG_IS_LEAF);
  let t: u64 = (getNodeType(nodeId) as u64) | ((semanticFlags as u64) << 16);
  h ^= t;
  h = h * 0x100000001b3;
  h ^= getNodeByteLength(nodeId) as u64;
  h = h * 0x100000001b3;

  let child = leaf ? 0 : changetype<ASTNode>(nodeId).firstChild;
  if (child == 0) {
    let span = ast_getTextSpan(nodeId, absoluteStart);
    if (span != 0) {
      let ptr = (span >> 32) as usize;
      let len = (span & 0xffffffff) as u32;
      let isOverride =
        stringArenaPtr != 0 && ptr >= stringArenaPtr && ptr < stringArenaPtr + (stringArenaCapacity as usize);
      let inBuf = getInputBuffer();
      if (isOverride) {
        for (let i: u32 = 0; i < len; i++) {
          h ^= load<u8>(ptr + i) as u64;
          h = h * 0x100000001b3;
        }
      } else if (inBuf != 0) {
        if (inputEncoding == 0) {
          let basePtr = inBuf + ptr;
          for (let i: u32 = 0; i < len; i++) {
            h ^= load<u8>(basePtr + i) as u64;
            h = h * 0x100000001b3;
          }
        } else {
          let basePtr = inBuf + (ptr << 1);
          for (let i: u32 = 0; i < len; i++) {
            h ^= load<u16>(basePtr + ((i as usize) << 1)) as u64;
            h = h * 0x100000001b3;
          }
        }
      }
    }
  } else {
    let currOffset = absoluteStart;
    let isFirst = true;
    while (child != 0) {
      let childStart: u32 = 0xffffffff;
      if (currOffset != 0xffffffff) {
        if (!isFirst) {
          currOffset += getNodePadding(child);
        }
        childStart = currOffset;
        currOffset += getNodeByteLength(child);
        isFirst = false;
      }
      let cHash = getNodeMerkleHashAt(child, childStart);
      h ^= cHash;
      h = h * 0x100000001b3;
      child = getNodeNextSibling(child);
    }
  }

  let low = (h & 0xffffffff) as u32;
  let high = (h >> 32) as u32;
  if (leaf) {
    let folded = (low ^ high) as u32;
    if (folded == 0) folded = 1;
    changetype<LeafNode>(nodeId).merkleLow = folded;
    let dHi = deriveLeafMerkleHigh(folded);
    return (folded as u64) | ((dHi as u64) << 32);
  }
  if (low == 0 && high == 0) low = 1;
  let node = changetype<ASTNode>(nodeId);
  node.merkleLow = low;
  node.merkleHigh = high;
  return (low as u64) | ((high as u64) << 32);
}

export function computeNodeMerkleHash(nodeId: u32): u64 {
  if (nodeId == 0) return 0;
  return computeNodeMerkleHashAt(nodeId, getNodeLeadingPad(nodeId));
}

export function getNodeMerkleLow(nodeId: u32): u32 {
  if (nodeId == 0) return 0;
  if (isLeafNode(nodeId)) {
    let lNode = changetype<LeafNode>(nodeId);
    if (lNode.merkleLow == 0) {
      computeNodeMerkleHashAt(nodeId, 0xffffffff);
    }
    return lNode.merkleLow;
  }
  let node = changetype<ASTNode>(nodeId);
  if (node.merkleLow == 0 && node.merkleHigh == 0) {
    computeNodeMerkleHashAt(nodeId, 0xffffffff);
  }
  return node.merkleLow;
}

export function getNodeMerkleHigh(nodeId: u32): u32 {
  if (nodeId == 0) return 0;
  if (isLeafNode(nodeId)) {
    let lNode = changetype<LeafNode>(nodeId);
    if (lNode.merkleLow == 0) {
      computeNodeMerkleHashAt(nodeId, 0xffffffff);
    }
    return deriveLeafMerkleHigh(lNode.merkleLow);
  }
  let node = changetype<ASTNode>(nodeId);
  if (node.merkleLow == 0 && node.merkleHigh == 0) {
    computeNodeMerkleHashAt(nodeId, 0xffffffff);
  }
  return node.merkleHigh;
}

export function getNodeMerkleHashAt(nodeId: u32, absoluteStart: u32): u64 {
  if (nodeId == 0) return 0;
  if (isLeafNode(nodeId)) {
    let lNode = changetype<LeafNode>(nodeId);
    if (lNode.merkleLow == 0) {
      return computeNodeMerkleHashAt(nodeId, absoluteStart);
    }
    return (lNode.merkleLow as u64) | ((deriveLeafMerkleHigh(lNode.merkleLow) as u64) << 32);
  }
  let node = changetype<ASTNode>(nodeId);
  if (node.merkleLow == 0 && node.merkleHigh == 0) {
    return computeNodeMerkleHashAt(nodeId, absoluteStart);
  }
  return (node.merkleLow as u64) | ((node.merkleHigh as u64) << 32);
}

export function getNodeMerkleHash(nodeId: u32): u64 {
  if (nodeId == 0) return 0;
  return getNodeMerkleHashAt(nodeId, 0xffffffff);
}

@inline
export function getNodeRawMerkleHash(nodeId: u32): u64 {
  if (nodeId == 0) return 0;
  if (isLeafNode(nodeId)) {
    let low = changetype<LeafNode>(nodeId).merkleLow;
    if (low == 0) return 0;
    return (low as u64) | ((deriveLeafMerkleHigh(low) as u64) << 32);
  }
  let node = changetype<ASTNode>(nodeId);
  return (node.merkleLow as u64) | ((node.merkleHigh as u64) << 32);
}

@inline
export function copyNodeMerkleHash(dst: u32, src: u32): void {
  if (dst == 0 || src == 0) return;
  if (isLeafNode(src)) {
    let low = changetype<LeafNode>(src).merkleLow;
    if (isLeafNode(dst)) {
      changetype<LeafNode>(dst).merkleLow = low;
    } else {
      let d = changetype<ASTNode>(dst);
      d.merkleLow = low;
      d.merkleHigh = deriveLeafMerkleHigh(low);
    }
  } else {
    let s = changetype<ASTNode>(src);
    if (isLeafNode(dst)) {
      let folded = (s.merkleLow ^ s.merkleHigh) as u32;
      if (folded == 0 && (s.merkleLow != 0 || s.merkleHigh != 0)) folded = 1;
      changetype<LeafNode>(dst).merkleLow = folded;
    } else {
      let d = changetype<ASTNode>(dst);
      d.merkleLow = s.merkleLow;
      d.merkleHigh = s.merkleHigh;
    }
  }
}

export function setNodeMerkleHash(nodeId: u32, low: u32, high: u32): void {
  if (nodeId == 0) return;
  if (isLeafNode(nodeId)) {
    let folded: u32 = low == 0 && high == 0 ? 0 : ((low ^ high) as u32);
    if (folded == 0 && (low != 0 || high != 0)) folded = 1;
    changetype<LeafNode>(nodeId).merkleLow = folded;
    return;
  }
  let node = changetype<ASTNode>(nodeId);
  node.merkleLow = low;
  node.merkleHigh = high;
}

// --- Zero-GC Scope Symbol Hash Table ---

export function ast_bindChildHash(parentId: u32, hash: u32, childId: u32): void {
  if (parentId == 0 || childId == 0) return;

  if (hash == 0) hash = 1;

  let tableOffset = getNodeScopeOffset(parentId);
  if (tableOffset == 0) {
    let cap = 8;
    let byteSize = 8 + cap * 8;
    tableOffset = allocScopeArenaBlock(byteSize);
    scopeArenaPtr[tableOffset >> 2] = cap;
    scopeArenaPtr[(tableOffset + 4) >> 2] = 0;
    memory.fill(changetype<usize>(scopeArenaPtr) + tableOffset + 8, 0, cap * 8);
    setNodeScopeOffset(parentId, tableOffset);
  }

  let capacity = scopeArenaPtr[tableOffset >> 2];
  let count = scopeArenaPtr[(tableOffset + 4) >> 2];

  if (count * 4 >= capacity * 3) {
    let newCap = capacity * 2;
    let newByteSize = 8 + newCap * 8;
    let newTableOffset = allocScopeArenaBlock(newByteSize);
    scopeArenaPtr[newTableOffset >> 2] = newCap;
    scopeArenaPtr[(newTableOffset + 4) >> 2] = count;
    memory.fill(changetype<usize>(scopeArenaPtr) + newTableOffset + 8, 0, newCap * 8);

    for (let i: u32 = 0; i < capacity; i++) {
      let oldSlot = tableOffset + 8 + i * 8;
      let h = scopeArenaPtr[oldSlot >> 2];
      if (h != 0) {
        let nId = scopeArenaPtr[(oldSlot + 4) >> 2];
        let mask = newCap - 1;
        let idx = h & mask;
        while (true) {
          let slot = newTableOffset + 8 + idx * 8;
          if (scopeArenaPtr[slot >> 2] == 0) {
            scopeArenaPtr[slot >> 2] = h;
            scopeArenaPtr[(slot + 4) >> 2] = nId;
            break;
          }
          idx = (idx + 1) & mask;
        }
      }
    }
    tableOffset = newTableOffset;
    setNodeScopeOffset(parentId, tableOffset);
    capacity = newCap;
  }

  let mask = capacity - 1;
  let idx = hash & mask;
  while (true) {
    let slot = tableOffset + 8 + idx * 8;
    let slotHash = scopeArenaPtr[slot >> 2];
    if (slotHash == 0 || slotHash == hash) {
      if (slotHash == 0) {
        scopeArenaPtr[(tableOffset + 4) >> 2] = count + 1;
      }
      scopeArenaPtr[slot >> 2] = hash;
      scopeArenaPtr[(slot + 4) >> 2] = childId;
      break;
    }
    idx = (idx + 1) & mask;
  }
}

export function ast_bindChildNode(
  parentId: u32,
  nameNodeId: u32,
  childId: u32,
  absoluteStart: u32 = 0xffffffff,
): void {
  ast_bindChildHash(parentId, ast_hashSpan(ast_getTextSpan(nameNodeId, absoluteStart)), childId);
}

export function ast_resolveChildByHash(parentId: u32, hash: u32): u32 {
  if (parentId == 0) return 0;
  let tableOffset = getNodeScopeOffset(parentId);
  if (tableOffset == 0) return 0;

  if (hash == 0) hash = 1;

  let capacity = scopeArenaPtr[tableOffset >> 2];
  let mask = capacity - 1;
  let idx = hash & mask;

  while (true) {
    let slot = tableOffset + 8 + idx * 8;
    let slotHash = scopeArenaPtr[slot >> 2];
    if (slotHash == 0) return 0;

    if (slotHash == hash) {
      return scopeArenaPtr[(slot + 4) >> 2];
    }
    idx = (idx + 1) & mask;
  }
}

export function ast_resolveChildNode(parentId: u32, nameNodeId: u32, absoluteStart: u32 = 0xffffffff): u32 {
  return ast_resolveChildByHash(parentId, ast_hashSpan(ast_getTextSpan(nameNodeId, absoluteStart)));
}
