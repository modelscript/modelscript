// SPDX-License-Identifier: AGPL-3.0-or-later
// Bare-metal Raspberry Pi 3/4/Jetson AArch64 MMIO UART + array test.
function uartWrite(uartBase: usize, s: ptr<u8>, len: i32): void {
  let dr: ptr<i32> = uartBase as ptr<i32>;
  for (let i: i32 = 0; i < len; i++) {
    *dr = s[i] as i32;
  }
}

export function main(): i32 {
  let uart: usize = 0x3F201000;
  uartWrite(uart, "Pi AArch64 Ready!\n" as ptr<u8>, 18);
  let vals: ptr<i32> = [10, 20, 12];
  return vals[0] + vals[1] + vals[2];
}
