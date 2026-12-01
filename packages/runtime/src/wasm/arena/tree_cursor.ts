// SPDX-License-Identifier: AGPL-3.0-or-later

import { getNodeByteLength, getNodeFirstChild, getNodeNextSibling, getNodePadding } from "./arena_accessors";
import { atomicChunkAlloc } from "./node_types";

export const TREE_CURSOR_MAX_DEPTH: i32 = 128;
export const TREE_CURSOR_SIZE: u32 = 1040;

@unmanaged
export class TreeCursor {
  root: u32;
  depth: i32;

  @inline static at(ptr: usize): TreeCursor {
    return changetype<TreeCursor>(ptr);
  }

  @inline getNode(d: i32): u32 {
    return load<u32>(changetype<usize>(this) + 8 + (d << 2));
  }

  @inline setNode(d: i32, val: u32): void {
    store<u32>(changetype<usize>(this) + 8 + (d << 2), val);
  }

  @inline getContentStart(d: i32): u32 {
    return load<u32>(changetype<usize>(this) + 520 + (d << 2));
  }

  @inline setContentStart(d: i32, val: u32): void {
    store<u32>(changetype<usize>(this) + 520 + (d << 2), val);
  }

  @inline reset(rootPtr: u32): void {
    this.root = rootPtr;
    if (rootPtr != 0) {
      this.depth = 0;
      this.setNode(0, rootPtr);
      this.setContentStart(0, getNodePadding(rootPtr));
    } else {
      this.depth = -1;
    }
  }

  @inline currentNode(): u32 {
    let d = this.depth;
    if (d < 0) return 0;
    return this.getNode(d);
  }

  @inline currentOffset(): u32 {
    let d = this.depth;
    if (d < 0) return 0;
    return this.getContentStart(d);
  }

  @inline gotoFirstChild(): boolean {
    let d = this.depth;
    if (d < 0 || d >= TREE_CURSOR_MAX_DEPTH - 1) return false;

    let cPtr = this.getNode(d);
    let child = getNodeFirstChild(cPtr);
    if (child == 0) return false;

    let parentContentStart = this.getContentStart(d);
    d++;
    this.depth = d;
    this.setNode(d, child);
    this.setContentStart(d, parentContentStart);
    return true;
  }

  @inline gotoNextSibling(): boolean {
    let d = this.depth;
    if (d < 0) return false;

    let cPtr = this.getNode(d);
    let sibling = getNodeNextSibling(cPtr);
    if (sibling == 0) return false;

    let contentStart = this.getContentStart(d);
    let prevContentEnd = contentStart + getNodeByteLength(cPtr);
    let siblingContentStart = prevContentEnd + getNodePadding(sibling);

    this.setNode(d, sibling);
    this.setContentStart(d, siblingContentStart);
    return true;
  }

  @inline gotoParent(): boolean {
    if (this.depth <= 0) return false;
    this.depth--;
    return true;
  }
}

let treeCursorFreeHead: usize = 0;

export function treeCursorAlloc(): usize {
  let ptr = treeCursorFreeHead;
  if (ptr != 0) {
    treeCursorFreeHead = load<usize>(ptr);
  } else {
    ptr = atomicChunkAlloc(TREE_CURSOR_SIZE);
  }
  treeCursorReset(ptr, 0);
  return ptr;
}

export function treeCursorFree(cursorPtr: usize): void {
  if (cursorPtr == 0) return;
  store<usize>(cursorPtr, treeCursorFreeHead);
  treeCursorFreeHead = cursorPtr;
}

export function treeCursorReset(cursorPtr: usize, rootPtr: u32): void {
  TreeCursor.at(cursorPtr).reset(rootPtr);
}

@inline
export function treeCursorCurrentNode(cursorPtr: usize): u32 {
  return TreeCursor.at(cursorPtr).currentNode();
}

@inline
export function treeCursorCurrentOffset(cursorPtr: usize): u32 {
  return TreeCursor.at(cursorPtr).currentOffset();
}

@inline
export function treeCursorDepth(cursorPtr: usize): i32 {
  return TreeCursor.at(cursorPtr).depth;
}

export function treeCursorGotoFirstChild(cursorPtr: usize): boolean {
  return TreeCursor.at(cursorPtr).gotoFirstChild();
}

export function treeCursorGotoNextSibling(cursorPtr: usize): boolean {
  return TreeCursor.at(cursorPtr).gotoNextSibling();
}

export function treeCursorGotoParent(cursorPtr: usize): boolean {
  return TreeCursor.at(cursorPtr).gotoParent();
}

@inline
export function treeCursorNodeAtDepth(cursorPtr: usize, depth: i32): u32 {
  return TreeCursor.at(cursorPtr).getNode(depth);
}

@inline
export function treeCursorOffsetAtDepth(cursorPtr: usize, depth: i32): u32 {
  return TreeCursor.at(cursorPtr).getContentStart(depth);
}
