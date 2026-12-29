// SPDX-License-Identifier: AGPL-3.0-or-later
// Virtual DOM diffing, keyed list reconciliation, and conditional rendering (`@modelscript/std/ui/reconcile`).
import { HashMap } from "@modelscript/std/coll/hash-map";
import { Vector } from "@modelscript/std/coll/vector";
import { String } from "@modelscript/std/text/string";
import { DomPatchBuffer } from "./dom-patch";
import { MsxChild, MsxProp, VNode, VNodeKind, msxFragment } from "./vnode";

export struct KeyedItem {
  key: String;
  node: VNode;
}

function countNodeIds(node: VNode): i32 {
  if (node.kind == VNodeKind.Fragment) {
    let total: i32 = 0;
    let ch: MsxChild? = node.children;
    while (ch != null) {
      total += countNodeIds(ch.node);
      ch = ch.next;
    }
    return total;
  }
  if (node.kind == VNodeKind.Text) {
    return 1;
  }
  let total: i32 = 1;
  let ch: MsxChild? = node.children;
  while (ch != null) {
    total += countNodeIds(ch.node);
    ch = ch.next;
  }
  return total;
}

function mountSubtree(
  patch: DomPatchBuffer,
  node: VNode,
  parentId: i32,
  nextId: i32
): i32 {
  if (node.kind == VNodeKind.Fragment) {
    let curId = nextId;
    let ch: MsxChild? = node.children;
    while (ch != null) {
      curId = mountSubtree(patch, ch.node, parentId, curId);
      ch = ch.next;
    }
    return curId;
  }
  let myId = nextId;
  let curId = nextId + 1;
  if (node.kind == VNodeKind.Text) {
    patch.createText(myId, node.text);
    patch.appendChild(parentId, myId);
    return curId;
  }
  patch.createElement(myId, node.tag);
  let prop: MsxProp? = node.props;
  while (prop != null) {
    patch.setAttr(myId, prop.key, prop.value);
    prop = prop.next;
  }
  patch.appendChild(parentId, myId);
  let ch: MsxChild? = node.children;
  while (ch != null) {
    curId = mountSubtree(patch, ch.node, myId, curId);
    ch = ch.next;
  }
  return curId;
}

function removeSubtree(node: VNode, startId: i32, patch: DomPatchBuffer): i32 {
  if (node.kind == VNodeKind.Fragment) {
    let curId = startId;
    let ch: MsxChild? = node.children;
    while (ch != null) {
      curId = removeSubtree(ch.node, curId, patch);
      ch = ch.next;
    }
    return curId;
  }
  patch.removeNode(startId);
  return startId + countNodeIds(node);
}

function appendSubtreeRoots(
  node: VNode,
  startId: i32,
  parentId: i32,
  patch: DomPatchBuffer
): i32 {
  if (node.kind == VNodeKind.Fragment) {
    let curId = startId;
    let ch: MsxChild? = node.children;
    while (ch != null) {
      curId = appendSubtreeRoots(ch.node, curId, parentId, patch);
      ch = ch.next;
    }
    return curId;
  }
  patch.appendChild(parentId, startId);
  return startId + countNodeIds(node);
}

function findProp(props: MsxProp?, key: String): MsxProp? {
  let cur = props;
  while (cur != null) {
    if (cur.key == key) {
      return cur;
    }
    cur = cur.next;
  }
  return null;
}

function diffProps(
  nodeId: i32,
  oldProps: MsxProp?,
  newProps: MsxProp?,
  patch: DomPatchBuffer
): void {
  // Remove attributes that no longer exist on the new node.
  let op: MsxProp? = oldProps;
  while (op != null) {
    if (findProp(newProps, op.key) == null) {
      patch.removeAttr(nodeId, op.key);
    }
    op = op.next;
  }
  // Set attributes that were added or changed value.
  let np: MsxProp? = newProps;
  while (np != null) {
    let existing = findProp(oldProps, np.key);
    if (existing == null || existing.value != np.value) {
      patch.setAttr(nodeId, np.key, np.value);
    }
    np = np.next;
  }
}

function diffChildren(
  oldChildren: MsxChild?,
  newChildren: MsxChild?,
  parentId: i32,
  firstOldId: i32,
  nextFreeId: i32,
  patch: DomPatchBuffer
): i32 {
  let oldCh = oldChildren;
  let newCh = newChildren;
  let curOldId = firstOldId;
  let curFreeId = nextFreeId;

  while (oldCh != null && newCh != null) {
    let oldSpan = countNodeIds(oldCh.node);
    curFreeId = diffVNodeWithParent(
      oldCh.node,
      newCh.node,
      curOldId,
      parentId,
      curFreeId,
      patch
    );
    curOldId += oldSpan;
    oldCh = oldCh.next;
    newCh = newCh.next;
  }

  // Mount any extra new children with fresh IDs > parentId.
  while (newCh != null) {
    curFreeId = mountSubtree(patch, newCh.node, parentId, curFreeId);
    newCh = newCh.next;
  }

  // Remove any extra old children.
  while (oldCh != null) {
    curOldId = removeSubtree(oldCh.node, curOldId, patch);
    oldCh = oldCh.next;
  }

  return curFreeId;
}

