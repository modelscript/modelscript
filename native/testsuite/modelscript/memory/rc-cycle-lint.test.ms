// SPDX-License-Identifier: AGPL-3.0-or-later
// msc-flags: --warn-rc-cycle
// expect-stderr: warning: class 'CycleNode' can form a reference cycle under RC
// expect-stderr: warning: class 'MutualA' can form a reference cycle under RC
// expect-stderr: warning: class 'MutualB' can form a reference cycle under RC
// Phase E2: Static RC cycle-possibility detection (`--warn-rc-cycle`).
// Self-cyclic (`CycleNode`) and mutually cyclic (`MutualA <-> MutualB`) classes emit warnings,
// while acyclic classes (`AcyclicLeaf`, `TreeParent` with `Weak<TreeParent>` back-ref in `TreeChild`) do not.
import { arenaInit } from "@modelscript/std/mem/arena";
import { Weak } from "@modelscript/std/mem/rc";

class CycleNode {
  val: i32;
  next: CycleNode?;

  constructor(v: i32) {
    this.val = v;
    this.next = null;
  }
}

class MutualA {
  b: MutualB?;

  constructor() {
    this.b = null;
  }
}

class MutualB {
  a: MutualA?;

  constructor() {
    this.a = null;
  }
}

class AcyclicLeaf {
  x: i32;

  constructor(x: i32) {
    this.x = x;
  }
}

class TreeParent {
  child: TreeChild?;

  constructor() {
    this.child = null;
  }
}

class TreeChild {
  parent: Weak<TreeParent>?;
  leaf: AcyclicLeaf?;

  constructor() {
    this.parent = null;
    this.leaf = null;
  }
}

export function test_rc_cycle_lint_runs(): i32 {
  arenaInit(4);
  let n = new CycleNode(1);
  let a = new MutualA();
  let b = new MutualB();
  let leaf = new AcyclicLeaf(7);
  let p = new TreeParent();
  let c = new TreeChild();
  c.leaf = leaf;
  p.child = c;
  if (n.val != 1) return 1;
  if (a.b != null || b.a != null) return 2;
  if (leaf.x != 7) return 3;
  return 0;
}
