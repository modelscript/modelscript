// SPDX-License-Identifier: AGPL-3.0-or-later
// Bare-metal ARM Cortex-M4F SysTick (@interrupt(15)) + PendSV (@interrupt(14)) + RA4M1 HAL compilation test.
import {
  cortexPendSvTrigger,
  cortexSysTickInit,
  ra4m1ElcEnable,
  ra4m1ElcLink,
  ra4m1GptInitEncoder,
  ra4m1GptReadCount,
  ra4m1IwdtRefresh,
} from "../std/platform/sys/hal/ra4m1";

let gPendHits: i32 = 0;
let gTickHits: i32 = 0;

@interrupt(14)
function pendSvIsr(): void {
  gPendHits += 1;
}

@interrupt(15)
function sysTickIsr(): void {
  gTickHits += 1;
  if (gTickHits == 1) {
    cortexPendSvTrigger();
  }
}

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

  setBasepri(0);
  cortexSysTickInit(20000);
  sti();

  let spins: i32 = 0;
  while ((gPendHits < 1 || gTickHits < 2) && spins < 2000000) {
    spins += 1;
  }
  if (gPendHits < 1 || gTickHits < 2) {
    uartWrite("ERR-PENDSV\n" as ptr<u8>, 11);
    return 1;
  }

  uartWrite("MSX-M4F-PENDSV-OK\n" as ptr<u8>, 18);
  return 0;
}
