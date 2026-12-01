// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  getNodeByteLength,
  getNodeEnvHash,
  getNodeFirstChild,
  getNodeFlags,
  getNodeNextSibling,
  getNodePadding,
  getNodeReductionLookahead,
  getNodeStartState,
  getNodeType,
  setFirstChild,
  setNextSibling,
  setNodeFlags,
  setNodeReductionLookahead,
} from "./arena_accessors";
import { allocLeafNode, allocNode } from "./allocator";
import {
  FLAG_EXTRACTED,
  FLAG_GC_MARK,
  FLAG_LSP_TRAVERSED,
  FLAG_LSP_VISITED,
  isLeafNode,
  OVERRIDE_FLOAT,
  OVERRIDE_INT,
  OVERRIDE_NODEREF,
  OVERRIDE_NONE,
  OVERRIDE_STRING,
  OVERRIDE_TENSOR,
} from "./node_types";
import {
  ast_getProvenance,
  getNodeOverrideFloat,
  getNodeOverrideInt,
  getNodeOverrideRef,
  getNodeOverrideString,
  getNodeOverrideType,
  getNodeSideFlags,
  getNodeTensorHandle,
  setNodeOverrideFloat,
  setNodeOverrideInt,
  setNodeOverrideRef,
  setNodeOverrideString,
  setNodeOverrideType,
  setNodeProvenance,
  setNodeSideFlags,
  setNodeTensorHandle,
} from "./side_tables";

export function ast_createNode(type: u16): u32 {
  return allocNode(type, 0, 0, 0);
}

export function ast_appendChild(parentPtr: u32, childPtr: u32): void {
  if (parentPtr == 0 || childPtr == 0) return;

  let currentFirst = getNodeFirstChild(parentPtr);
  if (currentFirst == 0) {
    setFirstChild(parentPtr, childPtr);
  } else {
    let curr = currentFirst;
    while (getNodeNextSibling(curr) != 0) {
      curr = getNodeNextSibling(curr);
    }
    setNextSibling(curr, childPtr);
  }
}

export function nodeList(
  n0: u32 = 0,
  n1: u32 = 0,
  n2: u32 = 0,
  n3: u32 = 0,
  n4: u32 = 0,
  n5: u32 = 0,
  n6: u32 = 0,
  n7: u32 = 0,
  n8: u32 = 0,
  n9: u32 = 0,
  n10: u32 = 0,
  n11: u32 = 0,
  n12: u32 = 0,
  n13: u32 = 0,
  n14: u32 = 0,
  n15: u32 = 0,
): u32 {
  let listPtr = ast_createNode(0xffff);
  if (n0 != 0) ast_appendChild(listPtr, n0);
  if (n1 != 0) ast_appendChild(listPtr, n1);
  if (n2 != 0) ast_appendChild(listPtr, n2);
  if (n3 != 0) ast_appendChild(listPtr, n3);
  if (n4 != 0) ast_appendChild(listPtr, n4);
  if (n5 != 0) ast_appendChild(listPtr, n5);
  if (n6 != 0) ast_appendChild(listPtr, n6);
  if (n7 != 0) ast_appendChild(listPtr, n7);
  if (n8 != 0) ast_appendChild(listPtr, n8);
  if (n9 != 0) ast_appendChild(listPtr, n9);
  if (n10 != 0) ast_appendChild(listPtr, n10);
  if (n11 != 0) ast_appendChild(listPtr, n11);
  if (n12 != 0) ast_appendChild(listPtr, n12);
  if (n13 != 0) ast_appendChild(listPtr, n13);
  if (n14 != 0) ast_appendChild(listPtr, n14);
  if (n15 != 0) ast_appendChild(listPtr, n15);
  return listPtr;
}

export function ast_insertSibling(targetPtr: u32, newSiblingPtr: u32): void {
  if (targetPtr == 0 || newSiblingPtr == 0) return;
  let oldNext = getNodeNextSibling(targetPtr);
  setNextSibling(targetPtr, newSiblingPtr);
  setNextSibling(newSiblingPtr, oldNext);
}

