// SPDX-License-Identifier: AGPL-3.0-or-later
import { arenaInit } from "@modelscript/std/mem/arena";
import { Vector } from "@modelscript/std/coll/vector";
import { HashMap } from "@modelscript/std/coll/hash-map";
import { StringView } from "@modelscript/std/text/string-view";

export function test_nested_vector_and_hashmap(): i32 {
  arenaInit(16);

  let grid = new Vector<Vector<i32>>(4);
  let row0 = new Vector<i32>(4);
  row0.push(10);
  row0.push(20);
  let row1 = new Vector<i32>(4);
  row1.push(5);
  row1.push(7);
  grid.push(row0);
  grid.push(row1);

  let total = 0;
  for (let i: isize = 0; i < grid.len; i += 1) {
    let row = grid.get(i);
    for (let j: isize = 0; j < row.len; j += 1) {
      total += row.get(j);
    }
  }
  if (total != 42) return 1;

  let m = new HashMap<StringView, Vector<i32>>(4);
  let kA = StringView.fromCString("alpha" as usize);
  let kB = StringView.fromCString("beta" as usize);
  m.put(kA, row0);
  m.put(kB, row1);

  let gotA = m.get(StringView.fromCString("alpha" as usize));
  let gotB = m.get(StringView.fromCString("beta" as usize));
  if (gotA == null || gotB == null) return 4;
  if (gotA.get(0) + gotA.get(1) != 30) return 2;
  if (gotB.get(0) + gotB.get(1) != 12) return 3;
  return 0;
}
