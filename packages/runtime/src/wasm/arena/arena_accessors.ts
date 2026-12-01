// SPDX-License-Identifier: AGPL-3.0-or-later

import { ASTNode, FLAG_EXTRACTED, FLAG_FRAGILE, FLAG_IS_LEAF, FLAG_IS_TAINED, isLeafNode, LeafNode } from "./node_types";
import { assertGen } from "./side_tables";

export function getNodeFlags(ptr: u32): u16 {
  return changetype<ASTNode>(ptr).flags;
}

export function isNodeFragile(ptr: u32): boolean {
  return (changetype<ASTNode>(ptr).flags & FLAG_FRAGILE) != 0;
}

export function setNodeFlags(ptr: u32, flags: u16): void {
  let node = changetype<ASTNode>(ptr);
  let leafBit = node.flags & FLAG_IS_LEAF;
  node.flags = (flags & ~FLAG_IS_LEAF) | leafBit;
}

export function markNode(ptr: u32): void {
  changetype<ASTNode>(ptr).isGcMarked = true;
}

export function unmarkNode(ptr: u32): void {
  changetype<ASTNode>(ptr).isGcMarked = false;
}

export function isNodeMarked(ptr: u32): boolean {
  return changetype<ASTNode>(ptr).isGcMarked;
}

export function markExtracted(ptr: u32): void {
  changetype<ASTNode>(ptr).setFlag(FLAG_EXTRACTED);
}

export function isExtracted(ptr: u32): boolean {
  return changetype<ASTNode>(ptr).isExtracted;
}

export function markTainted(ptr: u32): void {
  changetype<ASTNode>(ptr).setFlag(FLAG_IS_TAINED);
}

@inline
export function isTainted(ptr: u32): boolean {
  return changetype<ASTNode>(ptr).isTainted;
}

@inline
export function nodeHasError(ptr: u32): boolean {
  return changetype<ASTNode>(ptr).hasError;
}

export function setFirstChild(parentPtr: u32, childPtr: u32): void {
  if (parentPtr == 0 || isLeafNode(parentPtr)) return;

  assertGen(parentPtr, childPtr);
  changetype<ASTNode>(parentPtr).firstChild = childPtr;
}

export function setNextSibling(siblingPtr: u32, nextPtr: u32): void {
  if (siblingPtr == 0) return;
  assertGen(siblingPtr, nextPtr);
  if (isLeafNode(siblingPtr)) {
    changetype<LeafNode>(siblingPtr).nextSibling = nextPtr;
    return;
  }
  changetype<ASTNode>(siblingPtr).nextSibling = nextPtr;
}

export function getNodeType(ptr: u32): u16 {
  return changetype<ASTNode>(ptr).type;
}

export function setNodeType(ptr: u32, t: u16): void {
  changetype<ASTNode>(ptr).type = t;
}

@inline
export function getNodePadding(ptr: u32): u32 {
  if (isLeafNode(ptr)) {
    return (changetype<LeafNode>(ptr).packedMeta >>> 12) & 0xfff;
  }
  return changetype<ASTNode>(ptr).paddingLength;
}

@inline
export function setNodePadding(ptr: u32, pad: u32): void {
  if (isLeafNode(ptr)) {
    let leaf = changetype<LeafNode>(ptr);
    let clamped = pad <= 4095 ? pad : 4095;
    leaf.packedMeta = (leaf.packedMeta & ~((0xfff as u32) << 12)) | (clamped << 12);
    return;
  }
  changetype<ASTNode>(ptr).paddingLength = pad;
}

export function propagateFirstChildPadding(ptr: u32, pad: u32): void {
  if (ptr != 0) {
    setNodePadding(ptr, pad);
  }
}

@inline
export function getNodeByteLength(ptr: u32): u32 {
  if (isLeafNode(ptr)) {
    return changetype<LeafNode>(ptr).packedMeta & 0xfff;
  }
  return changetype<ASTNode>(ptr).byteLength;
}

@inline
export function setNodeByteLength(ptr: u32, len: u32): void {
  if (isLeafNode(ptr)) {
    let leaf = changetype<LeafNode>(ptr);
    let clamped = len <= 4095 ? len : 4095;
    leaf.packedMeta = (leaf.packedMeta & ~0xfff) | clamped;
    return;
  }
  changetype<ASTNode>(ptr).byteLength = len;
}

