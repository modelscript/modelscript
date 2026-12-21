// SPDX-License-Identifier: AGPL-3.0-or-later
// Phase E1B: Tests upgraded 16B RC header (`rcAllocDtor`, `rcWeakCount`, `rcWeakRetain`,
// `rcWeakRelease`, `rcWeakUpgrade`) and `Weak<T>` (`from`, `isAlive`, `upgrade`, `destructor`).
import { arenaInit } from "@modelscript/std/mem/arena";
import {
  Weak,
  rcAllocDtor,
  rcRelease,
  rcStrongCount,
  rcWeakCount,
} from "@modelscript/std/mem/rc";

let gDestroyedVal: i32 = 0;
let gDestroyCalls: i32 = 0;

class Node {
  val: i32;

  constructor(v: i32) {
    this.val = v;
  }

  @closes
  close(): void {
    gDestroyCalls += 1;
    gDestroyedVal = this.val;
  }
}

let gNode: Node? = null;

function makeEscapingNode(v: i32): void {
  let n = new Node(v);
  gNode = n;
}

export function test_weak_rc_lifecycle(): i32 {
  arenaInit(4);
  gDestroyCalls = 0;
  gDestroyedVal = 0;
  gNode = null;

  makeEscapingNode(123);
  let strong = gNode;
  if (strong == null) return 1;
  if (rcStrongCount(strong as usize) != 1) return 2;
  if (rcWeakCount(strong as usize) != 0) return 3;

  {
    let w = Weak<Node>.downgrade(strong);
    if (!w.isAlive()) return 4;
    if (rcWeakCount(strong as usize) != 1) return 5;

    // Upgrade while strong ref exists -> returns non-null and bumps strongCount;
    // leaving inner block automatically releases the upgraded strong ref via rcRelease.
    {
      let up = w.upgrade();
      if (up == null) return 6;
      if (up.val != 123) return 7;
      if (rcStrongCount(strong as usize) != 2) return 8;
    }
    if (rcStrongCount(strong as usize) != 1) return 9;
    if (gDestroyCalls != 0) return 10;

    // Drop the last strong ref -> destructor fires once, header stays alive for `w`
    gNode = null;
    rcRelease(strong as usize);
    if (gDestroyCalls != 1) return 11;
    if (gDestroyedVal != 123) return 12;

    // Weak ref now observes dead object and upgrade returns null
    if (w.isAlive()) return 13;
    let dead = w.upgrade();
    if (dead != null) return 14;
  }
  // `w.destructor()` ran `rcWeakRelease`, freeing the 16B header block
  if (gDestroyCalls != 1) return 15;
  return 0;
}

export function test_rc_alloc_dtor_closure(): i32 {
  arenaInit(4);
  gDestroyCalls = 0;
  gDestroyedVal = 0;

  let dtor: (usize) => void = (p: usize) => {
    gDestroyCalls += 1;
    unsafe { gDestroyedVal = (p as i32*)[0]; }
  };
  let p = rcAllocDtor(8, dtor as usize);
  if (p == 0) return 1;
  unsafe { (p as i32*)[0] = 555; }
  if (rcStrongCount(p) != 1) return 2;
  if (rcWeakCount(p) != 0) return 3;
  rcRelease(p);
  if (gDestroyCalls != 1) return 4;
  if (gDestroyedVal != 555) return 5;
  return 0;
}
