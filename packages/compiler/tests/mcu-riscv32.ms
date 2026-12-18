// SPDX-License-Identifier: AGPL-3.0-or-later
// Bare-metal RISC-V 32-bit (RV32IM) MCU MMIO UART + struct/loop test.
function mmioPutc(uart: ptr<u8>, ch: i32): void {
  *uart = ch as u8;
}

export function main(): i32 {
  let uart: ptr<u8> = 0x10000000 as ptr<u8>;
  let msg: ptr<u8> = "RV32 MCU Ready!\n" as ptr<u8>;
  for (let i: i32 = 0; i < 16; i++) {
    mmioPutc(uart, msg[i] as i32);
  }
  let p = { addr: 0x40014000, val: 42 };
  return p.val;
}
