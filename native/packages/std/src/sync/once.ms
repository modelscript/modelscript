// SPDX-License-Identifier: AGPL-3.0-or-later
// Atomic one-time initialisation flag (`atomicCas(0 -> 1)`): `if (once.begin()) { ...initialise... }`.
import { alloc } from "@modelscript/std/mem/arena";

export class Once {
  private state: i32*;

  constructor() {
    let p = alloc(4) as i32*;
    atomicStore(p, 0, 0);
    this.state = p;
  }

  begin(): bool {
    return atomicCas(this.state, 0, 1, 0) == 0;
  }

  isDone(): bool {
    return atomicLoad(this.state, 0) != 0;
  }
}
