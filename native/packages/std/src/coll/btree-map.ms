// SPDX-License-Identifier: AGPL-3.0-or-later
// Ordered cache-friendly B-tree map (`BTreeMap<K, V>`) with branching factor `ORDER = 8`
// (minimum degree `T = 4`, up to 7 keys and 8 children per node).
// Key type `K` must provide `compare(other: K): i32` (`i32`, `i64`, `u64`, `usize`,
// `String`, `Duration`, `DateTime`, or any user type implementing `Ord<K>`).
import { Closeable } from "@modelscript/std/core/closeable";
import { alloc } from "@modelscript/std/mem/arena";
import { Allocator } from "@modelscript/std/mem/allocator";
import { Heap } from "@modelscript/std/mem/heap";

export const BTREE_ORDER: isize = 8;
const MIN_DEGREE: isize = 4; // ORDER / 2
const MAX_KEYS: isize = 7;   // 2 * MIN_DEGREE - 1
const MAX_CHILDREN: isize = 8; // 2 * MIN_DEGREE

// Statically verified maximum key count per node for a B-tree of branching factor `order`.
export function btreeMaxKeys(order: isize): isize {
  require order >= 2;
  ensure result == order - 1 && result >= 1;
  return order - 1;
}

// Statically verified child pointer count for an internal B-tree node with `keyCount` keys.
export function btreeChildCount(keyCount: isize): isize {
  require keyCount >= 0;
  ensure result == keyCount + 1;
  return keyCount + 1;
}

export extend i64 {
  compare(other: i64): i32 {
    if (this < other) return -1;
    if (this > other) return 1;
    return 0;
  }
}

export extend i32 {
  compare(other: i32): i32 {
    if (this < other) return -1;
    if (this > other) return 1;
    return 0;
  }
}

export extend u64 {
  compare(other: u64): i32 {
    if (this < other) return -1;
    if (this > other) return 1;
    return 0;
  }
}

export extend usize {
  compare(other: usize): i32 {
    if (this < other) return -1;
    if (this > other) return 1;
    return 0;
  }
}

// Stage0 / bootstrap fallback: compilers supporting Track 2C type traits fold
// `comptimeIsRefType<T>()` to a boolean literal in `passes/monomorph.ms` before checking.
function comptimeIsRefType<T>(): bool {
  return false;
}

class BTreeNode<K, V> {
  keys: K*;
  values: V*;
  children: usize*;
  numKeys: isize;
  isLeaf: bool;

  constructor(isLeaf: bool) {
    this.keys = 0 as K*;
    this.values = 0 as V*;
    this.children = 0 as usize*;
    this.numKeys = 0;
    this.isLeaf = isLeaf;
  }

  child(idx: isize): BTreeNode<K, V> {
    unsafe {
      return this.children[idx] as BTreeNode<K, V>;
    }
  }

  setChild(idx: isize, node: BTreeNode<K, V>): void {
    unsafe {
      this.children[idx] = node as usize;
    }
  }
}

function allocBTreeNode<K, V>(isLeaf: bool, backingHeap: bool, customAlloc: Allocator?): BTreeNode<K, V> {
  let kSz: isize = (sizeof(usize) as isize) if comptimeIsRefType<K>() else (sizeof(K) as isize);
  let vSz: isize = (sizeof(usize) as isize) if comptimeIsRefType<V>() else (sizeof(V) as isize);
  let cSz: isize = sizeof(usize) as isize;
  if (customAlloc != null) {
    let n = new BTreeNode<K, V>(isLeaf);
    unsafe {
      n.keys = customAlloc.allocate((MAX_KEYS * kSz) as usize) as K*;
      n.values = customAlloc.allocate((MAX_KEYS * vSz) as usize) as V*;
      n.children = customAlloc.allocate((MAX_CHILDREN * cSz) as usize) as usize*;
    }
    return n;
  }
  if (backingHeap) {
    unsafe {
      let n = Heap.allocate(sizeof(BTreeNode<K, V>)) as BTreeNode<K, V>;
      n.keys = Heap.allocate((MAX_KEYS * kSz) as usize) as K*;
      n.values = Heap.allocate((MAX_KEYS * vSz) as usize) as V*;
      n.children = Heap.allocate((MAX_CHILDREN * cSz) as usize) as usize*;
      n.numKeys = 0;
      n.isLeaf = isLeaf;
      return n;
    }
  }
  let n = new BTreeNode<K, V>(isLeaf);
  unsafe {
    n.keys = alloc((MAX_KEYS * kSz) as usize) as K*;
    n.values = alloc((MAX_KEYS * vSz) as usize) as V*;
    n.children = alloc((MAX_CHILDREN * cSz) as usize) as usize*;
  }
  return n;
}

