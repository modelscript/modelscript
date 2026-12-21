// SPDX-License-Identifier: AGPL-3.0-or-later
import { alloc } from "@modelscript/std/mem/arena";
import { Kind, KIND_BASE, kindCode } from "./support/enum-lib";

struct Node { kind: i32; val: i32; }

export function test_enum_cross_module(): i32 {
  unsafe {
    let n: Node = alloc(sizeof(Node)) as Node;
    n.kind = Kind.Gamma;
    if (n.kind != Kind.Gamma) return 1;
    if (kindCode(n.kind) != 77) return 2;
  }
  if (kindCode(Kind.Alpha) != 11) return 3;
  if (KIND_BASE + Kind.Beta != 102) return 4;
  return 0;
}
