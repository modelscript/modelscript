// SPDX-License-Identifier: AGPL-3.0-or-later
// Hierarchical lock-free Cancellation Token with parent-chain propagation.
import { stdAlloc } from "../alloc/arena";
import { ORDER_ACQUIRE, ORDER_RELAXED, ORDER_RELEASE } from "./deque";

const FUTEX_WAKE_ALL: i32 = 2147483647;

export struct CancelToken {
  cancelled: i32; // offset 0: 0 = active, 1 = cancelled
  _pad: i32;      // offset 4
  parentPtr: i64; // offset 8 (64-bit safe pointer storage via load<i64>/store<i64>)
}

export function cancelNew(parentPtr: usize): usize {
  let tokPtr: usize = stdAlloc(sizeof(CancelToken));
  atomicStore<i32>(tokPtr, 0, ORDER_RELAXED);
  store<i64>(tokPtr + 8, parentPtr as i64);
  return tokPtr;
}

export function cancelTrigger(tokPtr: usize): void {
  if (tokPtr == 0) return;
  atomicStore<i32>(tokPtr, 1, ORDER_RELEASE);
  atomicNotify(tokPtr, FUTEX_WAKE_ALL);
}

export function cancelIsCancelled(tokPtr: usize): bool {
  let cur: usize = tokPtr;
  while (cur != 0) {
    if (atomicLoad<i32>(cur, ORDER_ACQUIRE) != 0) {
      return true;
    }
    cur = load<i64>(cur + 8) as usize;
  }
  return false;
}
