// SPDX-License-Identifier: AGPL-3.0-or-later
// Closed-loop HIL electromechanical DC motor + quadrature encoder plant model:
//   L * di/dt = V_applied - R * i - ke * omega
//   J * d(omega)/dt = kt * i - b * omega - tau_load
//   d(theta)/dt = omega

export struct DcMotorPlant {
  rOhm: f32;
  lHenry: f32;
  kt: f32;
  ke: f32;
  jInertia: f32;
  bViscous: f32;
  vBus: f32;
  currentA: f32;
  omegaRadPerSec: f32;
  thetaRad: f32;
  ticksPerRev: i32;
}

export function dcMotorInit(
  mPtr: usize,
  rOhm: f32,
  lHenry: f32,
  kt: f32,
  ke: f32,
  jInertia: f32,
  bViscous: f32,
  vBus: f32,
  ticksPerRev: i32
): void {
  if (mPtr == 0) return;
  let m: DcMotorPlant = changetype<DcMotorPlant>(mPtr);
  m.rOhm = rOhm;
  m.lHenry = lHenry;
  m.kt = kt;
  m.ke = ke;
  m.jInertia = jInertia;
  m.bViscous = bViscous;
  m.vBus = vBus;
  m.currentA = 0.0 as f32;
  m.omegaRadPerSec = 0.0 as f32;
  m.thetaRad = 0.0 as f32;
  m.ticksPerRev = ticksPerRev > 0 ? ticksPerRev : 1440;
}

export function dcMotorStep(
  mPtr: usize,
  effort: f32,
  loadTorqueNm: f32,
  dt: f32
): void {
  if (mPtr == 0 || dt <= (0.0 as f32)) return;
  let m: DcMotorPlant = changetype<DcMotorPlant>(mPtr);
  let vApplied: f32 = effort * m.vBus;
  let subSteps: i32 = 10;
  let h: f32 = dt / (10.0 as f32);

  for (let s: i32 = 0; s < subSteps; s++) {
    let di: f32 = (vApplied - m.rOhm * m.currentA - m.ke * m.omegaRadPerSec) / m.lHenry;
    let dOmega: f32 = (m.kt * m.currentA - m.bViscous * m.omegaRadPerSec - loadTorqueNm) / m.jInertia;
    m.currentA = m.currentA + di * h;
    m.omegaRadPerSec = m.omegaRadPerSec + dOmega * h;
    m.thetaRad = m.thetaRad + m.omegaRadPerSec * h;
  }
}

export function dcMotorEncoderTicks(mPtr: usize): i32 {
  if (mPtr == 0) return 0;
  let m: DcMotorPlant = changetype<DcMotorPlant>(mPtr);
  let twoPi: f32 = 6.2831853 as f32;
  return ((m.thetaRad / twoPi) * (m.ticksPerRev as f32)) as i32;
}
