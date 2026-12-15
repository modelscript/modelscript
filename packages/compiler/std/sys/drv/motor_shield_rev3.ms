// SPDX-License-Identifier: AGPL-3.0-or-later
// Arduino Motor Shield Rev3 (dual L298P H-bridge) driver with slew-rate limit,
// pin conflict checking, RA4M1 MMIO / virtual HIL output, and overcurrent emergency brake.
import {
  PIN_A0,
  PIN_A1,
  PIN_D11,
  PIN_D12,
  PIN_D13,
  PIN_D3,
  PIN_D8,
  PIN_D9,
  pinClaim,
  ra4m1GpioWrite,
  ra4m1GptSetCompare,
} from "../bsp/uno_r4";
import { ra4m1Adc14ReadAmps } from "../hal/ra4m1";
import { schedTriggerFault } from "../rtos/sched";

export const SHIELD_DIR_A: i32 = 12;   // PIN_D12
export const SHIELD_PWM_A: i32 = 3;    // PIN_D3
export const SHIELD_BRAKE_A: i32 = 9;  // PIN_D9
export const SHIELD_SNS_A: i32 = 14;   // PIN_A0

export const SHIELD_DIR_B: i32 = 13;   // PIN_D13
export const SHIELD_PWM_B: i32 = 11;   // PIN_D11
export const SHIELD_BRAKE_B: i32 = 8;  // PIN_D8
export const SHIELD_SNS_B: i32 = 15;   // PIN_A1

export struct MotorShieldState {
  maxCurrentA: f32;
  slewRatePerSec: f32;
  effortA: f32;
  effortB: f32;
  simCurrentA: f32;
  simCurrentB: f32;
  dirA: i32;
  dirB: i32;
  brakeA: i32;
  brakeB: i32;
  pwmA: i32;
  pwmB: i32;
  hwMode: i32;
  faultLatched: i32;
}

export function motorShieldInit(
  stPtr: usize,
  pinGuardPtr: usize,
  maxCurrentA: f32,
  slewRatePerSec: f32,
  hwMode: i32
): i32 {
  if (stPtr == 0) return -1;
  if (pinGuardPtr != 0) {
    if (!pinClaim(pinGuardPtr, SHIELD_DIR_A)) return -1;
    if (!pinClaim(pinGuardPtr, SHIELD_PWM_A)) return -1;
    if (!pinClaim(pinGuardPtr, SHIELD_BRAKE_A)) return -1;
    if (!pinClaim(pinGuardPtr, SHIELD_SNS_A)) return -1;
    if (!pinClaim(pinGuardPtr, SHIELD_DIR_B)) return -1;
    if (!pinClaim(pinGuardPtr, SHIELD_PWM_B)) return -1;
    if (!pinClaim(pinGuardPtr, SHIELD_BRAKE_B)) return -1;
    if (!pinClaim(pinGuardPtr, SHIELD_SNS_B)) return -1;
  }
  let s: MotorShieldState = changetype<MotorShieldState>(stPtr);
  s.maxCurrentA = maxCurrentA;
  s.slewRatePerSec = slewRatePerSec;
  s.effortA = 0.0 as f32;
  s.effortB = 0.0 as f32;
  s.simCurrentA = 0.0 as f32;
  s.simCurrentB = 0.0 as f32;
  s.dirA = 1;
  s.dirB = 1;
  s.brakeA = 0;
  s.brakeB = 0;
  s.pwmA = 0;
  s.pwmB = 0;
  s.hwMode = hwMode;
  s.faultLatched = 0;
  return 0;
}

@isr_safe
export function motorShieldSetEffort(
  stPtr: usize,
  ch: i32,
  targetEffort: f32,
  dt: f32
): i32 {
  if (stPtr == 0) return -1;
  let s: MotorShieldState = changetype<MotorShieldState>(stPtr);
  if (s.faultLatched != 0) return -1;

  let clampedTgt: f32 = targetEffort;
  if (clampedTgt > (1.0 as f32)) clampedTgt = 1.0 as f32;
  if (clampedTgt < (-1.0 as f32)) clampedTgt = -1.0 as f32;

  let cur: f32 = ch == 0 ? s.effortA : s.effortB;
  let nextEff: f32 = clampedTgt;
  if (s.slewRatePerSec > (0.0 as f32) && dt > (0.0 as f32)) {
    let maxStep: f32 = s.slewRatePerSec * dt;
    let delta: f32 = clampedTgt - cur;
    if (delta > maxStep) nextEff = cur + maxStep;
    else if (delta < -maxStep) nextEff = cur - maxStep;
  }

  let dir: i32 = nextEff < (0.0 as f32) ? 0 : 1;
  let absEff: f32 = nextEff < (0.0 as f32) ? -nextEff : nextEff;
  let pwmCounts: i32 = (absEff * (1000.0 as f32)) as i32;
  if (pwmCounts > 1000) pwmCounts = 1000;
  if (pwmCounts < 0) pwmCounts = 0;

  if (ch == 0) {
    s.effortA = nextEff;
    s.dirA = dir;
    s.brakeA = 0;
    s.pwmA = pwmCounts;
    if (s.hwMode != 0) {
      ra4m1GpioWrite(0x00, 12, dir);
      ra4m1GpioWrite(0x00, 9, 0);
      ra4m1GptSetCompare(0x000, pwmCounts);
    }
  } else {
    s.effortB = nextEff;
    s.dirB = dir;
    s.brakeB = 0;
    s.pwmB = pwmCounts;
    if (s.hwMode != 0) {
      ra4m1GpioWrite(0x00, 13, dir);
      ra4m1GpioWrite(0x00, 8, 0);
      ra4m1GptSetCompare(0x100, pwmCounts);
    }
  }
  return 0;
}

@isr_safe
export function motorShieldEmergencyBrake(stPtr: usize): void {
  if (stPtr == 0) return;
  let s: MotorShieldState = changetype<MotorShieldState>(stPtr);
  s.effortA = 0.0 as f32;
  s.effortB = 0.0 as f32;
  s.pwmA = 0;
  s.pwmB = 0;
  s.brakeA = 1;
  s.brakeB = 1;
  s.faultLatched = 1;
  if (s.hwMode != 0) {
    ra4m1GptSetCompare(0x000, 0);
    ra4m1GptSetCompare(0x100, 0);
    ra4m1GpioWrite(0x00, 9, 1);
    ra4m1GpioWrite(0x00, 8, 1);
  }
}

@isr_safe
export function motorShieldCheckSafety(stPtr: usize, schedPtr: usize): i32 {
  if (stPtr == 0) return 0;
  let s: MotorShieldState = changetype<MotorShieldState>(stPtr);
  if (s.hwMode != 0) {
    s.simCurrentA = ra4m1Adc14ReadAmps(0);
    s.simCurrentB = ra4m1Adc14ReadAmps(1);
  }
  if (s.simCurrentA > s.maxCurrentA || s.simCurrentB > s.maxCurrentA) {
    motorShieldEmergencyBrake(stPtr);
    if (schedPtr != 0) schedTriggerFault(schedPtr, 1);
    return 1;
  }
  return 0;
}
