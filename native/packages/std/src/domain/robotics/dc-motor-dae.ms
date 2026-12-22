// SPDX-License-Identifier: AGPL-3.0-or-later
// Closed-loop HIL electromechanical DC motor + quadrature encoder plant model:
//   L * di/dt = V_applied - R * i - ke * omega
//   J * d(omega)/dt = kt * i - b * omega - tau_load
//   d(theta)/dt = omega
// Wired onto `core/math`, `mem/arena`, and `dae/{dae-model,dae-builder}`.

import { TAU } from "../../core/math";
import { alloc } from "../../mem/arena";
import { DaeModel, DAE_KIND_DYNAMIC, daeNew } from "../../dae/dae-model";
import {
  daeAddInput,
  daeAddParam,
  daeAddSimpleEq,
  daeAddStateVar,
  daeExprDerVar,
  daeExprVar,
  daeMul,
  daeSub,
} from "../../dae/dae-builder";
import { String } from "../../text/string";

export class DcMotorPlant {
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

  static create(
    rOhm: f32,
    lHenry: f32,
    kt: f32,
    ke: f32,
    jInertia: f32,
    bViscous: f32,
    vBus: f32,
    ticksPerRev: i32
  ): DcMotorPlant {
    let p: usize = alloc(sizeof(DcMotorPlant));
    dcMotorInit(p, rOhm, lHenry, kt, ke, jInertia, bViscous, vBus, ticksPerRev);
    unsafe {
      return p as DcMotorPlant;
    }
  }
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
  unsafe {
    let m: DcMotorPlant = mPtr as DcMotorPlant;
    m.rOhm = rOhm;
    m.lHenry = lHenry;
    m.kt = kt;
    m.ke = ke;
    m.jInertia = jInertia;
    m.bViscous = bViscous;
    m.vBus = vBus;
    m.currentA = 0.0f32;
    m.omegaRadPerSec = 0.0f32;
    m.thetaRad = 0.0f32;
    m.ticksPerRev = ticksPerRev if ticksPerRev > 0 else 1440;
  }
}

export function dcMotorStep(
  mPtr: usize,
  effort: f32,
  loadTorqueNm: f32,
  dt: f32
): void {
  if (mPtr == 0 || dt <= 0.0f32) return;
  unsafe {
    let m: DcMotorPlant = mPtr as DcMotorPlant;
    let vApplied: f32 = effort * m.vBus;
    let subSteps: i32 = 10;
    let h: f32 = dt / 10.0f32;

    for (let s: i32 = 0; s < subSteps; s += 1) {
      let di: f32 = (vApplied - m.rOhm * m.currentA - m.ke * m.omegaRadPerSec) / m.lHenry;
      let dOmega: f32 = (m.kt * m.currentA - m.bViscous * m.omegaRadPerSec - loadTorqueNm) / m.jInertia;
      m.currentA = m.currentA + di * h;
      m.omegaRadPerSec = m.omegaRadPerSec + dOmega * h;
      m.thetaRad = m.thetaRad + m.omegaRadPerSec * h;
    }
  }
}

export function dcMotorEncoderTicks(mPtr: usize): i32 {
  if (mPtr == 0) return 0;
  unsafe {
    let m: DcMotorPlant = mPtr as DcMotorPlant;
    let twoPi: f32 = TAU as f32;
    return ((m.thetaRad / twoPi) * (m.ticksPerRev as f32)) as i32;
  }
}

// Constructs the canonical 3-state electromechanical DC motor model inside a SoA `DaeModel`.
//   L * der(i)     = effort * V_bus - R * i - ke * omega
//   J * der(omega) = kt * i - b * omega - tau_load
//   der(theta)     = omega
export function dcMotorBuildDae(
  rOhm: f64,
  lHenry: f64,
  kt: f64,
  ke: f64,
  jInertia: f64,
  bViscous: f64,
  vBus: f64
): DaeModel {
  let modelName: String = "DcMotorPlant";
  let m: DaeModel = daeNew(modelName, DAE_KIND_DYNAMIC);

  let sI: String = "i";
  let sOmega: String = "omega";
  let sTheta: String = "theta";
  let sR: String = "R";
  let sL: String = "L";
  let sKt: String = "kt";
  let sKe: String = "ke";
  let sJ: String = "J";
  let sB: String = "b";
  let sVbus: String = "V_bus";
  let sEffort: String = "effort";
  let sLoad: String = "tau_load";

  let vI: i32 = daeAddStateVar(m, sI, 0.0);
  let vOmega: i32 = daeAddStateVar(m, sOmega, 0.0);
  let vTheta: i32 = daeAddStateVar(m, sTheta, 0.0);

  let pR: i32 = daeAddParam(m, sR, rOhm);
  let pL: i32 = daeAddParam(m, sL, lHenry);
  let pKt: i32 = daeAddParam(m, sKt, kt);
  let pKe: i32 = daeAddParam(m, sKe, ke);
  let pJ: i32 = daeAddParam(m, sJ, jInertia);
  let pB: i32 = daeAddParam(m, sB, bViscous);
  let pVbus: i32 = daeAddParam(m, sVbus, vBus);

  let uEffort: i32 = daeAddInput(m, sEffort, 0.0);
  let uLoad: i32 = daeAddInput(m, sLoad, 0.0);

  let eI: i32 = daeExprVar(m, vI);
  let eOmega: i32 = daeExprVar(m, vOmega);
  let eR: i32 = daeExprVar(m, pR);
  let eL: i32 = daeExprVar(m, pL);
  let eKt: i32 = daeExprVar(m, pKt);
  let eKe: i32 = daeExprVar(m, pKe);
  let eJ: i32 = daeExprVar(m, pJ);
  let eB: i32 = daeExprVar(m, pB);
  let eVbus: i32 = daeExprVar(m, pVbus);
  let eEffort: i32 = daeExprVar(m, uEffort);
  let eLoad: i32 = daeExprVar(m, uLoad);

  // L * der(i) = effort * V_bus - R * i - ke * omega
  let vApp: i32 = daeMul(m, eEffort, eVbus);
  let rDrop: i32 = daeMul(m, eR, eI);
  let backEmf: i32 = daeMul(m, eKe, eOmega);
  let eqElecRhs: i32 = daeSub(m, daeSub(m, vApp, rDrop), backEmf);
  daeAddSimpleEq(m, daeMul(m, eL, daeExprDerVar(m, vI)), eqElecRhs);

  // J * der(omega) = kt * i - b * omega - tau_load
  let torqueMotor: i32 = daeMul(m, eKt, eI);
  let torqueVisc: i32 = daeMul(m, eB, eOmega);
  let eqMechRhs: i32 = daeSub(m, daeSub(m, torqueMotor, torqueVisc), eLoad);
  daeAddSimpleEq(m, daeMul(m, eJ, daeExprDerVar(m, vOmega)), eqMechRhs);

  // der(theta) = omega
  daeAddSimpleEq(m, daeExprDerVar(m, vTheta), eOmega);

  return m;
}
