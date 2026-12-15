// SPDX-License-Identifier: AGPL-3.0-or-later
// Arduino Uno R4 (Renesas RA4M1 Cortex-M4F) pin definitions, MMIO bases, & static/runtime pin guard.

export const PIN_D0: i32 = 0;
export const PIN_D1: i32 = 1;
export const PIN_D2: i32 = 2;
export const PIN_D3: i32 = 3;
export const PIN_D4: i32 = 4;
export const PIN_D5: i32 = 5;
export const PIN_D6: i32 = 6;
export const PIN_D7: i32 = 7;
export const PIN_D8: i32 = 8;
export const PIN_D9: i32 = 9;
export const PIN_D10: i32 = 10;
export const PIN_D11: i32 = 11;
export const PIN_D12: i32 = 12;
export const PIN_D13: i32 = 13;
export const PIN_A0: i32 = 14;
export const PIN_A1: i32 = 15;
export const PIN_A2: i32 = 16;
export const PIN_A3: i32 = 17;
export const PIN_A4: i32 = 18;
export const PIN_A5: i32 = 19;

export const RA4M1_PORT_BASE: i32 = 0x40040000;
export const RA4M1_PFS_BASE: i32 = 0x40040800;
export const RA4M1_ELC_BASE: i32 = 0x40041000;
export const RA4M1_ADC14_BASE: i32 = 0x4005C000;
export const RA4M1_GPT0_BASE: i32 = 0x40078000;
export const CORTEX_SYSTICK_BASE: i32 = 0xE000E010;

export struct BoardPinGuard {
  usedMask: i32;
}

export function pinGuardInit(guardPtr: usize): void {
  if (guardPtr == 0) return;
  changetype<BoardPinGuard>(guardPtr).usedMask = 0;
}

export function pinIsClaimed(guardPtr: usize, pin: i32): bool {
  if (guardPtr == 0 || pin < 0 || pin >= 32) return false;
  let mask: i32 = changetype<BoardPinGuard>(guardPtr).usedMask;
  return (mask & (1 << pin)) != 0;
}

export function pinClaim(guardPtr: usize, pin: i32): bool {
  if (guardPtr == 0 || pin < 0 || pin >= 32) return false;
  let g: BoardPinGuard = changetype<BoardPinGuard>(guardPtr);
  let bit: i32 = 1 << pin;
  if ((g.usedMask & bit) != 0) return false;
  g.usedMask = g.usedMask | bit;
  return true;
}

@isr_safe
export function ra4m1GpioWrite(portOffset: i32, pinBit: i32, val: i32): void {
  // RA4M1 PCNTR3 (Port Control Register 3): bits 0..15 = POSR (set), bits 16..31 = PORR (reset)
  let regAddr: usize = ((RA4M1_PORT_BASE + portOffset + 8) as usize);
  let bitMask: i32 = 1 << (pinBit & 15);
  let cmd: i32 = val != 0 ? bitMask : (bitMask << 16);
  volatileStore<i32>(regAddr, cmd);
  ioBarrier();
}

@isr_safe
export function ra4m1GptSetCompare(chOffset: i32, counts: i32): void {
  // RA4M1 GPT32n GTCCRA compare register (offset 0x4C inside channel)
  let regAddr: usize = ((RA4M1_GPT0_BASE + chOffset + 0x4C) as usize);
  volatileStore<i32>(regAddr, counts);
  ioBarrier();
}
