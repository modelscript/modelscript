// SPDX-License-Identifier: AGPL-3.0-or-later
// Bare-metal ARM Cortex-M4F (VFPv4-SP f32 + SysTick @interrupt(15) + MotorShieldRev3 + PID) test.
import { BoardPinGuard, PIN_D3, pinClaim, pinGuardInit } from "../std/sys/bsp/uno_r4";
import { DiffDriveCmd, diffDriveKinematics, PidF32, pidInit, pidStep } from "../std/control/pid";
import { motorShieldInit, motorShieldSetEffort, MotorShieldState } from "../std/sys/drv/motor_shield_rev3";
import { cortexSysTickInit } from "../std/sys/hal/ra4m1";

let gTicks: i32 = 0;

@interrupt(15)
fn sysTickIsr(): void {
  gTicks = gTicks + 1;
}

fn uartPutc(ch: i32): void {
  let dataReg: usize = 0x40004000 as usize;
  let stateReg: usize = 0x40004004 as usize;
  let spin: i32 = 0;
  while ((volatileLoad<i32>(stateReg) & 1) != 0 && spin < 10000) {
    spin += 1;
  }
  volatileStore<i32>(dataReg, ch);
  ioBarrier();
}

fn uartWrite(s: ptr<u8>, len: i32): void {
  for (let i: i32 = 0; i < len; i++) {
    uartPutc(s[i] as i32);
  }
}

export fn main(): i32 {
  // Enable CMSDK APB UART0 TX on MPS2-AN386
  volatileStore<i32>(0x40004010 as usize, 16);
  volatileStore<i32>(0x40004008 as usize, 1);
  ioBarrier();

  // Verify fnAddr builtin resolves Thumb function address
  let isrAddr: usize = fnAddr(sysTickIsr);
  if (isrAddr == 0) {
    uartWrite("ERR-FNADDR\n" as ptr<u8>, 11);
    return 1;
  }

  // Initialize BoardPinGuard & MotorShieldRev3 (hwMode = 0 for QEMU mps2-an386)
  let guardPtr: usize = 0x20001000 as usize;
  pinGuardInit(guardPtr);
  let shieldPtr: usize = 0x20001020 as usize;
  if (motorShieldInit(shieldPtr, guardPtr, 2.2 as f32, 4.0 as f32, 0) != 0) {
    uartWrite("ERR-SHIELD\n" as ptr<u8>, 11);
    return 2;
  }
  if (pinClaim(guardPtr, PIN_D3)) {
    uartWrite("ERR-PIN\n" as ptr<u8>, 8);
    return 3;
  }

  // Exercise VFPv4-SP f32 DiffDrive kinematics & PID controller
  let cmdPtr: usize = 0x20001080 as usize;
  diffDriveKinematics(0.5 as f32, 0.4 as f32, 0.05 as f32, 0.20 as f32, 20.0 as f32, cmdPtr);
  let cmd: DiffDriveCmd = changetype<DiffDriveCmd>(cmdPtr);
  if (cmd.leftRadPerSec <= (0.0 as f32) || cmd.rightRadPerSec <= cmd.leftRadPerSec) {
    uartWrite("ERR-KIN\n" as ptr<u8>, 8);
    return 4;
  }

  let pidPtr: usize = 0x200010A0 as usize;
  pidInit(pidPtr, 0.12 as f32, 0.8 as f32, 0.001 as f32, -1.0 as f32, 1.0 as f32);
  let pidOut: f32 = pidStep(pidPtr, cmd.leftRadPerSec, 0.0 as f32, 0.001 as f32);
  if (pidOut <= (0.0 as f32)) {
    uartWrite("ERR-PID\n" as ptr<u8>, 8);
    return 5;
  }
  if (motorShieldSetEffort(shieldPtr, 0, pidOut, 0.001 as f32) != 0) {
    uartWrite("ERR-EFF\n" as ptr<u8>, 8);
    return 6;
  }

  // Enable SysTick @interrupt(15) and wait for >= 3 interrupts
  setBasepri(0);
  cortexSysTickInit(20000);
  sti();

  let spins: i32 = 0;
  while (gTicks < 3 && spins < 2000000) {
    spins += 1;
  }
  if (gTicks < 3) {
    uartWrite("ERR-IRQ\n" as ptr<u8>, 8);
    return 7;
  }

  uartWrite("MSX-M4F-PID-IRQ OK\n" as ptr<u8>, 19);
  return 0;
}
