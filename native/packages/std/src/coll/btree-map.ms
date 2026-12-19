// SPDX-License-Identifier: AGPL-3.0-or-later
// Ordered cache-friendly B-tree map (`BTreeMap<K, V>`) with branching factor `ORDER = 8`
// (minimum degree `T = 4`, up to 7 keys and 8 children per node).
// Key type `K` must provide `compare(other: K): i32` (`i32`, `i64`, `u64`, `usize`,
// `StringView`, `Duration`, `DateTime`, or any user type implementing `Ord<K>`).
import { alloc } from "@modelscript/std/mem/arena";

export const BTREE_ORDER: isize = 8;
const MIN_DEGREE: isize = 4; // ORDER / 2
const MAX_KEYS: isize = 7;   // 2 * MIN_DEGREE - 1
const MAX_CHILDREN: isize = 8; // 2 * MIN_DEGREE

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
    let kSz: isize = (sizeof(usize) as isize) if comptimeIsRefType<K>() else (sizeof(K) as isize);
    let vSz: isize = (sizeof(usize) as isize) if comptimeIsRefType<V>() else (sizeof(V) as isize);
    this.keys = alloc(MAX_KEYS * kSz) as K*;
    this.values = alloc(MAX_KEYS * vSz) as V*;
    this.children = alloc(MAX_CHILDREN * sizeof(usize)) as usize*;
    this.numKeys = 0;
    this.isLeaf = isLeaf;
  }

  child(idx: isize): BTreeNode<K, V> {
    return this.children[idx] as BTreeNode<K, V>;
  }

  setChild(idx: isize, node: BTreeNode<K, V>): void {
    this.children[idx] = node as usize;
  }
}

export class BTreeMap<K, V> {
  private root: BTreeNode<K, V>;
  private count: isize;

  constructor() {
    this.root = new BTreeNode<K, V>(true);
    this.count = 0;
  }

  len(): isize {
    ensure result >= 0;
    return this.count;
  }

  isEmpty(): bool {
    return this.count == 0;
  }

  clear(): void {
    this.root = new BTreeNode<K, V>(true);
    this.count = 0;
  }

  private findIndex(node: BTreeNode<K, V>, key: K): isize {
    let lo: isize = 0;
    let hi: isize = node.numKeys;
    while (lo < hi) {
      let mid = lo + ((hi - lo) >> 1);
      if (node.keys[mid].compare(key) < 0) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    return lo;
  }

  get(key: K): V? {
    let cur = this.root;
    while (true) {
      let idx = this.findIndex(cur, key);
      if (idx < cur.numKeys && cur.keys[idx].compare(key) == 0) {
        return cur.values[idx];
      }
      if (cur.isLeaf) return null;
      cur = cur.child(idx);
    }
  }

  contains(key: K): bool {
    let cur = this.root;
    while (true) {
      let idx = this.findIndex(cur, key);
      if (idx < cur.numKeys && cur.keys[idx].compare(key) == 0) {
        return true;
      }
      if (cur.isLeaf) return false;
      cur = cur.child(idx);
    }
  }

  minKey(): K? {
    if (this.count == 0) return null;
    let cur = this.root;
    while (!cur.isLeaf) {
      cur = cur.child(0);
    }
    return cur.keys[0];
  }

  maxKey(): K? {
    if (this.count == 0) return null;
    let cur = this.root;
    while (!cur.isLeaf) {
      cur = cur.child(cur.numKeys);
    }
    return cur.keys[cur.numKeys - 1];
  }

  // Splits full child `parent.child(idx)` (which has MAX_KEYS keys).
  private splitChild(parent: BTreeNode<K, V>, idx: isize): void {
    let full = parent.child(idx);
    let right = new BTreeNode<K, V>(full.isLeaf);
    right.numKeys = MIN_DEGREE - 1;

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
    parent.numKeys += 1;
  }

  // Updates an existing key in place without modifying tree structure; returns true if found.
  private updateExisting(key: K, val: V): bool {
    let cur = this.root;
    while (true) {
      let idx = this.findIndex(cur, key);
      if (idx < cur.numKeys && cur.keys[idx].compare(key) == 0) {
        cur.values[idx] = val;
        return true;
      }
      if (cur.isLeaf) return false;
      cur = cur.child(idx);
    }
  }

  private insertNonFull(node: BTreeNode<K, V>, key: K, val: V): void {
    let i = this.findIndex(node, key);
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
    let ch = node.child(i);
    if (ch.numKeys == MAX_KEYS) {
      this.splitChild(node, i);
      let cmp = node.keys[i].compare(key);
      if (cmp == 0) {
        node.values[i] = val;
        return;
      }
      if (cmp < 0) {
        i += 1;
      }
    }
    this.insertNonFull(node.child(i), key, val);
  }

  set(key: K, val: V): void {
    if (this.updateExisting(key, val)) {
      return;
    }
    if (this.root.numKeys == MAX_KEYS) {
      let newRoot = new BTreeNode<K, V>(false);
      newRoot.setChild(0, this.root);
      this.splitChild(newRoot, 0);
      this.root = newRoot;
    }
    this.insertNonFull(this.root, key, val);
  }

  private borrowFromPrev(node: BTreeNode<K, V>, idx: isize): void {
    let ch = node.child(idx);
    let sib = node.child(idx - 1);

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
    ch.numKeys += 1;
    sib.numKeys -= 1;
  }

  private borrowFromNext(node: BTreeNode<K, V>, idx: isize): void {
    let ch = node.child(idx);
    let sib = node.child(idx + 1);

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
    ch.numKeys += 1;
    sib.numKeys -= 1;
  }

  private mergeChildren(node: BTreeNode<K, V>, idx: isize): void {
    let ch = node.child(idx);
    let sib = node.child(idx + 1);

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
    node.numKeys -= 1;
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
    if (idx < node.numKeys && node.keys[idx].compare(key) == 0) {
      if (node.isLeaf) {
        for (let i: isize = idx + 1; i < node.numKeys; i += 1) {
          node.keys[i - 1] = node.keys[i];
          node.values[i - 1] = node.values[i];
        }
        node.numKeys -= 1;
        return true;
      }
      let left = node.child(idx);
      let right = node.child(idx + 1);
      if (left.numKeys >= MIN_DEGREE) {
        let pred = left;
        while (!pred.isLeaf) pred = pred.child(pred.numKeys);
        let pk = pred.keys[pred.numKeys - 1];
        let pv = pred.values[pred.numKeys - 1];
        node.keys[idx] = pk;
        node.values[idx] = pv;
        return this.removeFromNode(left, pk);
      }
      if (right.numKeys >= MIN_DEGREE) {
        let succ = right;
        while (!succ.isLeaf) succ = succ.child(0);
        let sk = succ.keys[0];
        let sv = succ.values[0];
        node.keys[idx] = sk;
        node.values[idx] = sv;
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
    if (this.count == 0) return false;
    let removed = this.removeFromNode(this.root, key);
    if (this.root.numKeys == 0 && !this.root.isLeaf) {
      this.root = this.root.child(0);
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
      fn(node.keys[i], node.values[i]);
    }
    if (!node.isLeaf) {
      this.forEachNode(node.child(node.numKeys), fn);
    }
  }

  forEach(fn: (K, V) => void): void rethrows {
    if (this.count == 0) return;
    this.forEachNode(this.root, fn);
  }
}
