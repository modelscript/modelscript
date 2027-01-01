// SPDX-License-Identifier: AGPL-3.0-or-later
// Ordered cache-friendly B-tree set (`BTreeSet<T>`) with branching factor `ORDER = 8`
// (minimum degree `T = 4`, up to 7 keys and 8 children per node).
// Element type `T` must provide `compare(other: T): i32` (`i32`, `i64`, `u64`, `usize`,
// `String`, `Duration`, `DateTime`, or any user type implementing `Ord<T>`).
// Supports both arena allocation (`new BTreeSet<T>()`) and zero-arena TLSF heap allocation
// (`BTreeSet<T>.withHeap()`, reclaimed via `destructor()`).
import { Closeable } from "@modelscript/std/core/closeable";
import { alloc } from "@modelscript/std/mem/arena";
import { Heap } from "@modelscript/std/mem/heap";
import { BTREE_ORDER } from "@modelscript/std/coll/btree-map";

const MIN_DEGREE: isize = BTREE_ORDER / 2;
const MAX_KEYS: isize = 2 * MIN_DEGREE - 1;
const MAX_CHILDREN: isize = 2 * MIN_DEGREE;

// Stage0 / bootstrap fallback: compilers supporting Track 2C type traits fold
// `comptimeIsRefType<T>()` to a boolean literal in `passes/monomorph.ms` before checking.
function comptimeIsRefType<T>(): bool {
  return false;
}

class BTreeSetNode<T> {
  keys: T*;
  children: usize*;
  numKeys: isize;
  isLeaf: bool;

  constructor(isLeaf: bool) {
    this.keys = 0 as T*;
    this.children = 0 as usize*;
    this.numKeys = 0;
    this.isLeaf = isLeaf;
  }

  child(idx: isize): BTreeSetNode<T> {
    unsafe {
      return this.children[idx] as BTreeSetNode<T>;
    }
  }

  setChild(idx: isize, node: BTreeSetNode<T>): void {
    unsafe {
      this.children[idx] = node as usize;
    }
  }
}

function allocSetNode<T>(isLeaf: bool, backingHeap: bool): BTreeSetNode<T> {
  let kSz: isize = (sizeof(usize) as isize) if comptimeIsRefType<T>() else (sizeof(T) as isize);
  let cSz: isize = sizeof(usize) as isize;
  if (backingHeap) {
    unsafe {
      let n = Heap.allocate(sizeof(BTreeSetNode<T>)) as BTreeSetNode<T>;
      n.keys = Heap.allocate((MAX_KEYS * kSz) as usize) as T*;
      n.children = Heap.allocate((MAX_CHILDREN * cSz) as usize) as usize*;
      n.numKeys = 0;
      n.isLeaf = isLeaf;
      return n;
    }
  }
  let n = new BTreeSetNode<T>(isLeaf);
  unsafe {
    n.keys = alloc((MAX_KEYS * kSz) as usize) as T*;
    n.children = alloc((MAX_CHILDREN * cSz) as usize) as usize*;
  }
  return n;
}

function freeSetNodeHeader<T>(node: BTreeSetNode<T>): void {
  if ((node.keys as usize) != 0) Heap.deallocate(node.keys as usize);
  if ((node.children as usize) != 0) Heap.deallocate(node.children as usize);
  Heap.deallocate(node as usize);
}

export class BTreeSet<T> implements Closeable {
  private root: BTreeSetNode<T>?;
  private count: isize;
  private backingHeap: bool;

  constructor() {
    this.root = null;
    this.count = 0;
    this.backingHeap = false;
  }

  // Construct a set whose header and B-tree nodes live on the TLSF `Heap` (0 arena bytes).
  // `destructor()` recursively reclaims every node and returns all blocks to TLSF free lists.
  static withHeap(): BTreeSet<T> {
    let s = new BTreeSet<T>();
    s.backingHeap = true;
    return s;
  }

  close(): void {
    this.free();
  }

  free(): void {
    this.clear();
  }

  len(): isize {
    return this.count;
  }

  size(): isize {
    return this.count;
  }

  isEmpty(): bool {
    return this.count == 0;
  }

  private freeSubtree(node: BTreeSetNode<T>): void {
    if (!node.isLeaf) {
      for (let i: isize = 0; i <= node.numKeys; i += 1) {
        this.freeSubtree(node.child(i));
      }
    }
    freeSetNodeHeader<T>(node);
  }

  clear(): void {
    let r = this.root;
    if (this.backingHeap && r != null) {
      this.freeSubtree(r);
    }
    this.root = null;
    this.count = 0;
  }

