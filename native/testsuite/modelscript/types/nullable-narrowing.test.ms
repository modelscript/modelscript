// SPDX-License-Identifier: AGPL-3.0-or-later
// Tests T?, null, flow-sensitive narrowing (if/else, early return, &&, ||, ternary), ??, and ?..
import { alloc, arenaInit } from "@modelscript/std/mem/arena";

class ChainNode {
  val: i32;
  next: ChainNode?;

  constructor(val: i32, next: ChainNode?) {
    this.val = val;
    this.next = next;
  }

  getVal(): i32 {
    return this.val;
  }

  bumpGlobal(ptr: i32*): void {
    unsafe {
      ptr[0] = ptr[0] + this.val;
    }
  }
}

function readVal(n: ChainNode?): i32 {
  if (n != null) {
    return n.val;
  }
  return -1;
}

function readEarlyExit(n: ChainNode?): i32 {
  if (n == null) {
    return -2;
  }
  // `n` is narrowed to non-nullable ChainNode here
  return n.getVal();
}

export function test_flow_narrowing_and_operators(): i32 {
  arenaInit(4);
  let tail = new ChainNode(0, null);
  let head = new ChainNode(42, tail);
  let empty: ChainNode? = null;
  let maybe: ChainNode? = head;

  if (readVal(empty) != -1) return 1;
  if (readVal(maybe) != 42) return 2;
  if (readEarlyExit(empty) != -2) return 3;
  if (readEarlyExit(head) != 42) return 4;

  // Short-circuit narrowing with && and ||
  if (maybe != null && maybe.val == 42) {
    // ok
  } else {
    return 5;
  }
  if (empty == null || empty.val == 99) {
    // ok
  } else {
    return 6;
  }

  // Ternary narrowing
  let tVal = maybe.getVal() if maybe != null else -5;
  if (tVal != 42) return 7;
  let eVal = empty.getVal() if empty != null else -5;
  if (eVal != -5) return 8;

  // `??` and `?.` including primitive 0 value preservation (`tail.val == 0`)
  if ((tail?.val ?? 99) != 0) return 9;
  if ((empty?.val ?? 99) != 99) return 10;
  if ((maybe?.next?.val ?? 99) != 0) return 11;
  if ((empty?.next?.val ?? 77) != 77) return 12;

  unsafe {
    let hitPtr = alloc(4) as i32*;
    hitPtr[0] = 0;
    empty?.bumpGlobal(hitPtr);
    maybe?.bumpGlobal(hitPtr);
    if (hitPtr[0] != 42) return 13;
  }

  // Coalesce to non-nullable reference
  let resolved = empty ?? head;
  if (resolved.val != 42) return 14;
  return 0;
}

class TreeNode {
  val: i32;
  left: TreeNode?;

  constructor(val: i32, left: TreeNode?) {
    this.val = val;
    this.left = left;
  }
}

export function test_ptr_opt_combinations(): i32 {
  arenaInit(4);

  // T?* : pointer to nullable primitive (i32?*) — tagged `{ hasVal: bool, val: i32 }` is 8B each
  unsafe {
    let intOptBuf = alloc(16) as i32?*;
    intOptBuf[0] = null;
    intOptBuf[1] = 77;
    let s0: i32? = intOptBuf[0];
    let s1: i32? = intOptBuf[1];
    if (s0 != null) return 1;
    if (s1 == null) return 2;
    if (s1 != 77) return 3;
  }

  // T?* : pointer to nullable class reference (ChainNode?*)
  let head = new ChainNode(42, null);
  unsafe {
    let nodeOptBuf = alloc(8) as ChainNode?*;
    nodeOptBuf[0] = null;
    nodeOptBuf[1] = head;
    let c0: ChainNode? = nodeOptBuf[0];
    let c1: ChainNode? = nodeOptBuf[1];
    if (c0 != null) return 4;
    if (c1 == null) return 5;
    if (c1.val != 42) return 6;
  }

  // T*? : nullable pointer to non-nullable primitive (i32*?)
  let pOpt: i32*? = null;
  if (pOpt != null) return 7;
  unsafe {
    let raw = alloc(4) as i32*;
    raw[0] = 123;
    pOpt = raw;
  }
  if (pOpt != null) {
    unsafe {
      if (pOpt[0] != 123) return 8;
    }
  } else {
    return 9;
  }
  if (pOpt == null) return 10;
  unsafe {
    if (pOpt[0] != 123) return 11;
  }

  return 0;
}

