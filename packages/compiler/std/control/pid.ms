// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-alloc f32 PID controller (derivative-on-measurement, anti-windup) & differential-drive kinematics.

export struct PidF32 {
  kp: f32;
  ki: f32;
  kd: f32;
  integral: f32;
  prevMeas: f32;
  outMin: f32;
  outMax: f32;
  initialized: i32;
}

export struct DiffDriveCmd {
  leftRadPerSec: f32;
  rightRadPerSec: f32;
}

export function pidInit(
  pPtr: usize,
  kp: f32,
  ki: f32,
  kd: f32,
  outMin: f32,
  outMax: f32
): void {
  if (pPtr == 0) return;
  let p: PidF32 = changetype<PidF32>(pPtr);
  p.kp = kp;
  p.ki = ki;
  p.kd = kd;
  p.integral = 0.0 as f32;
  p.prevMeas = 0.0 as f32;
  p.outMin = outMin;
  p.outMax = outMax;
  p.initialized = 0;
}

export function pidReset(pPtr: usize): void {
  if (pPtr == 0) return;
  let p: PidF32 = changetype<PidF32>(pPtr);
  p.integral = 0.0 as f32;
  p.prevMeas = 0.0 as f32;
  p.initialized = 0;
}

@isr_safe
export function pidStep(pPtr: usize, setpoint: f32, meas: f32, dt: f32): f32 {
  if (pPtr == 0 || dt <= (0.0 as f32)) return 0.0 as f32;
  let p: PidF32 = changetype<PidF32>(pPtr);
  let err: f32 = setpoint - meas;
  let pTerm: f32 = p.kp * err;

  let dMeas: f32 = p.initialized != 0 ? (meas - p.prevMeas) / dt : (0.0 as f32);
  let dTerm: f32 = -(p.kd * dMeas);
  p.prevMeas = meas;
  p.initialized = 1;

  let nextInt: f32 = p.integral + err * dt;
  let iTerm: f32 = p.ki * nextInt;
  let rawOut: f32 = pTerm + iTerm + dTerm;

  let clamped: f32 = rawOut;
  if (rawOut > p.outMax) {
    clamped = p.outMax;
    // Anti-windup: only integrate if driving away from upper saturation
    if (err < (0.0 as f32)) p.integral = nextInt;
  } else if (rawOut < p.outMin) {
    clamped = p.outMin;
    if (err > (0.0 as f32)) p.integral = nextInt;
  } else {
    p.integral = nextInt;
  }
  return clamped;
}

@isr_safe
export function diffDriveKinematics(
  vMps: f32,
  omegaRadPerSec: f32,
  wheelRadiusM: f32,
  trackWidthM: f32,
  maxWheelRadPerSec: f32,
  outPtr: usize
): void {
  if (outPtr == 0 || wheelRadiusM <= (0.0 as f32)) return;
  let halfTrack: f32 = trackWidthM * (0.5 as f32);
  let wL: f32 = (vMps - omegaRadPerSec * halfTrack) / wheelRadiusM;
  let wR: f32 = (vMps + omegaRadPerSec * halfTrack) / wheelRadiusM;

  let absL: f32 = wL < (0.0 as f32) ? -wL : wL;
  let absR: f32 = wR < (0.0 as f32) ? -wR : wR;
  let peak: f32 = absL > absR ? absL : absR;
  if (maxWheelRadPerSec > (0.0 as f32) && peak > maxWheelRadPerSec) {
    let scale: f32 = maxWheelRadPerSec / peak;
    wL = wL * scale;
    wR = wR * scale;
  }

  let cmd: DiffDriveCmd = changetype<DiffDriveCmd>(outPtr);
  cmd.leftRadPerSec = wL;
  cmd.rightRadPerSec = wR;
}