function diffVNodeWithParent(
  oldNode: VNode,
  newNode: VNode,
  nodeId: i32,
  parentId: i32,
  nextFreeId: i32,
  patch: DomPatchBuffer
): i32 {
  let minFree = nodeId + countNodeIds(oldNode);
  let curFreeId = nextFreeId if nextFreeId > minFree else minFree;

  // Different kind or different element tag: replace cleanly.
  if (oldNode.kind != newNode.kind) {
    removeSubtree(oldNode, nodeId, patch);
    return mountSubtree(patch, newNode, parentId, curFreeId);
  }

  if (oldNode.kind == VNodeKind.Text) {
    if (oldNode.text != newNode.text) {
      patch.setText(nodeId, newNode.text);
    }
    return curFreeId;
  }

  if (oldNode.kind == VNodeKind.Fragment) {
    return diffChildren(
      oldNode.children,
      newNode.children,
      parentId,
      nodeId,
      curFreeId,
      patch
    );
  }

  // Element vs Element
  if (oldNode.tag != newNode.tag) {
    removeSubtree(oldNode, nodeId, patch);
    return mountSubtree(patch, newNode, parentId, curFreeId);
  }

  diffProps(nodeId, oldNode.props, newNode.props, patch);
  return diffChildren(
    oldNode.children,
    newNode.children,
    nodeId,
    nodeId + 1,
    curFreeId,
    patch
  );
}

// Diffs `oldNode` (mounted at `nodeId`) against `newNode`, emitting minimal ops into `patch`.
// Returns the next free node ID strictly after any existing or newly allocated nodes.
export function diffVNode(
  oldNode: VNode,
  newNode: VNode,
  nodeId: i32,
  patch: DomPatchBuffer
): i32 {
  let parentId: i32 = (nodeId - 1) if nodeId > 0 else 0;
  let nextFreeId: i32 = nodeId + countNodeIds(oldNode);
  return diffVNodeWithParent(oldNode, newNode, nodeId, parentId, nextFreeId, patch);
}

// Reconciles a keyed list of VNodes mounted under `parentId` (old IDs start at `parentId + 1`).
// Reuses matching keys, diffs moved/updated items, removes deleted keys, and mounts new keys.
// Returns the next free node ID.
export function reconcileKeyedList(
  oldItems: Vector<KeyedItem>,
  newItems: Vector<KeyedItem>,
  parentId: i32,
  patch: DomPatchBuffer
): i32 {
  let oldIndexByKey = new HashMap<String, i32>(oldItems.len + 8);
  let oldNodeIds = new Vector<i32>(oldItems.len + 4);
  let curId: i32 = parentId + 1;

  let i: isize = 0;
  while (i < oldItems.len) {
    let item = oldItems.getUnchecked(i);
    oldIndexByKey.put(item.key, i as i32);
    oldNodeIds.push(curId);
    curId += countNodeIds(item.node);
    i += 1;
  }

  let nextFreeId = curId;
  let newKeys = new HashMap<String, bool>(newItems.len + 8);
  let j: isize = 0;
  while (j < newItems.len) {
    let item = newItems.getUnchecked(j);
    newKeys.put(item.key, true);
    j += 1;
  }

  // Step 1: Remove deleted keys.
  i = 0;
  while (i < oldItems.len) {
    let item = oldItems.getUnchecked(i);
    if (!newKeys.contains(item.key)) {
      removeSubtree(item.node, oldNodeIds.getUnchecked(i), patch);
    }
    i += 1;
  }

  // Step 2: Diff matching keys, reorder moved items via `appendChild`, and mount new keys.
  let prevOldIdx: i32 = -1;
  let moved = false;

  j = 0;
  while (j < newItems.len) {
    let newItem = newItems.getUnchecked(j);
    if (oldIndexByKey.contains(newItem.key)) {
      let oldIdx = oldIndexByKey.getOr(newItem.key, -1);
      let oldItem = oldItems.getUnchecked(oldIdx as isize);
      let oldId = oldNodeIds.getUnchecked(oldIdx as isize);

      let wasReplaced =
        oldItem.node.kind != newItem.node.kind ||
        (oldItem.node.kind == VNodeKind.Element && oldItem.node.tag != newItem.node.tag);
      let prevFree = nextFreeId;
      nextFreeId = diffVNodeWithParent(
        oldItem.node,
        newItem.node,
        oldId,
        parentId,
        nextFreeId,
        patch
      );

      if (wasReplaced) {
        // Replacement subtree was already appended at the end of parentId.
        let _ = prevFree;
        moved = true;
      } else if (moved || oldIdx < prevOldIdx) {
        moved = true;
        appendSubtreeRoots(newItem.node, oldId, parentId, patch);
      }

      if (oldIdx > prevOldIdx) {
        prevOldIdx = oldIdx;
      }
    } else {
      nextFreeId = mountSubtree(patch, newItem.node, parentId, nextFreeId);
      moved = true;
    }
    j += 1;
  }

  return nextFreeId;
}

// Conditional rendering helper: returns an empty fragment when `cond` is `false`.
export function showWhen(cond: bool, render: () => VNode): VNode {
  if (cond) {
    return render();
  }
  return msxFragment(null);
}
