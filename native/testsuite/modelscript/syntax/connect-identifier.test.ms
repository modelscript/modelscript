// SPDX-License-Identifier: AGPL-3.0-or-later
// `connect` is an ordinary identifier (method name here) and a stdlib function (`@modelscript/std/sym`).
struct Link {
  id: i32;
  connect(other: i32): i32 { return this.id + other; }
}
export function test_connect_name(): i32 {
  let link = Link { id: 1 };
  return link.connect(2) - 3;
}

import { connect } from "@modelscript/std/sym";

export function test_connect_function(): i32 {
  connect<i32>(1, 2);
  return 0;
}
