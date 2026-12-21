// SPDX-License-Identifier: AGPL-3.0-or-later
import coll;
import mem as m;
import { HashSet, Vector } from coll;
import { max } from std:core;
import std:core as sc;
import { floor } from "std:core/math";
import { addTen } from thirdparty:lib;
import thirdparty:lib;
import thirdparty:lib as tp;
import { mulThree } from "@thirdparty/lib/abc/xyz";
import { addTen as reAddTen, clamp as reClamp } from "./reexport-helper";

export function test_short_std_and_scoped_imports(): i32 {
  // Bare namespace import `import coll;` + named `import { HashSet, Vector } from coll;`
  let v = new Vector<i32>(4);
  v.push(20);
  v.push(10);
  coll.sortVector(v);
  if (v.len != 2 || v.get(0) != 10 || v.get(1) != 20) return 1;
  if (coll.binarySearchVector(v, 20) != 1) return 14;

  let s = new HashSet<i32>(8);
  s.add(42);
  if (!s.contains(42) || s.contains(7)) return 2;

  // Aliased bare namespace import `import mem as m;`
  unsafe {
    let buf = m.alloc(8) as u8*;
    if ((buf as usize) == 0) return 3;
  }

  // `std:core` named, aliased namespace, and quoted `"std:core/math"`
  if (max(3, 9) != 9) return 4;
  if (sc.min(3, 9) != 3) return 5;
  if (floor(2.9) != 2.0) return 6;

  // `thirdparty:lib` named, bare namespace, aliased namespace, and full quoted subpath
  if (addTen(5) != 15) return 7;
  if (lib.addTen(7) != 17) return 9;
  if (tp.addTen(8) != 18) return 10;
  if (mulThree(4) != 12) return 11;

  // Re-exports from `thirdparty:lib` and `core`
  if (reAddTen(2) != 12) return 12;
  if (reClamp(15, 0, 10) != 10) return 13;

  return 0;
}