@inline
export function getNodeEnvHash(ptr: u32): u32 {
  if (isLeafNode(ptr)) {
    return (changetype<LeafNode>(ptr).packedMeta >>> 24) & 0xff;
  }
  return changetype<ASTNode>(ptr).envHash;
}

@inline
export function setNodeEnvHash(ptr: u32, envHash: u32): void {
  if (isLeafNode(ptr)) {
    let leaf = changetype<LeafNode>(ptr);
    leaf.packedMeta = (leaf.packedMeta & 0x00ffffff) | ((envHash & 0xff) << 24);
    return;
  }
  changetype<ASTNode>(ptr).envHash = envHash;
}

export function getNodeFirstChild(ptr: u32): u32 {
  if (isLeafNode(ptr)) return 0;
  return changetype<ASTNode>(ptr).firstChild;
}

export function getNodeLeadingPad(ptr: u32): u32 {
  if (ptr == 0) return 0;
  let pad = getNodePadding(ptr);
  if (pad > 0) return pad;
  let first = getNodeFirstChild(ptr);
  if (first == 0) return 0;
  let p = getNodePadding(first);
  if (p > 0) return p;
  let curr = first;
  let depth: i32 = 0;
  while (curr != 0 && depth < 2) {
    let f = getNodeFirstChild(curr);
    if (f == 0) return 0;
    let fp = getNodePadding(f);
    if (fp > 0) return fp;
    curr = f;
    depth++;
  }
  return 0;
}

export function getNodeNextSibling(ptr: u32): u32 {
  if (isLeafNode(ptr)) {
    return changetype<LeafNode>(ptr).nextSibling;
  }
  return changetype<ASTNode>(ptr).nextSibling;
}

export function getNodeFieldId(ptr: u32): u16 {
  if (ptr == 0) return 0;
  return changetype<ASTNode>(ptr).flags;
}

export function getNodeField(ptr: u32, fieldId: u16): u32 {
  let curr = getNodeFirstChild(ptr);
  while (curr != 0) {
    if (getNodeFieldId(curr) == fieldId) return curr;
    curr = getNodeNextSibling(curr);
  }
  return 0;
}

@inline
export function getNodeStartState(ptr: u32): u32 {
  if (isLeafNode(ptr)) return 0;
  return changetype<ASTNode>(ptr).startState;
}

@inline
export function getNodeReductionLookahead(ptr: u32): u32 {
  if (isLeafNode(ptr)) return 0;
  return changetype<ASTNode>(ptr).reductionLookahead;
}

@inline
export function setNodeStartState(ptr: u32, state: u32): void {
  if (isLeafNode(ptr)) return;
  changetype<ASTNode>(ptr).startState = state as u16;
}

@inline
export function setNodeReductionLookahead(ptr: u32, lookahead: u32): void {
  if (isLeafNode(ptr)) return;
  changetype<ASTNode>(ptr).reductionLookahead = lookahead as u8;
}

@inline
export function setNodeReductionInfo(ptr: u32, state: u32, lookahead: u32): void {
  if (isLeafNode(ptr)) return;
  let node = changetype<ASTNode>(ptr);
  node.startState = state as u16;
  node.reductionLookahead = lookahead as u8;
}

export function getNthChild(node: u32, n: u32): u32 {
  let child = getNodeFirstChild(node);
  for (let i: u32 = 0; i < n; i++) {
    if (child == 0) return 0;
    child = getNodeNextSibling(child);
  }
  return child;
}

export function ast_getChildCount(nodeId: u32): u32 {
  if (nodeId == 0) return 0;
  let count: u32 = 0;
  let child = getNodeFirstChild(nodeId);
  while (child != 0) {
    count++;
    child = getNodeNextSibling(child);
  }
  return count;
}

export function ast_markSubtreeTainted(nodeId: u32): void {
  if (nodeId == 0) return;
  let flags = getNodeFlags(nodeId);
  setNodeFlags(nodeId, flags | FLAG_IS_TAINED);
  let child = getNodeFirstChild(nodeId);
  while (child != 0) {
    ast_markSubtreeTainted(child);
    child = getNodeNextSibling(child);
  }
}