function freeBTreeNode<K, V>(node: BTreeNode<K, V>, backingHeap: bool, customAlloc: Allocator?): void {
  if (customAlloc != null) {
    if ((node.keys as usize) != 0) customAlloc.free(node.keys as usize);
    if ((node.values as usize) != 0) customAlloc.free(node.values as usize);
    if ((node.children as usize) != 0) customAlloc.free(node.children as usize);
    return;
  }
  if (backingHeap) {
    if ((node.keys as usize) != 0) Heap.deallocate(node.keys as usize);
    if ((node.values as usize) != 0) Heap.deallocate(node.values as usize);
    if ((node.children as usize) != 0) Heap.deallocate(node.children as usize);
    Heap.deallocate(node as usize);
  }
}

export class BTreeMap<K, V> implements Closeable {
  private root: BTreeNode<K, V>?;
  private count: isize;
  private backingHeap: bool;
  allocator: Allocator?;

  constructor() {
    this.root = null;
    this.count = 0;
    this.backingHeap = false;
    this.allocator = null;
  }

  // Construct a map whose header and B-tree nodes live on the TLSF `Heap` (0 arena bytes).
  // `free()` recursively reclaims every node and returns all blocks to TLSF free lists.
  static withHeap(): BTreeMap<K, V> {
    let m = new BTreeMap<K, V>();
    m.backingHeap = true;
    m.allocator = null;
    return m;
  }

  // Construct a map whose node arrays are allocated and freed via `allocator`.
  static withAllocator(allocator: Allocator): BTreeMap<K, V> {
    let m = new BTreeMap<K, V>();
    m.backingHeap = false;
    m.allocator = allocator;
    return m;
  }

  close(): void {
    this.free();
  }

  free(): void {
    this.clear();
  }

  len(): isize {
    ensure result >= 0;
    return this.count;
  }

  isEmpty(): bool {
    return this.count == 0;
  }

  private freeNodes(node: BTreeNode<K, V>): void {
    if (!node.isLeaf) {
      for (let i: isize = 0; i <= node.numKeys; i += 1) {
        this.freeNodes(node.child(i));
      }
    }
    freeBTreeNode<K, V>(node, this.backingHeap, this.allocator);
  }

  clear(): void {
    let r = this.root;
    if (r != null && (this.backingHeap || this.allocator != null)) {
      this.freeNodes(r);
    }
    this.root = null;
    this.count = 0;
  }

  private findIndex(node: BTreeNode<K, V>, key: K): isize {
    let lo: isize = 0;
    let hi: isize = node.numKeys;
    unsafe {
      while (lo < hi) {
        let mid = lo + ((hi - lo) >> 1);
        if (node.keys[mid].compare(key) < 0) {
          lo = mid + 1;
        } else {
          hi = mid;
        }
      }
    }
    return lo;
  }

  get(key: K): V? {
    let cur = this.root;
    while (cur != null) {
      let idx = this.findIndex(cur, key);
      unsafe {
        if (idx < cur.numKeys && cur.keys[idx].compare(key) == 0) {
          return cur.values[idx];
        }
      }
      if (cur.isLeaf) return null;
      cur = cur.child(idx);
    }
    return null;
  }

  contains(key: K): bool {
    let cur = this.root;
    while (cur != null) {
      let idx = this.findIndex(cur, key);
      unsafe {
        if (idx < cur.numKeys && cur.keys[idx].compare(key) == 0) {
          return true;
        }
      }
      if (cur.isLeaf) return false;
      cur = cur.child(idx);
    }
    return false;
  }

  minKey(): K? {
    let cur = this.root;
    if (this.count == 0 || cur == null) return null;
    while (!cur.isLeaf) {
      cur = cur.child(0);
    }
    unsafe {
      return cur.keys[0];
    }
  }

  maxKey(): K? {
    let cur = this.root;
    if (this.count == 0 || cur == null) return null;
    while (!cur.isLeaf) {
      cur = cur.child(cur.numKeys);
    }
    unsafe {
      return cur.keys[cur.numKeys - 1];
    }
  }

  // Splits full child `parent.child(idx)` (which has MAX_KEYS keys).
  private splitChild(parent: BTreeNode<K, V>, idx: isize): void {
    let full = parent.child(idx);
    let right = allocBTreeNode<K, V>(full.isLeaf, this.backingHeap, this.allocator);
    right.numKeys = MIN_DEGREE - 1;

    unsafe {
      for (let j: isize = 0; j < MIN_DEGREE - 1; j += 1) {
        right.keys[j] = full.keys[j + MIN_DEGREE];
        right.values[j] = full.values[j + MIN_DEGREE];
      }
      if (!full.isLeaf) {
        for (let j: isize = 0; j < MIN_DEGREE; j += 1) {
          right.children[j] = full.children[j + MIN_DEGREE];
        }
      }
      let midKey = full.keys[MIN_DEGREE - 1];
      let midVal = full.values[MIN_DEGREE - 1];
      full.numKeys = MIN_DEGREE - 1;

      let j = parent.numKeys;
      while (j >= idx + 1) {
        parent.children[j + 1] = parent.children[j];
        j -= 1;
      }
      parent.setChild(idx + 1, right);

      j = parent.numKeys - 1;
      while (j >= idx) {
        parent.keys[j + 1] = parent.keys[j];
        parent.values[j + 1] = parent.values[j];
        j -= 1;
      }
      parent.keys[idx] = midKey;
      parent.values[idx] = midVal;
    }
    parent.numKeys += 1;
  }

