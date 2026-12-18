// SPDX-License-Identifier: AGPL-3.0-or-later
// Bare-metal ARM Cortex-M4 (Thumb-2) firmware verifying volatile MMIO, pin guard, & CMSDK UART0.
import { BoardPinGuard, PIN_D12, PIN_D3, pinClaim, pinGuardInit } from "../std/platform/sys/bsp/uno_r4";

function uartPutc(ch: i32): void {
  let dataReg: usize = 0x40004000 as usize;
  let stateReg: usize = 0x40004004 as usize;
  let spin: i32 = 0;
  while ((volatileLoad<i32>(stateReg) & 1) != 0 && spin < 10000) {
    spin += 1;
  }
  volatileStore<i32>(dataReg, ch);
  ioBarrier();
}

function uartWrite(s: ptr<u8>, len: i32): void {
  for (let i: i32 = 0; i < len; i++) {
    uartPutc(s[i] as i32);
  }
}

export function main(): i32 {
  // Enable CMSDK APB UART0 TX on MPS2-AN386
  volatileStore<i32>(0x40004010 as usize, 16);
  volatileStore<i32>(0x40004008 as usize, 1);
  ioBarrier();

  // Exercise volatile SRAM round-trip
  let sramScratch: usize = 0x20001000 as usize;
  volatileStore<i32>(sramScratch, 12345);
  ioBarrier();
  if (volatileLoad<i32>(sramScratch) != 12345) {
    uartWrite("ERR-MMIO\n" as ptr<u8>, 9);
    return 1;
  }

  // Exercise Uno R4 / Motor Shield pin guard on Cortex-M4
  let guardPtr: usize = 0x20001010 as usize;
  pinGuardInit(guardPtr);
  if (!pinClaim(guardPtr, PIN_D3)) return 2;
  if (!pinClaim(guardPtr, PIN_D12)) return 3;
  if (pinClaim(guardPtr, PIN_D3)) {
    uartWrite("ERR-PIN\n" as ptr<u8>, 8);
    return 4;
  }

  cli();
  sti();
  uartWrite("MSX-M4-ROBOT OK\n" as ptr<u8>, 16);
  return 0;
}
