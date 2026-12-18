// SPDX-License-Identifier: AGPL-3.0-or-later
// Intrusive reference-counting runtime primitives for `--alloc-fallback=rc` (Perceus-style elided RC).
// Each allocation has an 8-byte header immediately preceding the returned payload pointer:
//   [offset -8: strongCount (i32), offset -4: flags (i32)]
import { Heap } from "@modelscript/std/mem/heap";

const RC_HEADER: usize = 8;

export function rcAlloc(bytes: usize): usize {
  let hdr = Heap.allocate(bytes + RC_HEADER);
  if (hdr == 0) return 0;
  (hdr as i32*)[0] = 1;
  ((hdr + 4) as i32*)[0] = 0;
  return hdr + RC_HEADER;
}

export function rcRetain(ptr: usize): void {
  if (ptr == 0) return;
  let cnt = (ptr - RC_HEADER) as i32*;
  cnt[0] = cnt[0] + 1;
}

export function rcRelease(ptr: usize): void {
  if (ptr == 0) return;
  let hdr = ptr - RC_HEADER;
  let cnt = hdr as i32*;
  let next = cnt[0] - 1;
  cnt[0] = next;
  if (next <= 0) {
    Heap.deallocate(hdr);
  }
}

export function rcStrongCount(ptr: usize): i32 {
  if (ptr == 0) return 0;
  return ((ptr - RC_HEADER) as i32*)[0];
}