  // Updates an existing key in place without modifying tree structure; returns true if found.
  private updateExisting(key: K, val: V): bool {
    let cur = this.root;
    while (cur != null) {
      let idx = this.findIndex(cur, key);
      unsafe {
        if (idx < cur.numKeys && cur.keys[idx].compare(key) == 0) {
          cur.values[idx] = val;
          return true;
        }
      }
      if (cur.isLeaf) return false;
      cur = cur.child(idx);
    }
    return false;
  }

  private insertNonFull(node: BTreeNode<K, V>, key: K, val: V): void {
    let i = this.findIndex(node, key);
    unsafe {
      if (i < node.numKeys && node.keys[i].compare(key) == 0) {
        node.values[i] = val;
        return;
      }
      if (node.isLeaf) {
        let j = node.numKeys - 1;
        while (j >= i) {
          node.keys[j + 1] = node.keys[j];
          node.values[j + 1] = node.values[j];
          j -= 1;
        }
        node.keys[i] = key;
        node.values[i] = val;
        node.numKeys += 1;
        this.count += 1;
        return;
      }
    }
    let ch = node.child(i);
    if (ch.numKeys == MAX_KEYS) {
      this.splitChild(node, i);
      unsafe {
        let cmp = node.keys[i].compare(key);
        if (cmp == 0) {
          node.values[i] = val;
          return;
        }
        if (cmp < 0) {
          i += 1;
        }
      }
    }
    this.insertNonFull(node.child(i), key, val);
  }

  set(key: K, val: V): void {
    if (this.updateExisting(key, val)) {
      return;
    }
    let r = this.root;
    if (r == null) {
      let nr = allocBTreeNode<K, V>(true, this.backingHeap, this.allocator);
      this.root = nr;
      this.insertNonFull(nr, key, val);
      return;
    }
    if (r.numKeys == MAX_KEYS) {
      let newRoot = allocBTreeNode<K, V>(false, this.backingHeap, this.allocator);
      newRoot.setChild(0, r);
      this.splitChild(newRoot, 0);
      this.root = newRoot;
      this.insertNonFull(newRoot, key, val);
      return;
    }
    this.insertNonFull(r, key, val);
  }

  private borrowFromPrev(node: BTreeNode<K, V>, idx: isize): void {
    let ch = node.child(idx);
    let sib = node.child(idx - 1);

    unsafe {
      let i = ch.numKeys - 1;
      while (i >= 0) {
        ch.keys[i + 1] = ch.keys[i];
        ch.values[i + 1] = ch.values[i];
        i -= 1;
      }
      if (!ch.isLeaf) {
        i = ch.numKeys;
        while (i >= 0) {
          ch.children[i + 1] = ch.children[i];
          i -= 1;
        }
      }
      ch.keys[0] = node.keys[idx - 1];
      ch.values[0] = node.values[idx - 1];
      if (!ch.isLeaf) {
        ch.children[0] = sib.children[sib.numKeys];
      }
      node.keys[idx - 1] = sib.keys[sib.numKeys - 1];
      node.values[idx - 1] = sib.values[sib.numKeys - 1];
    }
    ch.numKeys += 1;
    sib.numKeys -= 1;
  }

  private borrowFromNext(node: BTreeNode<K, V>, idx: isize): void {
    let ch = node.child(idx);
    let sib = node.child(idx + 1);

    unsafe {
      ch.keys[ch.numKeys] = node.keys[idx];
      ch.values[ch.numKeys] = node.values[idx];
      if (!ch.isLeaf) {
        ch.children[ch.numKeys + 1] = sib.children[0];
      }
      node.keys[idx] = sib.keys[0];
      node.values[idx] = sib.values[0];

      for (let i: isize = 1; i < sib.numKeys; i += 1) {
        sib.keys[i - 1] = sib.keys[i];
        sib.values[i - 1] = sib.values[i];
      }
      if (!sib.isLeaf) {
        for (let i: isize = 1; i <= sib.numKeys; i += 1) {
          sib.children[i - 1] = sib.children[i];
        }
      }
    }
    ch.numKeys += 1;
    sib.numKeys -= 1;
  }