export function replaceNode(parentPtr: u32, oldChildPtr: u32, newChildPtr: u32): void {
  if (parentPtr == 0 || oldChildPtr == 0 || newChildPtr == 0) return;

  let current = getNodeFirstChild(parentPtr);
  if (current == oldChildPtr) {
    setFirstChild(parentPtr, newChildPtr);
    setNextSibling(newChildPtr, getNodeNextSibling(oldChildPtr));
    return;
  }

  while (current != 0) {
    let next = getNodeNextSibling(current);
    if (next == oldChildPtr) {
      setNextSibling(current, newChildPtr);
      setNextSibling(newChildPtr, getNodeNextSibling(oldChildPtr));
      return;
    }
    current = next;
  }
}

export function ast_removeNode(parentPtr: u32, childPtr: u32): void {
  if (parentPtr == 0 || childPtr == 0) return;

  let current = getNodeFirstChild(parentPtr);
  if (current == childPtr) {
    setFirstChild(parentPtr, getNodeNextSibling(childPtr));
    setNextSibling(childPtr, 0);
    return;
  }

  while (current != 0) {
    let next = getNodeNextSibling(current);
    if (next == childPtr) {
      setNextSibling(current, getNodeNextSibling(childPtr));
      setNextSibling(childPtr, 0);
      return;
    }
    current = next;
  }
}

export function cloneNode(nodeId: u32, deep: boolean): u32 {
  return cloneNodeInner(nodeId, deep, 0);
}

function cloneNodeInner(nodeId: u32, deep: boolean, depth: i32): u32 {
  if (nodeId == 0 || depth > 256) return 0;

  let type = getNodeType(nodeId);
  let padding = getNodePadding(nodeId);
  let byteLen = getNodeByteLength(nodeId);
  let envHash = getNodeEnvHash(nodeId);

  let newPtr = isLeafNode(nodeId)
    ? allocLeafNode(type, padding, byteLen, envHash, false, 0)
    : allocNode(type, padding, byteLen, envHash, false, getNodeStartState(nodeId));
  setNodeReductionLookahead(newPtr, getNodeReductionLookahead(nodeId));

  let structuralFlags =
    (getNodeFlags(nodeId) | FLAG_EXTRACTED) & ~(FLAG_GC_MARK | FLAG_LSP_VISITED | FLAG_LSP_TRAVERSED);
  setNodeFlags(newPtr, structuralFlags);

  let origin = ast_getProvenance(nodeId);
  setNodeProvenance(newPtr, origin != 0 ? origin : nodeId);

  let typeOverride = getNodeOverrideType(nodeId);
  if (typeOverride != OVERRIDE_NONE) {
    setNodeOverrideType(newPtr, typeOverride);
    if (typeOverride == OVERRIDE_STRING) setNodeOverrideString(newPtr, getNodeOverrideString(nodeId));
    else if (typeOverride == OVERRIDE_FLOAT) setNodeOverrideFloat(newPtr, getNodeOverrideFloat(nodeId));
    else if (typeOverride == OVERRIDE_INT) setNodeOverrideInt(newPtr, getNodeOverrideInt(nodeId));
    else if (typeOverride == OVERRIDE_TENSOR) setNodeTensorHandle(newPtr, getNodeTensorHandle(nodeId));
    else if (typeOverride == OVERRIDE_NODEREF) setNodeOverrideRef(newPtr, getNodeOverrideRef(nodeId));
  }

  let currentFlags = getNodeSideFlags(nodeId);
  if (currentFlags != 0) {
    setNodeSideFlags(newPtr, currentFlags);
  }

  if (deep) {
    let child = getNodeFirstChild(nodeId);
    let prevNewChild: u32 = 0;
    let siblingCount = 0;
    while (child != 0 && siblingCount++ < 200000) {
      let newChild = cloneNodeInner(child, true, depth + 1);
      if (prevNewChild == 0) {
        setFirstChild(newPtr, newChild);
      } else {
        setNextSibling(prevNewChild, newChild);
      }
      prevNewChild = newChild;
      child = getNodeNextSibling(child);
    }
  }

  return newPtr;
}
