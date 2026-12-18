// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-trap
import { Vector } from "@modelscript/std/coll/vector";

export function main(): i32 {
  let v = new Vector<i32>(4);
  v.push(10);
  v.push(20);
  return v[2];
}
