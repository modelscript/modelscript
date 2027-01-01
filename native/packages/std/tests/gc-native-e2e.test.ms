// SPDX-License-Identifier: AGPL-3.0-or-later
// msc-flags: --test-force-rung6
// End-to-end native Rung 6 GC (`--test-force-rung6`, replaces removed `--memory=gc`) test for GC-managed classes:
//   - multi-field class allocation (`MIR_OP_GC_NEW` -> `__ms_gc_alloc(size, typeId)`)
//   - field reads/writes (`MIR_OP_GC_GET` / `MIR_OP_GC_SET`) and write barriers
//   - nested object graphs, cyclic references, pointer equality (`==` / `!=` null & identity)
//   - multiple allocations and helper calls keeping GC roots live across safepoints

class Node {
  val: i32;
  next: Node?;
}

class Pair {
  tag: i32;
  left: Node?;
  right: Node?;
}

function makeChain(n: i32): Node? {
  let head: Node? = null;
  let i = 1;
  while (i <= n) {
    let cur = Node { val: i, next: head };
    head = cur;
    i += 1;
  }
  return head;
}

function sumChain(head: Node?): i32 {
  let total = 0;
  let cur = head;
  while (cur != null) {
    total += cur.val;
    cur = cur.next;
  }
  return total;
}

function makePairWithAlloc(t: i32, aVal: i32, bVal: i32): Pair {
  let leftNode = Node { val: aVal, next: null };
  let rightNode = Node { val: bVal, next: leftNode };
  return Pair { tag: t, left: leftNode, right: rightNode };
}

export function test_gc_native_basic_and_mutation(): i32 {
  let n = Node { val: 10, next: null };
  if (n.val != 10) return 1;
  if (n.next != null) return 2;

  n.val = 42;
  if (n.val != 42) return 3;

  let m = Node { val: 99, next: n };
  if (m.val != 99) return 4;
  let mNext = m.next;
  if (mNext == null) return 5;
  if (mNext != n) return 6;
  if (mNext.val != 42) return 7;
  return 0;
}

export function test_gc_native_cycles(): i32 {
  let a = Node { val: 7, next: null };
  let b = Node { val: 35, next: a };
  a.next = b;

  let aNext = a.next;
  let bNext = b.next;
  if (aNext == null || bNext == null) return 1;
  if (aNext != b || bNext != a) return 2;
  if (aNext.val != 35) return 3;
  if (bNext.val != 7) return 4;

  // Self-cycle
  let selfNode = Node { val: 123, next: null };
  selfNode.next = selfNode;
  let sn = selfNode.next;
  if (sn == null || sn != selfNode || sn.val != 123) return 5;
  return 0;
}

export function test_gc_native_nested_graph_and_multi_alloc(): i32 {
  let p = makePairWithAlloc(5, 11, 22);
  if (p.tag != 5) return 1;
  let l = p.left;
  let r = p.right;
  if (l == null || r == null) return 2;
  if (l.val != 11 || r.val != 22) return 3;
  if (r.next != l) return 4;

  // Re-link nested fields (triggers write barriers)
  let extra = Node { val: 33, next: null };
  l.next = extra;
  let ln = l.next;
  if (ln == null || ln.val != 33) return 5;

  // Build and sum a 20-node linked list across loop safepoints
  let chain = makeChain(20);
  if (sumChain(chain) != 210) return 6;

  // Mutate values in-place
  let cur = chain;
  while (cur != null) {
    cur.val = cur.val * 2;
    cur = cur.next;
  }
  if (sumChain(chain) != 420) return 7;
  return 0;
}