  private mergeChildren(node: BTreeNode<K, V>, idx: isize): void {
    let ch = node.child(idx);
    let sib = node.child(idx + 1);

    unsafe {
      ch.keys[MIN_DEGREE - 1] = node.keys[idx];
      ch.values[MIN_DEGREE - 1] = node.values[idx];

      for (let i: isize = 0; i < sib.numKeys; i += 1) {
        ch.keys[i + MIN_DEGREE] = sib.keys[i];
        ch.values[i + MIN_DEGREE] = sib.values[i];
      }
      if (!ch.isLeaf) {
        for (let i: isize = 0; i <= sib.numKeys; i += 1) {
          ch.children[i + MIN_DEGREE] = sib.children[i];
        }
      }
      ch.numKeys += sib.numKeys + 1;

      for (let i: isize = idx + 1; i < node.numKeys; i += 1) {
        node.keys[i - 1] = node.keys[i];
        node.values[i - 1] = node.values[i];
      }
      for (let i: isize = idx + 2; i <= node.numKeys; i += 1) {
        node.children[i - 1] = node.children[i];
      }
    }
    node.numKeys -= 1;
    freeBTreeNode<K, V>(sib, this.backingHeap, this.allocator);
  }

  private fillChild(node: BTreeNode<K, V>, idx: isize): void {
    if (idx != 0 && node.child(idx - 1).numKeys >= MIN_DEGREE) {
      this.borrowFromPrev(node, idx);
    } else if (idx != node.numKeys && node.child(idx + 1).numKeys >= MIN_DEGREE) {
      this.borrowFromNext(node, idx);
    } else if (idx != node.numKeys) {
      this.mergeChildren(node, idx);
    } else {
      this.mergeChildren(node, idx - 1);
    }
  }

  private removeFromNode(node: BTreeNode<K, V>, key: K): bool {
    let idx = this.findIndex(node, key);
    let matched = false;
    unsafe {
      matched = idx < node.numKeys && node.keys[idx].compare(key) == 0;
    }
    if (matched) {
      if (node.isLeaf) {
        unsafe {
          for (let i: isize = idx + 1; i < node.numKeys; i += 1) {
            node.keys[i - 1] = node.keys[i];
            node.values[i - 1] = node.values[i];
          }
        }
        node.numKeys -= 1;
        return true;
      }
      let left = node.child(idx);
      let right = node.child(idx + 1);
      if (left.numKeys >= MIN_DEGREE) {
        let pred = left;
        while (!pred.isLeaf) pred = pred.child(pred.numKeys);
        let pk: K;
        unsafe {
          pk = pred.keys[pred.numKeys - 1];
          let pv = pred.values[pred.numKeys - 1];
          node.keys[idx] = pk;
          node.values[idx] = pv;
        }
        return this.removeFromNode(left, pk);
      }
      if (right.numKeys >= MIN_DEGREE) {
        let succ = right;
        while (!succ.isLeaf) succ = succ.child(0);
        let sk: K;
        unsafe {
          sk = succ.keys[0];
          let sv = succ.values[0];
          node.keys[idx] = sk;
          node.values[idx] = sv;
        }
        return this.removeFromNode(right, sk);
      }
      this.mergeChildren(node, idx);
      return this.removeFromNode(left, key);
    }

    if (node.isLeaf) return false;
    let isLast = idx == node.numKeys;
    if (node.child(idx).numKeys < MIN_DEGREE) {
      this.fillChild(node, idx);
    }
    if (isLast && idx > node.numKeys) {
      return this.removeFromNode(node.child(idx - 1), key);
    }
    return this.removeFromNode(node.child(idx), key);
  }

  remove(key: K): bool {
    let r = this.root;
    if (this.count == 0 || r == null) return false;
    let removed = this.removeFromNode(r, key);
    if (r.numKeys == 0) {
      if (r.isLeaf) {
        freeBTreeNode<K, V>(r, this.backingHeap, this.allocator);
        this.root = null;
      } else {
        this.root = r.child(0);
        freeBTreeNode<K, V>(r, this.backingHeap, this.allocator);
      }
    }
    if (removed) {
      this.count -= 1;
    }
    return removed;
  }

  private forEachNode(node: BTreeNode<K, V>, fn: (K, V) => void): void rethrows {
    for (let i: isize = 0; i < node.numKeys; i += 1) {
      if (!node.isLeaf) {
        this.forEachNode(node.child(i), fn);
      }
      unsafe {
        fn(node.keys[i], node.values[i]);
      }
    }
    if (!node.isLeaf) {
      this.forEachNode(node.child(node.numKeys), fn);
    }
  }

  forEach(fn: (K, V) => void): void rethrows {
    let r = this.root;
    if (this.count == 0 || r == null) return;
    this.forEachNode(r, fn);
  }
}
