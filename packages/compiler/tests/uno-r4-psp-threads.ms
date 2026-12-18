// SPDX-License-Identifier: AGPL-3.0-or-later
// Bare-metal ARM Cortex-M4F PSP dual-thread PendSV context-switch & VFPv4-SP preservation test.
import {
  cortexBuildInitialPspFrame,
  cortexPendSvTrigger,
} from "../std/platform/sys/hal/ra4m1";

let gPsp0: usize = 0;
let gPsp1: usize = 0;
let gPsp2: usize = 0;
let gCurTask: i32 = 0;
let gCountA: i32 = 0;
let gCountB: i32 = 0;
let gSumA: f32 = 0.0f32;
let gSumB: f32 = 0.0f32;
let gDone: i32 = 0;

@interrupt(14)
function PendSV_Handler(curPsp: usize): usize {
  if (gCurTask == 0) {
    gPsp0 = curPsp;
  } else if (gCurTask == 1) {
    gPsp1 = curPsp;
  } else {
    gPsp2 = curPsp;
  }

  if (gCountA >= 3 && gCountB >= 3) {
    gDone = 1;
    gCurTask = 0;
    return gPsp0;
  }

  if (gCurTask == 1) {
    gCurTask = 2;
    return gPsp2;
  }
  gCurTask = 1;
  return gPsp1;
}

function threadA(): void {
  let acc: f32 = 0.0f32;
  while (true) {
    if (gCountA < 3) {
      gCountA += 1;
      acc = acc + (1.5f32);
      gSumA = acc;
    }
    cortexPendSvTrigger();
  }
}

function threadB(): void {
  let acc: f32 = 0.0f32;
  while (true) {
    if (gCountB < 3) {
      gCountB += 1;
      acc = acc + (3.0f32);
      gSumB = acc;
    }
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

  let stackA: usize = 0x20002000 as usize;
  let stackB: usize = 0x20002400 as usize;
  gPsp1 = cortexBuildInitialPspFrame(stackA + 512, fnAddr(threadA));
  gPsp2 = cortexBuildInitialPspFrame(stackB + 512, fnAddr(threadB));
  gCurTask = 0;
  gCountA = 0;
  gCountB = 0;
  gSumA = 0.0f32;
  gSumB = 0.0f32;
  gDone = 0;

  setBasepri(0);
  sti();
  cortexPendSvTrigger();

  let spins: i32 = 0;
  while (gDone == 0 && spins < 2000000) {
    spins += 1;
  }

  if (gDone == 0 || gCountA < 3 || gCountB < 3) {
    uartWrite("ERR-COUNT\n" as ptr<u8>, 10);
    return 1;
  }
  if (gSumA != (4.5f32) || gSumB != (9.0f32)) {
    uartWrite("ERR-VFP\n" as ptr<u8>, 8);
    return 2;
  }

  uartWrite("MSX-M4F-PSP-THREADS-OK\n" as ptr<u8>, 23);
  return 0;
}
