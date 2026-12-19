// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: Use of consumed value 'v'
import { StringBuffer } from "@modelscript/std/text/string-buffer";

export function main(): i32 {
  let buf = StringBuffer.withHeap(32);
  buf.appendCString("hello" as u8*);
  let v = buf.toView();
  buf.free();
  return v.len as i32;
}
