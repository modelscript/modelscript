// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: cannot move or copy pinned MustClose struct
import { MustClose } from "@modelscript/std/core/closeable";

struct SelfPinned implements MustClose {
  val: i32;
  selfAddr: usize;

  initSelf(): void {
    this.selfAddr = (&this) as usize;
  }

  close(): void {
    this.selfAddr = 0;
  }
}

function badMovePinned(): i32 {
  let p = SelfPinned { val: 1, selfAddr: 0 };
  p.initSelf();
  let p2 = p;
  p2.close();
  return p2.val;
}

export function main(): i32 {
  return badMovePinned();
}
