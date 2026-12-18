// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: Undefined function 'write'
import { alloc, arenaInit } from "@modelscript/std/mem/arena";

mmio Uart @ 0x4000_0000 {
  reg STATUS: u32 @ 0x04 ro {
    TXE: bit[7];
  }
}

export function main(): i32 {
  arenaInit(4);
  let buf = alloc(16);
  let uart = Uart.at(buf);
  uart.STATUS().write(1u32);
  return 0;
}
