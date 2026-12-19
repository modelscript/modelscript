// SPDX-License-Identifier: AGPL-3.0-or-later
import { alloc } from "@modelscript/std/mem/arena";

interface Sized {
  len(): isize
    ensure {
      result >= 0;
    };

  get(idx: isize): i32
    require {
      idx >= 0;
      idx < this.len();
    };

  isEmpty(): bool {
    return this.len() == 0;
  }
}

class SmallBuf implements Sized {
  data: i32[];

  constructor(data: i32[]) {
    this.data = data;
  }

  len(): isize {
    return this.data.len;
  }

  get(idx: isize): i32 {
    return this.data[idx];
  }
}

declare function extNoop(x: i32): void
  require {
    x >= 0;
  };

export function test_interface_sig_contracts(): i32 {
  let b = new SmallBuf([10, 20, 30]);
  if (b.len() != 3) return 1;
  if (b.isEmpty()) return 2;
  if (b.get(0) != 10) return 3;
  if (b.get(2) != 30) return 4;
  return 0;
}
