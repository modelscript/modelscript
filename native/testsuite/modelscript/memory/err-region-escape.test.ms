// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: cannot escape @region-allocated value
// Wave 2B: Returning or storing a value allocated inside an explicit `@region` function must fail to compile.
import { arenaInit } from "@modelscript/std/mem/arena";
import { regionAlloc, regionEnter, regionExit } from "@modelscript/std/mem/region";

class TempNode {
  val: i32;

  constructor(v: i32) {
    this.val = v;
  }
}

let gLeaked: TempNode? = null;

@region
function badReturnRegion(): TempNode {
  let n = new TempNode(42);
  return n;
}

@region
function badGlobalRegion(): void {
  let n = new TempNode(99);
  gLeaked = n;
}

export function main(): i32 {
  arenaInit(4);
  let r = badReturnRegion();
  badGlobalRegion();
  return r.val;
}