  private findIndex(node: BTreeSetNode<T>, key: T): isize {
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

  contains(key: T): bool {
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

  min(): T? {
    let cur = this.root;
    if (cur == null || this.count == 0) return null;
    while (!cur.isLeaf) {
      cur = cur.child(0);
    }
    unsafe {
      return cur.keys[0];
    }
  }

  max(): T? {
    let cur = this.root;
    if (cur == null || this.count == 0) return null;
    while (!cur.isLeaf) {
      cur = cur.child(cur.numKeys);
    }
    unsafe {
      return cur.keys[cur.numKeys - 1];
    }
  }

  private splitChild(parent: BTreeSetNode<T>, idx: isize): void {
    let full = parent.child(idx);
    let right = allocSetNode<T>(full.isLeaf, this.backingHeap);
    right.numKeys = MIN_DEGREE - 1;

    unsafe {
      for (let j: isize = 0; j < MIN_DEGREE - 1; j += 1) {
        right.keys[j] = full.keys[j + MIN_DEGREE];
      }
      if (!full.isLeaf) {
        for (let j: isize = 0; j < MIN_DEGREE; j += 1) {
          right.children[j] = full.children[j + MIN_DEGREE];
        }
      }
      let midKey = full.keys[MIN_DEGREE - 1];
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
        j -= 1;
      }
      parent.keys[idx] = midKey;
    }
    parent.numKeys += 1;
  }

  private insertNonFull(node: BTreeSetNode<T>, key: T): void {
    let i = this.findIndex(node, key);
    unsafe {
      if (i < node.numKeys && node.keys[i].compare(key) == 0) {
        return;
      }
      if (node.isLeaf) {
        let j = node.numKeys - 1;
        while (j >= i) {
          node.keys[j + 1] = node.keys[j];
          j -= 1;
        }
        node.keys[i] = key;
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
        if (cmp == 0) return;
        if (cmp < 0) i += 1;
      }
    }
    this.insertNonFull(node.child(i), key);
  }

  // Inserts `key`; returns `true` when newly added, `false` if already present.
  insert(key: T): bool {
    let r = this.root;
    if (r == null) {
      let fresh = allocSetNode<T>(true, this.backingHeap);
      unsafe {
        fresh.keys[0] = key;
      }
      fresh.numKeys = 1;
      this.root = fresh;
      this.count = 1;
      return true;
    }
    if (this.contains(key)) {
      return false;
    }
    if (r.numKeys == MAX_KEYS) {
      let newRoot = allocSetNode<T>(false, this.backingHeap);
      newRoot.setChild(0, r);
      this.splitChild(newRoot, 0);
      this.root = newRoot;
      this.insertNonFull(newRoot, key);
      return true;
    }
    this.insertNonFull(r, key);
    return true;
  }

  private borrowFromPrev(node: BTreeSetNode<T>, idx: isize): void {
    let ch = node.child(idx);
    let sib = node.child(idx - 1);

    unsafe {
      let i = ch.numKeys - 1;
      while (i >= 0) {
        ch.keys[i + 1] = ch.keys[i];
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
      if (!ch.isLeaf) {
        ch.children[0] = sib.children[sib.numKeys];
      }
      node.keys[idx - 1] = sib.keys[sib.numKeys - 1];
    }
    ch.numKeys += 1;
    sib.numKeys -= 1;
  }

  private borrowFromNext(node: BTreeSetNode<T>, idx: isize): void {
    let ch = node.child(idx);
    let sib = node.child(idx + 1);

    unsafe {
      ch.keys[ch.numKeys] = node.keys[idx];
      if (!ch.isLeaf) {
        ch.children[ch.numKeys + 1] = sib.children[0];
      }
      node.keys[idx] = sib.keys[0];

      for (let i: isize = 1; i < sib.numKeys; i += 1) {
        sib.keys[i - 1] = sib.keys[i];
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

  private mergeChildren(node: BTreeSetNode<T>, idx: isize): void {
    let ch = node.child(idx);
    let sib = node.child(idx + 1);

    unsafe {
      ch.keys[MIN_DEGREE - 1] = node.keys[idx];
      for (let i: isize = 0; i < sib.numKeys; i += 1) {
        ch.keys[i + MIN_DEGREE] = sib.keys[i];
      }
      if (!ch.isLeaf) {
        for (let i: isize = 0; i <= sib.numKeys; i += 1) {
          ch.children[i + MIN_DEGREE] = sib.children[i];
        }
      }
      ch.numKeys += sib.numKeys + 1;

      for (let i: isize = idx + 1; i < node.numKeys; i += 1) {
        node.keys[i - 1] = node.keys[i];
      }
      for (let i: isize = idx + 2; i <= node.numKeys; i += 1) {
        node.children[i - 1] = node.children[i];
      }
    }
    node.numKeys -= 1;

    if (this.backingHeap) {
      freeSetNodeHeader<T>(sib);
    }
  }

  private fillChild(node: BTreeSetNode<T>, idx: isize): void {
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

  private removeFromNode(node: BTreeSetNode<T>, key: T): bool {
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
        let pk: T;
        unsafe {
          pk = pred.keys[pred.numKeys - 1];
          node.keys[idx] = pk;
        }
        return this.removeFromNode(left, pk);
      }
      if (right.numKeys >= MIN_DEGREE) {
        let succ = right;
        while (!succ.isLeaf) succ = succ.child(0);
        let sk: T;
        unsafe {
          sk = succ.keys[0];
          node.keys[idx] = sk;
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

  remove(key: T): bool {
    let r = this.root;
    if (r == null || this.count == 0) return false;
    let removed = this.removeFromNode(r, key);
    if (r.numKeys == 0) {
      if (!r.isLeaf) {
        this.root = r.child(0);
      } else {
        this.root = null;
      }
      if (this.backingHeap) {
        freeSetNodeHeader<T>(r);
      }
    }
    if (removed) {
      this.count -= 1;
    }
    return removed;
  }

  private forEachNode(node: BTreeSetNode<T>, fn: (T) => void): void rethrows {
    for (let i: isize = 0; i < node.numKeys; i += 1) {
      if (!node.isLeaf) {
        this.forEachNode(node.child(i), fn);
      }
      unsafe {
        fn(node.keys[i]);
      }
    }
    if (!node.isLeaf) {
      this.forEachNode(node.child(node.numKeys), fn);
    }
  }

  forEach(fn: (T) => void): void rethrows {
    let r = this.root;
    if (r == null || this.count == 0) return;
    this.forEachNode(r, fn);
  }

  private unionInto(node: BTreeSetNode<T>, out: BTreeSet<T>): void {
    for (let i: isize = 0; i < node.numKeys; i += 1) {
      if (!node.isLeaf) {
        this.unionInto(node.child(i), out);
      }
      unsafe {
        out.insert(node.keys[i]);
      }
    }
    if (!node.isLeaf) {
      this.unionInto(node.child(node.numKeys), out);
    }
  }

  private intersectInto(node: BTreeSetNode<T>, other: BTreeSet<T>, out: BTreeSet<T>): void {
    for (let i: isize = 0; i < node.numKeys; i += 1) {
      if (!node.isLeaf) {
        this.intersectInto(node.child(i), other, out);
      }
      let k: T;
      unsafe {
        k = node.keys[i];
      }
      if (other.contains(k)) out.insert(k);
    }
    if (!node.isLeaf) {
      this.intersectInto(node.child(node.numKeys), other, out);
    }
  }

  private diffInto(node: BTreeSetNode<T>, other: BTreeSet<T>, out: BTreeSet<T>): void {
    for (let i: isize = 0; i < node.numKeys; i += 1) {
      if (!node.isLeaf) {
        this.diffInto(node.child(i), other, out);
      }
      let k: T;
      unsafe {
        k = node.keys[i];
      }
      if (!other.contains(k)) out.insert(k);
    }
    if (!node.isLeaf) {
      this.diffInto(node.child(node.numKeys), other, out);
    }
  }

  private isSubsetNode(node: BTreeSetNode<T>, other: BTreeSet<T>): bool {
    for (let i: isize = 0; i < node.numKeys; i += 1) {
      if (!node.isLeaf) {
        if (!this.isSubsetNode(node.child(i), other)) return false;
      }
      let k: T;
      unsafe {
        k = node.keys[i];
      }
      if (!other.contains(k)) return false;
    }
    if (!node.isLeaf) {
      return this.isSubsetNode(node.child(node.numKeys), other);
    }
    return true;
  }

  // Returns a new set containing all elements present in either `this` or `other`.
  union(other: BTreeSet<T>): BTreeSet<T> {
    let out = new BTreeSet<T>();
    let r1 = this.root;
    if (r1 != null && this.count > 0) this.unionInto(r1, out);
    let r2 = other.root;
    if (r2 != null && other.count > 0) other.unionInto(r2, out);
    return out;
  }

  // Returns a new set containing elements present in both `this` and `other`.
  intersection(other: BTreeSet<T>): BTreeSet<T> {
    let out = new BTreeSet<T>();
    let r = this.root;
    if (r != null && this.count > 0 && other.count > 0) this.intersectInto(r, other, out);
    return out;
  }

  // Returns a new set containing elements present in `this` but not in `other`.
  difference(other: BTreeSet<T>): BTreeSet<T> {
    let out = new BTreeSet<T>();
    let r = this.root;
    if (r != null && this.count > 0) this.diffInto(r, other, out);
    return out;
  }

  // Returns `true` if every element in `this` is also contained in `other`.
  isSubsetOf(other: BTreeSet<T>): bool {
    if (this.count > other.count) return false;
    let r = this.root;
    if (r == null || this.count == 0) return true;
    return this.isSubsetNode(r, other);
  }
}
