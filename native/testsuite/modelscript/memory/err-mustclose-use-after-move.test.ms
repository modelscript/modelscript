// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: cannot use moved MustClose value
import { MustClose } from "@modelscript/std/core/closeable";

struct UniqueHandle implements MustClose {
  id: i32;
  open: bool;

  close(): void {
    this.open = false;
  }
}

function badUseAfterMove(): i32 {
  let h = UniqueHandle { id: 1, open: true };
  let h2 = h;
  h.close();
  h2.close();
  return 0;
}

export function main(): i32 {
  return badUseAfterMove();
}