export function test_member_chain_narrowing(): i32 {
  arenaInit(4);
  let leaf = new TreeNode(5, null);
  let mid = new TreeNode(10, leaf);
  let root = new TreeNode(20, mid);

  // Basic member-chain narrowing: if (n.left != null) n.left.val
  if (root.left != null) {
    if (root.left.val != 10) return 1;
    if (root.left.left != null) {
      if (root.left.left.val != 5) return 2;
    } else {
      return 3;
    }
  } else {
    return 4;
  }

  // Short-circuit && and || on member chains
  if (root.left != null && root.left.val > 0) {
    // ok
  } else {
    return 5;
  }
  if (leaf.left == null || leaf.left.val == 99) {
    // ok
  } else {
    return 6;
  }

  // Else-branch narrowing on member chain
  if (root.left == null) {
    return 7;
  } else {
    if (root.left.val != 10) return 8;
  }

  // While-loop narrowing with reassignment and invalidation: while (holder.left != null)
  let holder = new TreeNode(0, root);
  let sum = 0;
  while (holder.left != null) {
    sum += holder.left.val;
    holder.left = holder.left.left;
  }
  if (sum != 35) return 9;
  if (holder.left != null) return 10;

  // Branch snapshot/restore and invalidation across if/else
  let box = new TreeNode(1, new TreeNode(11, null));
  if (box.left != null) {
    if (box.left.val != 11) return 11;
    if (sum < 0) {
      box.left = null;
    } else {
      // `box.left` remains narrowed in `else` branch
      if (box.left.val != 11) return 12;
    }
    // `box.left` invalidated in `then` branch (which fell through) -> must still work with null check
    box.left = null;
  }
  if (box.left != null) return 13;

  return 0;
}

export function test_compound_ptr_opt_combinations(): i32 {
  arenaInit(4);

  // i32?** : pointer to pointer to nullable i32 (interned compound type) — tagged 8B each
  unsafe {
    let slot = alloc(16) as i32?*;
    slot[0] = null;
    slot[1] = 55;
    let pp = alloc(8) as i32?**;
    pp[0] = slot;
    let inner: i32?* = pp[0];
    let v0: i32? = inner[0];
    let v1: i32? = inner[1];
    if (v0 != null) return 1;
    if (v1 == null) return 2;
    if (v1 != 55) return 3;
    if (pp[0][0] != null) return 4;
    if (pp[0][1] != 55) return 5;

    // ChainNode?** : pointer to pointer to nullable class reference
    let node = new ChainNode(88, null);
    let nodeSlot = alloc(8) as ChainNode?*;
    nodeSlot[0] = null;
    nodeSlot[1] = node;
    let npp = alloc(8) as ChainNode?**;
    npp[0] = nodeSlot;
    let nInner: ChainNode?* = npp[0];
    let n0: ChainNode? = nInner[0];
    let n1: ChainNode? = nInner[1];
    if (n0 != null) return 6;
    if (n1 == null) return 7;
    if (n1.val != 88) return 8;

    // i32?**? : nullable compound pointer
    let ppOpt: i32?**? = null;
    if (ppOpt != null) return 9;
    ppOpt = pp;
    if (ppOpt == null) return 10;
    if (ppOpt[0][1] != 55) return 11;
  }

  return 0;
}
