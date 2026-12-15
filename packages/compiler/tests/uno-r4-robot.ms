// SPDX-License-Identifier: AGPL-3.0-or-later
// Closed-loop Arduino Uno R4 + Motor Shield Rev3 Hardware-In-the-Loop (HIL) test in WASM.
import { alloc, arenaInit, host_print } from "../stage0/arena";
import { BoardPinGuard, PIN_D3, pinClaim, pinGuardInit } from "../std/sys/bsp/uno_r4";
import { DiffDriveCmd, diffDriveKinematics, PidF32, pidInit, pidStep } from "../std/control/pid";
import {
  motorShieldCheckSafety,
  motorShieldInit,
  motorShieldSetEffort,
  MotorShieldState,
} from "../std/sys/drv/motor_shield_rev3";
import { DcMotorPlant, dcMotorEncoderTicks, dcMotorInit, dcMotorStep } from "../std/robotics/dc_motor_dae";
import { spscLen, spscPopI64, spscPushI64, spscRingNew } from "../std/sys/rtos/ringbuf";
import {
  schedAdvanceUs,
  schedInit,
  schedIsFaulted,
  schedSleepUntilPeriod,
  schedSpawnPeriodic,
} from "../std/sys/rtos/sched";

export fn main(): i32 {
  arenaInit(32);

  // 1. Static/runtime pin conflict detection
  let guardPtr: usize = alloc(sizeof(BoardPinGuard));
  pinGuardInit(guardPtr);

  let shieldPtr: usize = alloc(sizeof(MotorShieldState));
  if (motorShieldInit(shieldPtr, guardPtr, 2.2 as f32, 4.0 as f32, 0) != 0) return 1;
  // PIN_D3 (PWM_A) is already claimed by MotorShieldRev3 -> must fail!
  if (pinClaim(guardPtr, PIN_D3)) return 2;

  // 2. Periodic RTOS tasks: 1 kHz motor PID (prio 4) + 100 Hz telemetry (prio 2)
  let sched: usize = schedInit();
  let pidControl: i32 = schedSpawnPeriodic(sched, 4, 1000);
  let pidTelemetry: i32 = schedSpawnPeriodic(sched, 2, 10000);
  if (pidControl < 0 || pidTelemetry < 0) return 3;
  schedSleepUntilPeriod(sched, pidControl);
  schedSleepUntilPeriod(sched, pidTelemetry);

  // 3. Closed-loop DiffDrive + PID + MotorShieldRev3 + 2x DC Motor Plant
  let pidL: usize = alloc(sizeof(PidF32));
  let pidR: usize = alloc(sizeof(PidF32));
  pidInit(pidL, 0.12 as f32, 0.8 as f32, 0.001 as f32, -1.0 as f32, 1.0 as f32);
  pidInit(pidR, 0.12 as f32, 0.8 as f32, 0.001 as f32, -1.0 as f32, 1.0 as f32);

  let motorL: usize = alloc(sizeof(DcMotorPlant));
  let motorR: usize = alloc(sizeof(DcMotorPlant));
  dcMotorInit(motorL, 4.0 as f32, 0.005 as f32, 0.08 as f32, 0.08 as f32, 0.0004 as f32, 0.001 as f32, 12.0 as f32, 1440);
  dcMotorInit(motorR, 4.0 as f32, 0.005 as f32, 0.08 as f32, 0.08 as f32, 0.0004 as f32, 0.001 as f32, 12.0 as f32, 1440);

  let cmdPtr: usize = alloc(sizeof(DiffDriveCmd));
  // v = 0.5 m/s, omega = 0.4 rad/s, wheelR = 0.05 m, track = 0.20 m
  // Expected: wL = (0.5 - 0.04)/0.05 = 9.2 rad/s, wR = (0.5 + 0.04)/0.05 = 10.8 rad/s
  diffDriveKinematics(0.5 as f32, 0.4 as f32, 0.05 as f32, 0.20 as f32, 20.0 as f32, cmdPtr);
  let cmd: DiffDriveCmd = changetype<DiffDriveCmd>(cmdPtr);

  let telemRing: usize = spscRingNew(64);
  let dt: f32 = 0.001 as f32;
  let sh: MotorShieldState = changetype<MotorShieldState>(shieldPtr);
  let mL: DcMotorPlant = changetype<DcMotorPlant>(motorL);
  let mR: DcMotorPlant = changetype<DcMotorPlant>(motorR);

  for (let tick: i32 = 0; tick < 500; tick++) {
    let activePid: i32 = schedAdvanceUs(sched, 1000);
    if (activePid < 0) return 4;

    let uL: f32 = pidStep(pidL, cmd.leftRadPerSec, mL.omegaRadPerSec, dt);
    let uR: f32 = pidStep(pidR, cmd.rightRadPerSec, mR.omegaRadPerSec, dt);
    if (motorShieldSetEffort(shieldPtr, 0, uL, dt) != 0) return 5;
    if (motorShieldSetEffort(shieldPtr, 1, uR, dt) != 0) return 6;

    dcMotorStep(motorL, sh.effortA, 0.002 as f32, dt);
    dcMotorStep(motorR, sh.effortB, 0.002 as f32, dt);
    sh.simCurrentA = mL.currentA;
    sh.simCurrentB = mR.currentA;

    if (motorShieldCheckSafety(shieldPtr, sched) != 0) return 7;
    if ((tick % 20) == 0) {
      let ticksL: i64 = dcMotorEncoderTicks(motorL) as i64;
      spscPushI64(telemRing, ticksL);
    }
    schedSleepUntilPeriod(sched, pidControl);
    if (activePid == pidTelemetry) schedSleepUntilPeriod(sched, pidTelemetry);
  }

  let errL: f32 = cmd.leftRadPerSec - mL.omegaRadPerSec;
  let errR: f32 = cmd.rightRadPerSec - mR.omegaRadPerSec;
  if (errL < (0.0 as f32)) errL = -errL;
  if (errR < (0.0 as f32)) errR = -errR;
  if (errL > (0.5 as f32) || errR > (0.5 as f32)) return 8;
  if (spscLen(telemRing) < 20) return 9;

  let outTick: ptr<i64> = alloc(8) as ptr<i64>;
  if (!spscPopI64(telemRing, outTick)) return 10;

  // 4. Overcurrent stall injection -> emergency brake + kernel fault latch
  sh.simCurrentA = 2.5 as f32;
  if (motorShieldCheckSafety(shieldPtr, sched) != 1) return 11;
  if (sh.pwmA != 0 || sh.brakeA != 1 || sh.faultLatched != 1) return 12;
  if (schedIsFaulted(sched) != 1) return 13;
  if (motorShieldSetEffort(shieldPtr, 0, 0.5 as f32, dt) != -1) return 14;

  host_print("MSX-UNO-R4-HIL OK\n" as usize, 18);
  return 0;
}
