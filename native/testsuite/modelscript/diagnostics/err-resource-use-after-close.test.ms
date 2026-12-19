// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: Use of consumed value
import { alloc } from "@modelscript/std/mem/arena";

@resource
class StrictFile {
  id: i32;
  constructor(id: i32) {
    this.id = id;
  }
  read(): i32 {
    return this.id;
  }
  @closes
  close(): void {}
}

export function main(): i32 {
  let f = new StrictFile(7);
  f.close();
  return f.read();
}
