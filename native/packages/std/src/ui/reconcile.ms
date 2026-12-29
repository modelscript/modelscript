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

function emitMountProp(patch: DomPatchBuffer, nodeId: i32, prop: MsxProp): void {
  if (prop.handlerId > 0) {
    patch.bindEvent(nodeId, prop.key, prop.handlerId);
  } else if (prop.isProp) {
    patch.setProp(nodeId, prop.key, prop.value);
  } else {
    patch.setAttr(nodeId, prop.key, prop.value);
  }
}

function mountSubtreeWithAnchor(
  patch: DomPatchBuffer,
  node: VNode,
  parentId: i32,
  nextId: i32,
  anchorNodeId: i32
): i32 {
  if (node.kind == VNodeKind.Fragment) {
    let curId = nextId;
    let ch: MsxChild? = node.children;
    while (ch != null) {
      curId = mountSubtreeWithAnchor(patch, ch.node, parentId, curId, anchorNodeId);
      ch = ch.next;
    }
    return curId;
  }
  let myId = nextId;
  let curId = nextId + 1;
  if (node.kind == VNodeKind.Text) {
    patch.createText(myId, node.text);
    if (anchorNodeId >= 0) {
      patch.insertBefore(parentId, myId, anchorNodeId);
    } else {
      patch.appendChild(parentId, myId);
    }
    return curId;
  }
  if (node.kind == VNodeKind.Portal) {
    patch.mountPortal(myId, node.tag);
    let ch: MsxChild? = node.children;
    while (ch != null) {
      curId = mountSubtreeWithAnchor(patch, ch.node, myId, curId, -1);
      ch = ch.next;
    }
    return curId;
  }
  patch.createElement(myId, node.tag);
  let prop: MsxProp? = node.props;
  while (prop != null) {
    emitMountProp(patch, myId, prop);
    prop = prop.next;
  }
  if (anchorNodeId >= 0) {
    patch.insertBefore(parentId, myId, anchorNodeId);
  } else {
    patch.appendChild(parentId, myId);
  }
  let ch: MsxChild? = node.children;
  while (ch != null) {
    curId = mountSubtreeWithAnchor(patch, ch.node, myId, curId, -1);
    ch = ch.next;
  }
  return curId;
}

