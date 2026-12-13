// SPDX-License-Identifier: AGPL-3.0-or-later
import { arenaInit, alloc, host_arg_count, host_arg_get, host_print, printI32, printChar } from "../src/arena";

export function main(): i32 {
  arenaInit(16);
  let argc = host_arg_count();
  printI32(argc);
  printChar(10); // '\n'

  let buf = alloc(256);
  let i = 0;
  while (i < argc) {
    let n = host_arg_get(i, buf, 256);
    if (n > 0) {
      host_print(buf, n);
      printChar(10);
    }
    i += 1;
  }
  return 0;
}