function mountSubtree(
  patch: DomPatchBuffer,
  node: VNode,
  parentId: i32,
  nextId: i32
): i32 {
  return mountSubtreeWithAnchor(patch, node, parentId, nextId, -1);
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
  if (node.kind == VNodeKind.Portal) {
    let curId = startId + 1;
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

function firstNodeIdOf(node: VNode, startId: i32): i32 {
  if (node.kind == VNodeKind.Fragment) {
    let curId = startId;
    let ch: MsxChild? = node.children;
    while (ch != null) {
      let found = firstNodeIdOf(ch.node, curId);
      if (found >= 0) {
        return found;
      }
      curId += countNodeIds(ch.node);
      ch = ch.next;
    }
    return -1;
  }
  if (node.kind == VNodeKind.Portal) {
    return -1;
  }
  return startId;
}

function moveSubtreeBefore(
  node: VNode,
  startId: i32,
  parentId: i32,
  anchorNodeId: i32,
  patch: DomPatchBuffer
): i32 {
  if (node.kind == VNodeKind.Fragment) {
    let curId = startId;
    let ch: MsxChild? = node.children;
    while (ch != null) {
      curId = moveSubtreeBefore(ch.node, curId, parentId, anchorNodeId, patch);
      ch = ch.next;
    }
    return curId;
  }
  if (node.kind == VNodeKind.Portal) {
    return startId + countNodeIds(node);
  }
  if (anchorNodeId >= 0) {
    patch.insertBefore(parentId, startId, anchorNodeId);
  } else {
    patch.appendChild(parentId, startId);
  }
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
    if (op.handlerId == 0 && findProp(newProps, op.key) == null) {
      patch.removeAttr(nodeId, op.key);
    }
    op = op.next;
  }
  // Set attributes, live DOM properties, or event handlers that were added or changed.
  let np: MsxProp? = newProps;
  while (np != null) {
    let existing = findProp(oldProps, np.key);
    if (np.handlerId > 0) {
      if (existing == null || existing.handlerId != np.handlerId) {
        patch.bindEvent(nodeId, np.key, np.handlerId);
      }
    } else if (np.isProp) {
      if (existing == null || !existing.isProp || existing.value != np.value) {
        patch.setProp(nodeId, np.key, np.value);
      }
    } else {
      if (existing == null || existing.handlerId > 0 || existing.isProp || existing.value != np.value) {
        patch.setAttr(nodeId, np.key, np.value);
      }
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

  if (oldNode.kind == VNodeKind.Portal) {
    if (oldNode.tag != newNode.tag) {
      removeSubtree(oldNode, nodeId, patch);
      return mountSubtree(patch, newNode, parentId, curFreeId);
    }
    return diffChildren(
      oldNode.children,
      newNode.children,
      nodeId,
      nodeId + 1,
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

// Computes an O(n log n) patience-sorting Longest Increasing Subsequence mask over `seq[0..n)`.
// Entries with value < 0 are ignored and marked `false` in the returned mask.
function computeLisMask(seq: Vector<i32>): Vector<bool> {
  let n = seq.len;
  let inLis = new Vector<bool>(n + 1);
  let tails = new Vector<i32>(n + 1);
  let prev = new Vector<i32>(n + 1);

  let i: isize = 0;
  while (i < n) {
    inLis.push(false);
    prev.push(-1);
    i += 1;
  }

  i = 0;
  while (i < n) {
    let val = seq.getUnchecked(i);
    if (val >= 0) {
      let lo: isize = 0;
      let hi: isize = tails.len;
      while (lo < hi) {
        let mid = lo + (hi - lo) / 2;
        let midIdx = tails.getUnchecked(mid) as isize;
        if (seq.getUnchecked(midIdx) < val) {
          lo = mid + 1;
        } else {
          hi = mid;
        }
      }
      if (lo > 0) {
        prev.setUnchecked(i, tails.getUnchecked(lo - 1));
      }
      if (lo == tails.len) {
        tails.push(i as i32);
      } else {
        tails.setUnchecked(lo, i as i32);
      }
    }
    i += 1;
  }

  if (tails.len > 0) {
    let cur = tails.getUnchecked(tails.len - 1);
    while (cur >= 0) {
      inLis.setUnchecked(cur as isize, true);
      cur = prev.getUnchecked(cur as isize);
    }
  }

  return inLis;
}

// Reconciles a keyed list of VNodes mounted under `parentId` (old IDs start at `parentId + 1`).
// Uses O(n log n) LIS to keep stationary items unmoved, diffs matching keys, removes deleted keys,
// inserts new keys via `OP_INSERT_BEFORE`, and returns the next free node ID.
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

  // Step 2: Diff matching keys and record surviving old indices for LIS.
  let newLen = newItems.len;
  let matchedOldIdx = new Vector<i32>(newLen + 4);
  let itemStartIds = new Vector<i32>(newLen + 4);
  let itemReplaced = new Vector<bool>(newLen + 4);
  let lisSeq = new Vector<i32>(newLen + 4);

  j = 0;
  while (j < newLen) {
    let newItem = newItems.getUnchecked(j);
    if (oldIndexByKey.contains(newItem.key)) {
      let oldIdx = oldIndexByKey.getOr(newItem.key, -1);
      let oldItem = oldItems.getUnchecked(oldIdx as isize);
      let oldId = oldNodeIds.getUnchecked(oldIdx as isize);

      let wasReplaced =
        oldItem.node.kind != newItem.node.kind ||
        ((oldItem.node.kind == VNodeKind.Element || oldItem.node.kind == VNodeKind.Portal) &&
          oldItem.node.tag != newItem.node.tag);
      let prevFree = nextFreeId;
      nextFreeId = diffVNodeWithParent(
        oldItem.node,
        newItem.node,
        oldId,
        parentId,
        nextFreeId,
        patch
      );

      matchedOldIdx.push(oldIdx);
      itemStartIds.push(prevFree if wasReplaced else oldId);
      itemReplaced.push(wasReplaced);
      lisSeq.push(-1 if wasReplaced else oldIdx);
    } else {
      matchedOldIdx.push(-1);
      itemStartIds.push(-1);
      itemReplaced.push(false);
      lisSeq.push(-1);
    }
    j += 1;
  }

  // Step 3: Compute LIS mask of surviving, non-replaced old indices.
  let inLis = computeLisMask(lisSeq);

  // Step 4: Walk backwards, mounting new keys and moving only non-LIS items.
  let anchorNodeId: i32 = -1;
  j = newLen - 1;
  while (j >= 0) {
    let newItem = newItems.getUnchecked(j);
    let oldIdx = matchedOldIdx.getUnchecked(j);
    let startId: i32 = itemStartIds.getUnchecked(j);

    if (oldIdx < 0) {
      startId = nextFreeId;
      nextFreeId = mountSubtreeWithAnchor(patch, newItem.node, parentId, nextFreeId, anchorNodeId);
    } else if (itemReplaced.getUnchecked(j) || !inLis.getUnchecked(j)) {
      moveSubtreeBefore(newItem.node, startId, parentId, anchorNodeId, patch);
    }

    let firstRoot = firstNodeIdOf(newItem.node, startId);
    if (firstRoot >= 0) {
      anchorNodeId = firstRoot;
    }
    j -= 1;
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
