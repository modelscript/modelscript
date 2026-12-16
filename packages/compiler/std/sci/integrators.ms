// SPDX-License-Identifier: AGPL-3.0-or-later
// Production Zero-GC Scientific ODE/DAE/DDE/BVP/QSS Integrators Suite.
// Ported from packages/simulate/src/solvers/{tsit5,verner,radau-iia,rodas4p,trbdf2,imex-kencarp4,sprk,dde-solver,bvp-solver,qss-solver}.ts.

import { stdAlloc } from "../alloc/arena";
import { ScratchPool } from "../alloc/scratch-pool";
import { luFactorF64, luSolveF64 } from "../linalg/linalg";
import { fabs, fmax, fmin, isFiniteF64, powF64, sqrtF64 } from "../math/elementary";

export newtype StageIndex = i32;
export newtype IntegratorId = i32;

export enum IntegratorKind {
  Tsit5 = 0,
  Verner7 = 1,
  Verner9 = 2,
  RadauIIA5 = 3,
  Rodas4P = 4,
  TrBdf2 = 5,
  ImexKenCarp4 = 6,
  SprkVerlet = 7,
  SprkRuth3 = 8,
  SprkForestRuth4 = 9,
  DdeTsit5 = 10,
  BvpShooting = 11,
  BvpCollocation = 12,
  Qss1 = 13,
  Qss2 = 14,
  Qss3 = 15,
  Liqss2 = 16
}

export enum StepStatus {
  NeedEval = 0,
  NeedEvalStiff = 1,
  NeedEvalNonStiff = 2,
  NeedEvalJacobian = 3,
  Accepted = 4,
  Rejected = 5,
  Completed = 6,
  FailedSingular = 7,
  FailedConvergence = 8
}

export struct StepResult {
  status: StepStatus;
  t: f64;
  dt: f64;
  nextDt: f64;
  errNorm: f64;
  accepted: bool;
  evalT: f64;
  stage: StageIndex;
}

const INF_POS: f64 = 1.0e308;

@no_gc
fn cbrtPos(x: f64): f64 {
  if (x <= 0.0) return 0.0;
  return powF64(x, 1.0 / 3.0);
}

// ============================================================================
// 1. Static @no_gc Butcher Tableaux & Constants
// ============================================================================

// --- Tsitouras 5(4) ---
export const TSIT5_C1: f64 = 0.161;
export const TSIT5_C2: f64 = 0.327;
export const TSIT5_C3: f64 = 0.9;
export const TSIT5_C4: f64 = 0.9800255409045097;

@no_gc
export fn tsit5NodeC(stage: i32): f64 {
  if (stage == 0) return 0.0;
  if (stage == 1) return 0.161;
  if (stage == 2) return 0.327;
  if (stage == 3) return 0.9;
  if (stage == 4) return 0.9800255409045097;
  return 1.0;
}

@no_gc
export fn tsit5HermiteEval(
  n: i32,
  y0: ptr<f64>,
  y1: ptr<f64>,
  f0: ptr<f64>,
  f1: ptr<f64>,
  h: f64,
  theta: f64,
  out: ptr<f64>
): void {
  let th2: f64 = theta * theta;
  let th3: f64 = th2 * theta;
  let h00: f64 = 2.0 * th3 - 3.0 * th2 + 1.0;
  let h10: f64 = th3 - 2.0 * th2 + theta;
  let h01: f64 = -2.0 * th3 + 3.0 * th2;
  let h11: f64 = th3 - th2;
  for (let i: i32 = 0; i < n; i += 1) {
    out[i] = h00 * y0[i] + h10 * h * f0[i] + h01 * y1[i] + h11 * h * f1[i];
  }
}

@no_gc
export fn tsit5HermiteDeriv(
  n: i32,
  y0: ptr<f64>,
  y1: ptr<f64>,
  f0: ptr<f64>,
  f1: ptr<f64>,
  h: f64,
  theta: f64,
  out: ptr<f64>
): void {
  if (fabs(h) < 1.0e-16) {
    for (let i: i32 = 0; i < n; i += 1) out[i] = f0[i];
    return;
  }
  let th2: f64 = theta * theta;
  let dh00: f64 = (6.0 * th2 - 6.0 * theta) / h;
  let dh10: f64 = 3.0 * th2 - 4.0 * theta + 1.0;
  let dh01: f64 = (-6.0 * th2 + 6.0 * theta) / h;
  let dh11: f64 = 3.0 * th2 - 2.0 * theta;
  for (let i: i32 = 0; i < n; i += 1) {
    out[i] = dh00 * y0[i] + dh10 * f0[i] + dh01 * y1[i] + dh11 * f1[i];
  }
}

// --- Radau IIA (3-stage, Order 5) ---
export const RADAU5_C0: f64 = 0.1550510257216822; // (4 - sqrt(6)) / 10
export const RADAU5_C1: f64 = 0.6449489742783178; // (4 + sqrt(6)) / 10
export const RADAU5_C2: f64 = 1.0;

export const RADAU5_GAMMA: f64 = 3.63783426820258482;
export const RADAU5_ALPHA: f64 = 2.68108286589870737;
export const RADAU5_BETA: f64 = 3.05043018748446215;

// W = A^-1
const RADAU5_W00: f64 = 3.224744871391589;
const RADAU5_W01: f64 = 1.1678400846904056;
const RADAU5_W02: f64 = -0.25319726142948834;
const RADAU5_W10: f64 = -3.5678400846904057;
const RADAU5_W11: f64 = 0.775255128608411;
const RADAU5_W12: f64 = 1.0531972614294884;
const RADAU5_W20: f64 = 5.531972614294884;
const RADAU5_W21: f64 = -7.531972614294884;
const RADAU5_W22: f64 = 5.0;

// Spectral transform T and T^-1
const RADAU5_T00: f64 = 9.12323943571072965e-2;
const RADAU5_T01: f64 = 1.28458063056954647e-1;
const RADAU5_T02: f64 = -2.73086537351891964e-2;
const RADAU5_T10: f64 = 2.41717931090874e-1;
const RADAU5_T11: f64 = -1.8563595249580056e-1;
const RADAU5_T12: f64 = 3.48248905105458417e-1;
const RADAU5_T20: f64 = 9.66048183068016875e-1;
const RADAU5_T21: f64 = -9.09403516982782212e-1;
const RADAU5_T22: f64 = 0.0;

const RADAU5_TI00: f64 = 4.32557988671561411;
const RADAU5_TI01: f64 = 3.3919923824152215e-1;
const RADAU5_TI02: f64 = 5.41770546262493102e-1;
const RADAU5_TI10: f64 = 4.59501036914979633;
const RADAU5_TI11: f64 = 3.60327183348117475e-1;
const RADAU5_TI12: f64 = -5.24105679428965243e-1;
const RADAU5_TI20: f64 = -5.52969705164406689e-1;
const RADAU5_TI21: f64 = 2.82814713084988334;
const RADAU5_TI22: f64 = -6.55417746420991043e-1;

const RADAU5_E1: f64 = -10.048809399827415; // (-13 - 7*sqrt(6)) / 3
const RADAU5_E2: f64 = 1.3821427331607484;  // (-13 + 7*sqrt(6)) / 3
const RADAU5_E3: f64 = -0.3333333333333333; // -1 / 3

// --- Rodas4P (6-stage, Order 4, Steinebach 1995) ---
export const RODAS4P_GAMMA: f64 = 0.25;
const R4P_C2: f64 = 0.75;
const R4P_C3: f64 = 0.21;
const R4P_C4: f64 = 0.63;

const R4P_A21: f64 = 3.0;
const R4P_A31: f64 = 1.831036793486759;
const R4P_A32: f64 = 0.4955183967433795;
const R4P_A41: f64 = 2.304376582692669;
const R4P_A42: f64 = -0.05249275245743001;
const R4P_A43: f64 = -1.176798761832782;
const R4P_A51: f64 = -7.170454962423024;
const R4P_A52: f64 = -4.741636671481785;
const R4P_A53: f64 = -16.31002631330971;
const R4P_A54: f64 = -1.062004044111401;

const R4P_C21: f64 = -12.0;
const R4P_C31: f64 = -8.791795173947035;
const R4P_C32: f64 = -2.207865586973518;
const R4P_C41: f64 = 10.81793056857153;
const R4P_C42: f64 = 6.780270611428266;
const R4P_C43: f64 = 19.5348594464241;
const R4P_C51: f64 = 34.19095006749676;
const R4P_C52: f64 = 15.49671153725963;
const R4P_C53: f64 = 54.7476087596413;
const R4P_C54: f64 = 14.16005392148534;
const R4P_C61: f64 = 34.62605830930532;
const R4P_C62: f64 = 15.30084976114473;
const R4P_C63: f64 = 56.99955578662667;
const R4P_C64: f64 = 18.40807009793095;
const R4P_C65: f64 = -5.714285714285717;

const R4P_D1: f64 = 0.25;
const R4P_D2: f64 = -0.5;
const R4P_D3: f64 = -0.023504;
const R4P_D4: f64 = -0.0362;

const R4P_D21: f64 = 25.09876703708589;
const R4P_D22: f64 = 11.62013104361867;
const R4P_D23: f64 = 28.49148307714626;
const R4P_D24: f64 = -5.664021568594133;
const R4P_D25: f64 = 0.0;
const R4P_D31: f64 = 1.638054557396973;
const R4P_D32: f64 = -0.7373619806678748;
const R4P_D33: f64 = 8.47791821923899;
const R4P_D34: f64 = 15.9925314877952;
const R4P_D35: f64 = -1.882352941176471;

// --- TR-BDF2 ---
export const TRBDF2_GAMMA: f64 = 0.58578643762690495; // 2 - sqrt(2)
export const TRBDF2_D: f64 = 0.29289321881345248;     // 1 - 1/sqrt(2)

// --- IMEX KenCarp4 (ARK4(3)6L[2]SA) ---
export const KENCARP4_GAMMA: f64 = 0.25;

@no_gc
export fn kencarp4C(s: i32): f64 {
  if (s == 0) return 0.0;
  if (s == 1) return 0.5;
  if (s == 2) return 0.332;
  if (s == 3) return 0.62;
  if (s == 4) return 0.85;
  return 1.0;
}

@no_gc
export fn kencarp4AImp(s: i32, j: i32): f64 {
  if (s == 1) {
    if (j == 0 || j == 1) return 0.25;
  } else if (s == 2) {
    if (j == 0) return 8611.0 / 62500.0;
    if (j == 1) return -1743.0 / 31250.0;
    if (j == 2) return 0.25;
  } else if (s == 3) {
    if (j == 0) return 5012029.0 / 34652500.0;
    if (j == 1) return -654441.0 / 2922500.0;
    if (j == 2) return 174375.0 / 388108.0;
    if (j == 3) return 0.25;
  } else if (s == 4) {
    if (j == 0) return 15267082809.0 / 155376265600.0;
    if (j == 1) return -71443401.0 / 120774400.0;
    if (j == 2) return 730878875.0 / 902184768.0;
    if (j == 3) return 2285395.0 / 8070912.0;
    if (j == 4) return 0.25;
  } else if (s == 5) {
    if (j == 0) return 82889.0 / 524892.0;
    if (j == 1) return 0.0;
    if (j == 2) return 15625.0 / 83664.0;
    if (j == 3) return 69875.0 / 102672.0;
    if (j == 4) return -2260.0 / 8211.0;
    if (j == 5) return 0.25;
  }
  return 0.0;
}

@no_gc
export fn kencarp4AExp(s: i32, j: i32): f64 {
  if (s == 1 && j == 0) return 0.5;
  if (s == 2) {
    if (j == 0) return 13861.0 / 62500.0;
    if (j == 1) return 6889.0 / 62500.0;
  } else if (s == 3) {
    if (j == 0) return -116923316275.0 / 2393684061468.0;
    if (j == 1) return -2731218467317.0 / 15368042101831.0;
    if (j == 2) return 9408046702089.0 / 11113171139209.0;
  } else if (s == 4) {
    if (j == 0) return -451086348788.0 / 2902428689909.0;
    if (j == 1) return -2682348792572.0 / 7519795681897.0;
    if (j == 2) return 12662868775082.0 / 11960479115383.0;
    if (j == 3) return 3355817975965.0 / 11060851509271.0;
  } else if (s == 5) {
    if (j == 0) return 647845179188.0 / 3216320057751.0;
    if (j == 1) return 73281519250.0 / 8382639484533.0;
    if (j == 2) return 552539513391.0 / 3454668386233.0;
    if (j == 3) return 3354512671639.0 / 8306763924573.0;
    if (j == 4) return 4040.0 / 17871.0;
  }
  return 0.0;
}

@no_gc
export fn kencarp4B(s: i32): f64 {
  if (s == 0) return 82889.0 / 524892.0;
  if (s == 1) return 0.0;
  if (s == 2) return 15625.0 / 83664.0;
  if (s == 3) return 69875.0 / 102672.0;
  if (s == 4) return -2260.0 / 8211.0;
  return 0.25;
}

@no_gc
export fn kencarp4BHat(s: i32): f64 {
  if (s == 0) return 4586570599.0 / 29645900160.0;
  if (s == 1) return 0.0;
  if (s == 2) return 178811875.0 / 945068544.0;
  if (s == 3) return 814220225.0 / 1159782912.0;
  if (s == 4) return -3700637.0 / 11593932.0;
  return 61727.0 / 225920.0;
}

// --- SPRK Symplectic Coefficients ---
const FR4_THETA: f64 = 1.3512071919596576; // 1 / (2 - 2^(1/3))
export const SPRK_YOSHIDA6_Z1: f64 = 1.1746717580893635;
export const SPRK_YOSHIDA6_Z0: f64 = -1.3493435161787270;
export const SPRK_YOSHIDA8_Z1: f64 = 1.1161829393253857;
export const SPRK_YOSHIDA8_Z0: f64 = -1.2323658786507714;

@no_gc
export fn sprkRuth3C(stage: i32): f64 {
  if (stage == 0) return 7.0 / 24.0;
  if (stage == 1) return 0.75;
  return -1.0 / 24.0;
}

@no_gc
export fn sprkRuth3D(stage: i32): f64 {
  if (stage == 0) return 2.0 / 3.0;
  if (stage == 1) return -2.0 / 3.0;
  return 1.0;
}

@no_gc
export fn sprkForestRuth4C(stage: i32): f64 {
  if (stage == 0 || stage == 3) return FR4_THETA * 0.5;
  return (1.0 - FR4_THETA) * 0.5;
}

@no_gc
export fn sprkForestRuth4D(stage: i32): f64 {
  if (stage == 0 || stage == 2) return FR4_THETA;
  if (stage == 1) return 1.0 - 2.0 * FR4_THETA;
  return 0.0;
}

// ============================================================================
// 2. Unified Reusable IntegratorWorkspace
// ============================================================================

export struct IntegratorWorkspace {
  kind: IntegratorKind;
  n: i32;
  t: f64;
  dt: f64;
  atol: f64;
  rtol: f64;
  stage: StageIndex;
  prevErr: f64;
  errNorm: f64;
  accepted: bool;
  y: ptr<f64>;
  yTmp: ptr<f64>;
  yNew: ptr<f64>;
  yErr: ptr<f64>;
  kBuf: ptr<f64>;   // up to 7 * n
  fBuf: ptr<f64>;   // up to 6 * n
  wMat: ptr<f64>;   // n * n
  arMat: ptr<f64>;  // n * n
  aiMat: ptr<f64>;  // n * n
  piv: ptr<i32>;    // n
  piv2: ptr<i32>;   // n
  luScratch: ptr<f64>; // 5 * n

  fn create(pool: ptr<ScratchPool>, kind: IntegratorKind, n: i32, atol: f64, rtol: f64): ptr<IntegratorWorkspace> {
    let dim: i32 = n > 0 ? n : 1;
    let ws: ptr<IntegratorWorkspace> = pool.allocBytes(sizeof(IntegratorWorkspace) as i32) as ptr<IntegratorWorkspace>;
    ws.kind = kind;
    ws.n = dim;
    ws.t = 0.0;
    ws.dt = 0.01;
    ws.atol = atol;
    ws.rtol = rtol;
    ws.stage = 0 as StageIndex;
    ws.prevErr = 1.0;
    ws.errNorm = 0.0;
    ws.accepted = false;
    ws.y = pool.allocF64(dim);
    ws.yTmp = pool.allocF64(dim);
    ws.yNew = pool.allocF64(dim);
    ws.yErr = pool.allocF64(dim);
    ws.kBuf = pool.allocF64(7 * dim);
    ws.fBuf = pool.allocF64(6 * dim);
    ws.wMat = pool.allocF64(dim * dim);
    ws.arMat = pool.allocF64(dim * dim);
    ws.aiMat = pool.allocF64(dim * dim);
    ws.piv = pool.allocI32(dim);
    ws.piv2 = pool.allocI32(dim);
    ws.luScratch = pool.allocF64(5 * dim);
    return ws;
  }

  fn reset(self: ptr<IntegratorWorkspace>, t0: f64, dt0: f64, y0: ptr<f64>): void {
    self.t = t0;
    self.dt = dt0;
    self.stage = 0 as StageIndex;
    self.prevErr = 1.0;
    self.errNorm = 0.0;
    self.accepted = false;
    for (let i: i32 = 0; i < self.n; i += 1) {
      self.y[i] = y0[i];
      self.yNew[i] = y0[i];
    }
  }
}

// ============================================================================
// 3. Tsit5 Adaptive Explicit Stepper
// ============================================================================

export struct Tsit5Workspace {
  n: i32;
  stage: i32;
  t: f64;
  dt: f64;
  evalT: f64;
  atol: f64;
  rtol: f64;
  errNorm: f64;
  prevErr: f64;
  accepted: bool;
  yPtr: ptr<f64>;
  evalY: ptr<f64>;
  evalK: ptr<f64>;
  yTmp: ptr<f64>;
  k0: ptr<f64>;
  k1: ptr<f64>;
  k2: ptr<f64>;
  k3: ptr<f64>;
  k4: ptr<f64>;
  k5: ptr<f64>;
  k6: ptr<f64>;

  fn create(pool: ptr<ScratchPool>, n: i32, atol: f64, rtol: f64): ptr<Tsit5Workspace> {
    let dim: i32 = n > 0 ? n : 1;
    let ws: ptr<Tsit5Workspace> = pool.allocBytes(sizeof(Tsit5Workspace) as i32) as ptr<Tsit5Workspace>;
    ws.n = dim;
    ws.atol = atol;
    ws.rtol = rtol;
    ws.prevErr = 1.0;
    ws.yTmp = pool.allocF64(dim);
    ws.k0 = pool.allocF64(dim);
    ws.k1 = pool.allocF64(dim);
    ws.k2 = pool.allocF64(dim);
    ws.k3 = pool.allocF64(dim);
    ws.k4 = pool.allocF64(dim);
    ws.k5 = pool.allocF64(dim);
    ws.k6 = pool.allocF64(dim);
    return ws;
  }

  fn beginStep(self: ptr<Tsit5Workspace>, t: f64, dt: f64, yPtr: ptr<f64>): void {
    self.t = t;
    self.dt = dt;
    self.stage = 0;
    self.yPtr = yPtr;
    self.accepted = false;
    self.errNorm = 0.0;
    self.evalT = t;
    self.evalY = yPtr;
    self.evalK = self.k0;
  }

  fn nextEval(self: ptr<Tsit5Workspace>): bool {
    return tsit5NextEvalKernel(self);
  }

  fn stepResult(self: ptr<Tsit5Workspace>): StepResult {
    let st: StepStatus = self.stage <= 6 ? StepStatus.NeedEval : (self.accepted ? StepStatus.Accepted : StepStatus.Rejected);
    return StepResult {
      status: st,
      t: self.t,
      dt: self.dt,
      nextDt: self.dt,
      errNorm: self.errNorm,
      accepted: self.accepted,
      evalT: self.evalT,
      stage: self.stage as StageIndex,
    };
  }
}

@no_gc
export fn tsit5NextEvalKernel(s: ptr<Tsit5Workspace>): bool {
  let n: i32 = s.n;
  let h: f64 = s.dt;
  let st: i32 = s.stage;
  if (st == 0) {
    for (let i: i32 = 0; i < n; i += 1) {
      s.yTmp[i] = s.yPtr[i] + h * 0.161 * s.k0[i];
    }
    s.evalT = s.t + 0.161 * h;
    s.evalY = s.yTmp;
    s.evalK = s.k1;
    s.stage = 1;
    return true;
  }
  if (st == 1) {
    for (let i: i32 = 0; i < n; i += 1) {
      s.yTmp[i] = s.yPtr[i] + h * (-0.008480655492356989 * s.k0[i] + 0.335480655492357 * s.k1[i]);
    }
    s.evalT = s.t + 0.327 * h;
    s.evalY = s.yTmp;
    s.evalK = s.k2;
    s.stage = 2;
    return true;
  }
  if (st == 2) {
    for (let i: i32 = 0; i < n; i += 1) {
      s.yTmp[i] = s.yPtr[i] + h * (2.8971530571054935 * s.k0[i] - 6.359448489975075 * s.k1[i] + 4.3622954328695815 * s.k2[i]);
    }
    s.evalT = s.t + 0.9 * h;
    s.evalY = s.yTmp;
    s.evalK = s.k3;
    s.stage = 3;
    return true;
  }
  if (st == 3) {
    for (let i: i32 = 0; i < n; i += 1) {
      s.yTmp[i] = s.yPtr[i] + h * (
        5.325864828439257 * s.k0[i] -
        11.748883564062828 * s.k1[i] +
        7.4955393428898365 * s.k2[i] -
        0.09249506636175525 * s.k3[i]
      );
    }
    s.evalT = s.t + 0.9800255409045097 * h;
    s.evalY = s.yTmp;
    s.evalK = s.k4;
    s.stage = 4;
    return true;
  }
  if (st == 4) {
    for (let i: i32 = 0; i < n; i += 1) {
      s.yTmp[i] = s.yPtr[i] + h * (
        5.86145544294642 * s.k0[i] -
        12.92096931784711 * s.k1[i] +
        8.159367898576159 * s.k2[i] -
        0.071584973281401 * s.k3[i] -
        0.028269050394068383 * s.k4[i]
      );
    }
    s.evalT = s.t + h;
    s.evalY = s.yTmp;
    s.evalK = s.k5;
    s.stage = 5;
    return true;
  }
  if (st == 5) {
    for (let i: i32 = 0; i < n; i += 1) {
      s.yTmp[i] = s.yPtr[i] + h * (
        0.09646076681806523 * s.k0[i] +
        0.01 * s.k1[i] +
        0.4798896504144996 * s.k2[i] +
        1.379008574103742 * s.k3[i] -
        3.290069515436081 * s.k4[i] +
        2.324710524099774 * s.k5[i]
      );
    }
    s.evalT = s.t + h;
    s.evalY = s.yTmp;
    s.evalK = s.k6;
    s.stage = 6;
    return true;
  }

  let sumSq: f64 = 0.0;
  for (let i: i32 = 0; i < n; i += 1) {
    let err: f64 = h * (
      0.00178001105222577714 * s.k0[i] +
      0.0008164344596567469 * s.k1[i] -
      0.007880878010261995 * s.k2[i] +
      0.1447110071732629 * s.k3[i] -
      0.5823571654525552 * s.k4[i] +
      0.45808210592918697 * s.k5[i] -
      0.015151515151515152 * s.k6[i]
    );
    let sc: f64 = s.atol + s.rtol * fmax(fabs(s.yPtr[i]), fabs(s.yTmp[i]));
    let r: f64 = err / sc;
    sumSq += r * r;
  }
  let errNorm: f64 = sqrtF64(sumSq / (n as f64));
  s.errNorm = errNorm;
  if (errNorm <= 1.0) {
    for (let i: i32 = 0; i < n; i += 1) {
      s.yPtr[i] = s.yTmp[i];
    }
    s.t += h;
    s.accepted = true;
    let safeErr: f64 = fmax(errNorm, 1.0e-8);
    let fac: f64 = 0.9 * powF64(safeErr, -0.14) * powF64(s.prevErr, 0.08);
    if (fac > 4.0) fac = 4.0;
    if (fac < 0.2) fac = 0.2;
    s.dt = h * fac;
    s.prevErr = safeErr;
  } else {
    s.accepted = false;
    let fac: f64 = 0.9 * powF64(errNorm, -0.2);
    if (fac < 0.1) fac = 0.1;
    s.dt = h * fac;
  }
  s.stage = 7;
  return false;
}

// ============================================================================
// 4. Verner 7(6) & 9(8) High-Order Extrapolation Stepper (GBS Midpoint)
// ============================================================================

@no_gc
export fn vernerSubstepCount(order: i32, j: i32): i32 {
  let _ord: i32 = order;
  return 2 * (j + 1); // [2, 4, 6, 8] for order=7 (kCols=4); [2, 4, 6, 8, 10] for order=9 (kCols=5)
}

export struct VernerWorkspace {
  n: i32;
  order: i32;  // 7 or 9
  kCols: i32;  // 4 or 5
  jCol: i32;
  mSub: i32;
  nSub: i32;
  t: f64;
  dt: f64;
  atol: f64;
  rtol: f64;
  errNorm: f64;
  prevErr: f64;
  accepted: bool;
  evalT: f64;
  yPtr: ptr<f64>;
  evalY: ptr<f64>;
  evalK: ptr<f64>;
  f0: ptr<f64>;
  fCurr: ptr<f64>;
  zPrev: ptr<f64>;
  zCurr: ptr<f64>;
  zNext: ptr<f64>;
  tableau: ptr<f64>; // kCols * kCols * n

  fn create(pool: ptr<ScratchPool>, n: i32, order: i32, atol: f64, rtol: f64): ptr<VernerWorkspace> {
    let dim: i32 = n > 0 ? n : 1;
    let ord: i32 = order == 9 ? 9 : 7;
    let kCols: i32 = ord == 9 ? 5 : 4;
    let ws: ptr<VernerWorkspace> = pool.allocBytes(sizeof(VernerWorkspace) as i32) as ptr<VernerWorkspace>;
    ws.n = dim;
    ws.order = ord;
    ws.kCols = kCols;
    ws.atol = atol;
    ws.rtol = rtol;
    ws.prevErr = 1.0;
    ws.f0 = pool.allocF64(dim);
    ws.fCurr = pool.allocF64(dim);
    ws.zPrev = pool.allocF64(dim);
    ws.zCurr = pool.allocF64(dim);
    ws.zNext = pool.allocF64(dim);
    ws.tableau = pool.allocF64(kCols * kCols * dim);
    return ws;
  }

  fn beginStep(self: ptr<VernerWorkspace>, t: f64, dt: f64, yPtr: ptr<f64>): void {
    self.t = t;
    self.dt = dt;
    self.yPtr = yPtr;
    self.jCol = -1; // -1 means evaluate f0 = f(t, y)
    self.mSub = 0;
    self.nSub = 2;
    self.accepted = false;
    self.errNorm = 0.0;
    self.evalT = t;
    self.evalY = yPtr;
    self.evalK = self.f0;
  }

  fn nextEval(self: ptr<VernerWorkspace>): bool {
    return vernerNextEvalKernel(self);
  }
}

@no_gc
fn vernerTableauPtr(v: ptr<VernerWorkspace>, j: i32, k: i32): ptr<f64> {
  let off: usize = (((j * v.kCols + k) * v.n) as usize) * 8;
  return ((v.tableau as usize) + off) as ptr<f64>;
}

@no_gc
fn vernerStartSweep(v: ptr<VernerWorkspace>, j: i32): void {
  let n: i32 = v.n;
  let nj: i32 = vernerSubstepCount(v.order, j);
  let h: f64 = v.dt / (nj as f64);
  v.jCol = j;
  v.nSub = nj;
  v.mSub = 1;
  for (let i: i32 = 0; i < n; i += 1) {
    v.zPrev[i] = v.yPtr[i];
    v.zCurr[i] = v.yPtr[i] + h * v.f0[i];
  }
  v.evalT = v.t + h;
  v.evalY = v.zCurr;
  v.evalK = v.fCurr;
}

@no_gc
export fn vernerNextEvalKernel(v: ptr<VernerWorkspace>): bool {
  let n: i32 = v.n;
  if (v.jCol < 0) {
    vernerStartSweep(v, 0);
    return true;
  }

  let nj: i32 = v.nSub;
  let h: f64 = v.dt / (nj as f64);
  let twoH: f64 = 2.0 * h;
  for (let i: i32 = 0; i < n; i += 1) {
    v.zNext[i] = v.zPrev[i] + twoH * v.fCurr[i];
    v.zPrev[i] = v.zCurr[i];
    v.zCurr[i] = v.zNext[i];
  }
  v.mSub += 1;
  if (v.mSub < nj) {
    v.evalT = v.t + (v.mSub as f64) * h;
    v.evalY = v.zCurr;
    v.evalK = v.fCurr;
    return true;
  }

  // Finish sweep jCol -> T[j][0]
  let j: i32 = v.jCol;
  let t0Ptr: ptr<f64> = vernerTableauPtr(v, j, 0);
  for (let i: i32 = 0; i < n; i += 1) t0Ptr[i] = v.zCurr[i];

  // Neville-Aitken extrapolation column updates
  for (let k: i32 = 1; k <= j; k += 1) {
    let nPrev: f64 = vernerSubstepCount(v.order, j - k) as f64;
    let ratio: f64 = (nj as f64) / nPrev;
    let invDenom: f64 = 1.0 / (ratio * ratio - 1.0);
    let tCurr: ptr<f64> = vernerTableauPtr(v, j, k - 1);
    let tUp: ptr<f64> = vernerTableauPtr(v, j - 1, k - 1);
    let tOut: ptr<f64> = vernerTableauPtr(v, j, k);
    for (let i: i32 = 0; i < n; i += 1) {
      tOut[i] = tCurr[i] + (tCurr[i] - tUp[i]) * invDenom;
    }
  }

  if (j + 1 < v.kCols) {
    vernerStartSweep(v, j + 1);
    return true;
  }

  // Final embedded error between T[kCols-1][kCols-1] and T[kCols-1][kCols-2]
  let kc: i32 = v.kCols;
  let yHigh: ptr<f64> = vernerTableauPtr(v, kc - 1, kc - 1);
  let yLow: ptr<f64> = vernerTableauPtr(v, kc - 1, kc - 2);
  let errSq: f64 = 0.0;
  for (let i: i32 = 0; i < n; i += 1) {
    let sc: f64 = v.atol + v.rtol * fmax(fabs(v.yPtr[i]), fabs(yHigh[i]));
    let r: f64 = (yHigh[i] - yLow[i]) / sc;
    errSq += r * r;
  }
  let errNorm: f64 = sqrtF64(errSq / (n as f64));
  v.errNorm = errNorm;
  let expOrd: f64 = 1.0 / (v.order as f64);
  if (errNorm <= 1.0) {
    for (let i: i32 = 0; i < n; i += 1) v.yPtr[i] = yHigh[i];
    v.t += v.dt;
    v.accepted = true;
    let safeErr: f64 = fmax(errNorm, 1.0e-10);
    let fac: f64 = 0.9 * powF64(safeErr, -0.7 * expOrd) * powF64(v.prevErr, 0.4 * expOrd);
    if (fac > 2.5) fac = 2.5;
    if (fac < 0.2) fac = 0.2;
    v.dt = v.dt * fac;
    v.prevErr = safeErr;
  } else {
    v.accepted = false;
    let fac: f64 = 0.85 * powF64(errNorm, -expOrd);
    if (fac < 0.1) fac = 0.1;
    v.dt = v.dt * fac;
  }
  return false;
}

// ============================================================================
// 5. Radau IIA (3-Stage, Order 5) Decoupled Stiff DAE Solver
// ============================================================================

@no_gc
export fn radau5ComplexLuFactor(n: i32, ar: ptr<f64>, ai: ptr<f64>, piv: ptr<i32>): bool {
  if (n <= 0) return true;
  for (let i: i32 = 0; i < n; i += 1) piv[i] = i;
  for (let k: i32 = 0; k < n; k += 1) {
    let maxVal: f64 = 0.0;
    let maxIdx: i32 = k;
    for (let i: i32 = k; i < n; i += 1) {
      let idx: i32 = i * n + k;
      let mag: f64 = fabs(ar[idx]) + fabs(ai[idx]);
      if (mag > maxVal) {
        maxVal = mag;
        maxIdx = i;
      }
    }
    if (maxVal < 1.0e-30) return false;
    if (maxIdx != k) {
      for (let j: i32 = 0; j < n; j += 1) {
        let kj: i32 = k * n + j;
        let mj: i32 = maxIdx * n + j;
        let tr: f64 = ar[kj]; ar[kj] = ar[mj]; ar[mj] = tr;
        let ti: f64 = ai[kj]; ai[kj] = ai[mj]; ai[mj] = ti;
      }
      let tp: i32 = piv[k]; piv[k] = piv[maxIdx]; piv[maxIdx] = tp;
    }
    let kk: i32 = k * n + k;
    let dRe: f64 = ar[kk];
    let dIm: f64 = ai[kk];
    let dNorm: f64 = dRe * dRe + dIm * dIm;
    if (dNorm < 1.0e-60) return false;
    let invD: f64 = 1.0 / dNorm;
    for (let i: i32 = k + 1; i < n; i += 1) {
      let ik: i32 = i * n + k;
      let nRe: f64 = ar[ik];
      let nIm: f64 = ai[ik];
      let mRe: f64 = (nRe * dRe + nIm * dIm) * invD;
      let mIm: f64 = (nIm * dRe - nRe * dIm) * invD;
      ar[ik] = mRe;
      ai[ik] = mIm;
      for (let j: i32 = k + 1; j < n; j += 1) {
        let kj: i32 = k * n + j;
        let ij: i32 = i * n + j;
        let kjRe: f64 = ar[kj];
        let kjIm: f64 = ai[kj];
        ar[ij] -= mRe * kjRe - mIm * kjIm;
        ai[ij] -= mRe * kjIm + mIm * kjRe;
      }
    }
  }
  return true;
}

@no_gc
export fn radau5ComplexLuSolve(
  n: i32,
  ar: ptr<f64>,
  ai: ptr<f64>,
  piv: ptr<i32>,
  br: ptr<f64>,
  bi: ptr<f64>,
  tmpR: ptr<f64>,
  tmpI: ptr<f64>
): void {
  if (n <= 0) return;
  for (let k: i32 = 0; k < n; k += 1) {
    let p: i32 = piv[k];
    tmpR[k] = br[p];
    tmpI[k] = bi[p];
  }
  for (let k: i32 = 0; k < n; k += 1) {
    br[k] = tmpR[k];
    bi[k] = tmpI[k];
  }
  for (let i: i32 = 0; i < n; i += 1) {
    let sumR: f64 = br[i];
    let sumI: f64 = bi[i];
    for (let j: i32 = 0; j < i; j += 1) {
      let ij: i32 = i * n + j;
      let mRe: f64 = ar[ij];
      let mIm: f64 = ai[ij];
      sumR -= mRe * br[j] - mIm * bi[j];
      sumI -= mRe * bi[j] + mIm * br[j];
    }
    br[i] = sumR;
    bi[i] = sumI;
  }
  let i: i32 = n - 1;
  while (i >= 0) {
    let sumR: f64 = br[i];
    let sumI: f64 = bi[i];
    for (let j: i32 = i + 1; j < n; j += 1) {
      let ij: i32 = i * n + j;
      let uRe: f64 = ar[ij];
      let uIm: f64 = ai[ij];
      sumR -= uRe * br[j] - uIm * bi[j];
      sumI -= uRe * bi[j] + uIm * br[j];
    }
    let ii: i32 = i * n + i;
    let dRe: f64 = ar[ii];
    let dIm: f64 = ai[ii];
    let invD: f64 = 1.0 / (dRe * dRe + dIm * dIm);
    br[i] = (sumR * dRe + sumI * dIm) * invD;
    bi[i] = (sumI * dRe - sumR * dIm) * invD;
    i -= 1;
  }
}

export struct Radau5Workspace {
  n: i32;
  atol: f64;
  rtol: f64;
  z: ptr<f64>;       // 3 * n
  fAll: ptr<f64>;    // 3 * n
  rAll: ptr<f64>;    // 3 * n
  matReal: ptr<f64>; // n * n
  arMat: ptr<f64>;   // n * n
  aiMat: ptr<f64>;   // n * n
  pivReal: ptr<i32>; // n
  pivCmp: ptr<i32>;  // n
  scratch: ptr<f64>; // 5 * n
  isDiff: ptr<u8>;   // n

  fn create(pool: ptr<ScratchPool>, n: i32, atol: f64, rtol: f64): ptr<Radau5Workspace> {
    let dim: i32 = n > 0 ? n : 1;
    let ws: ptr<Radau5Workspace> = pool.allocBytes(sizeof(Radau5Workspace) as i32) as ptr<Radau5Workspace>;
    ws.n = dim;
    ws.atol = atol;
    ws.rtol = rtol;
    ws.z = pool.allocF64(3 * dim);
    ws.fAll = pool.allocF64(3 * dim);
    ws.rAll = pool.allocF64(3 * dim);
    ws.matReal = pool.allocF64(dim * dim);
    ws.arMat = pool.allocF64(dim * dim);
    ws.aiMat = pool.allocF64(dim * dim);
    ws.pivReal = pool.allocI32(dim);
    ws.pivCmp = pool.allocI32(dim);
    ws.scratch = pool.allocF64(5 * dim);
    ws.isDiff = pool.allocU8(dim);
    return ws;
  }

  fn resetStages(self: ptr<Radau5Workspace>): void {
    for (let i: i32 = 0; i < 3 * self.n; i += 1) self.z[i] = 0.0;
  }

  fn factorDecoupled(self: ptr<Radau5Workspace>, h: f64, hasMass: bool, mPtr: ptr<f64>, jPtr: ptr<f64>): bool {
    return radau5FactorDecoupledKernel(self, h, hasMass, mPtr, jPtr);
  }

  fn evalStageY(self: ptr<Radau5Workspace>, stage: i32, yPtr: ptr<f64>, outY: ptr<f64>): void {
    let off: i32 = stage * self.n;
    for (let i: i32 = 0; i < self.n; i += 1) outY[i] = yPtr[i] + self.z[off + i];
  }

  fn stageResidual(self: ptr<Radau5Workspace>, h: f64, hasMass: bool, mPtr: ptr<f64>): f64 {
    return radau5StageResidualKernel(self, h, hasMass, mPtr);
  }

  fn newtonSolveAndUpdate(self: ptr<Radau5Workspace>, yPtr: ptr<f64>): f64 {
    return radau5NewtonUpdateKernel(self, yPtr);
  }

  fn errorEstimate(self: ptr<Radau5Workspace>, h: f64, hasMass: bool, mPtr: ptr<f64>, f0Ptr: ptr<f64>, yPtr: ptr<f64>): f64 {
    return radau5ErrorEstimateKernel(self, h, hasMass, mPtr, f0Ptr, yPtr);
  }

  fn acceptStep(self: ptr<Radau5Workspace>, yPtr: ptr<f64>): void {
    let off2: i32 = 2 * self.n;
    for (let i: i32 = 0; i < self.n; i += 1) yPtr[i] = yPtr[i] + self.z[off2 + i];
  }
}

@no_gc
export fn radau5FactorDecoupledKernel(
  ws: ptr<Radau5Workspace>,
  h: f64,
  hasMass: bool,
  mPtr: ptr<f64>,
  jPtr: ptr<f64>
): bool {
  let n: i32 = ws.n;
  for (let r: i32 = 0; r < n; r += 1) {
    for (let c: i32 = 0; c < n; c += 1) {
      let idx: i32 = r * n + c;
      let mVal: f64 = hasMass ? mPtr[idx] : (r == c ? 1.0 : 0.0);
      let hJ: f64 = h * jPtr[idx];
      ws.matReal[idx] = RADAU5_GAMMA * mVal - hJ;
      ws.arMat[idx] = RADAU5_ALPHA * mVal - hJ;
      ws.aiMat[idx] = -RADAU5_BETA * mVal;
    }
  }
  if (!luFactorF64(n, ws.matReal, ws.pivReal)) return false;
  return radau5ComplexLuFactor(n, ws.arMat, ws.aiMat, ws.pivCmp);
}

@no_gc
export fn radau5StageResidualKernel(ws: ptr<Radau5Workspace>, h: f64, hasMass: bool, mPtr: ptr<f64>): f64 {
  let n: i32 = ws.n;
  let maxR: f64 = 0.0;
  for (let r: i32 = 0; r < n; r += 1) {
    let mz0: f64 = 0.0;
    let mz1: f64 = 0.0;
    let mz2: f64 = 0.0;
    if (hasMass) {
      let rowOff: i32 = r * n;
      for (let c: i32 = 0; c < n; c += 1) {
        let mrc: f64 = mPtr[rowOff + c];
        mz0 += mrc * ws.z[c];
        mz1 += mrc * ws.z[n + c];
        mz2 += mrc * ws.z[2 * n + c];
      }
    } else {
      mz0 = ws.z[r];
      mz1 = ws.z[n + r];
      mz2 = ws.z[2 * n + r];
    }
    let res0: f64 = RADAU5_W00 * mz0 + RADAU5_W01 * mz1 + RADAU5_W02 * mz2 - h * ws.fAll[r];
    let res1: f64 = RADAU5_W10 * mz0 + RADAU5_W11 * mz1 + RADAU5_W12 * mz2 - h * ws.fAll[n + r];
    let res2: f64 = RADAU5_W20 * mz0 + RADAU5_W21 * mz1 + RADAU5_W22 * mz2 - h * ws.fAll[2 * n + r];
    ws.rAll[r] = res0;
    ws.rAll[n + r] = res1;
    ws.rAll[2 * n + r] = res2;
    maxR = fmax(maxR, fmax(fabs(res0), fmax(fabs(res1), fabs(res2))));
  }
  return maxR;
}

@no_gc
export fn radau5NewtonUpdateKernel(ws: ptr<Radau5Workspace>, yPtr: ptr<f64>): f64 {
  let n: i32 = ws.n;
  let dw1: ptr<f64> = ws.scratch;
  let br: ptr<f64> = ((ws.scratch as usize) + ((n * 8) as usize)) as ptr<f64>;
  let bi: ptr<f64> = ((ws.scratch as usize) + ((2 * n * 8) as usize)) as ptr<f64>;
  let tmpR: ptr<f64> = ((ws.scratch as usize) + ((3 * n * 8) as usize)) as ptr<f64>;
  let tmpI: ptr<f64> = ((ws.scratch as usize) + ((4 * n * 8) as usize)) as ptr<f64>;

  // Use tmpR temporarily for RHS of real block so luSolveF64(out = dw1) works cleanly
  for (let r: i32 = 0; r < n; r += 1) {
    let r0: f64 = ws.rAll[r];
    let r1: f64 = ws.rAll[n + r];
    let r2: f64 = ws.rAll[2 * n + r];
    tmpR[r] = -(RADAU5_TI00 * r0 + RADAU5_TI01 * r1 + RADAU5_TI02 * r2);
    br[r] = -(RADAU5_TI10 * r0 + RADAU5_TI11 * r1 + RADAU5_TI12 * r2);
    bi[r] = -(RADAU5_TI20 * r0 + RADAU5_TI21 * r1 + RADAU5_TI22 * r2);
  }
  luSolveF64(n, ws.matReal, ws.pivReal, tmpR, dw1);
  radau5ComplexLuSolve(n, ws.arMat, ws.aiMat, ws.pivCmp, br, bi, tmpR, tmpI);

  let maxNormDelta: f64 = 0.0;
  for (let r: i32 = 0; r < n; r += 1) {
    let w1: f64 = dw1[r];
    let w2: f64 = br[r];
    let w3: f64 = bi[r];
    let d0: f64 = RADAU5_T00 * w1 + RADAU5_T01 * w2 + RADAU5_T02 * w3;
    let d1: f64 = RADAU5_T10 * w1 + RADAU5_T11 * w2 + RADAU5_T12 * w3;
    let d2: f64 = RADAU5_T20 * w1 + RADAU5_T21 * w2 + RADAU5_T22 * w3;
    ws.z[r] += d0;
    ws.z[n + r] += d1;
    ws.z[2 * n + r] += d2;
    let stMax: f64 = fmax(fabs(yPtr[r] + ws.z[r]), fmax(fabs(yPtr[r] + ws.z[n + r]), fabs(yPtr[r] + ws.z[2 * n + r])));
    let sc: f64 = ws.atol + ws.rtol * stMax;
    let dMax: f64 = fmax(fabs(d0), fmax(fabs(d1), fabs(d2)));
    let ratio: f64 = dMax / sc;
    if (ratio > maxNormDelta) maxNormDelta = ratio;
  }
  return maxNormDelta;
}

@no_gc
export fn radau5ErrorEstimateKernel(
  ws: ptr<Radau5Workspace>,
  h: f64,
  hasMass: bool,
  mPtr: ptr<f64>,
  f0Ptr: ptr<f64>,
  yPtr: ptr<f64>
): f64 {
  let n: i32 = ws.n;
  let ez: ptr<f64> = ws.scratch;
  let rhs: ptr<f64> = ((ws.scratch as usize) + ((n * 8) as usize)) as ptr<f64>;
  let errVec: ptr<f64> = ((ws.scratch as usize) + ((2 * n * 8) as usize)) as ptr<f64>;

  for (let r: i32 = 0; r < n; r += 1) {
    ez[r] = RADAU5_E1 * ws.z[r] + RADAU5_E2 * ws.z[n + r] + RADAU5_E3 * ws.z[2 * n + r];
  }
  for (let r: i32 = 0; r < n; r += 1) {
    if (hasMass) {
      let mEz: f64 = 0.0;
      let rowNorm: f64 = 0.0;
      let rowOff: i32 = r * n;
      for (let c: i32 = 0; c < n; c += 1) {
        let mrc: f64 = mPtr[rowOff + c];
        rowNorm += fabs(mrc);
        mEz += mrc * ez[c];
      }
      if (rowNorm > 0.0) {
        ws.isDiff[r] = 1 as u8;
        rhs[r] = h * f0Ptr[r] + mEz;
      } else {
        ws.isDiff[r] = 0 as u8;
        rhs[r] = 0.0;
      }
    } else {
      ws.isDiff[r] = 1 as u8;
      rhs[r] = h * f0Ptr[r] + ez[r];
    }
  }
  luSolveF64(n, ws.matReal, ws.pivReal, rhs, errVec);

  let errSq: f64 = 0.0;
  let diffCnt: i32 = 0;
  for (let r: i32 = 0; r < n; r += 1) {
    if ((ws.isDiff[r] as i32) == 0) continue;
    diffCnt += 1;
    let yr: f64 = yPtr[r];
    let yNewR: f64 = yr + ws.z[2 * n + r];
    let sc: f64 = ws.atol + ws.rtol * fmax(fabs(yr), fabs(yNewR));
    let ratio: f64 = errVec[r] / sc;
    errSq += ratio * ratio;
  }
  return diffCnt > 0 ? sqrtF64(errSq / (diffCnt as f64)) : 0.0;
}

// ============================================================================
// 6. Rodas4P (6-Stage, Order 4) L-Stable Rosenbrock-W Solver
// ============================================================================

export struct Rodas4PWorkspace {
  n: i32;
  atol: f64;
  rtol: f64;
  kBuf: ptr<f64>;   // 6 * n
  mkBuf: ptr<f64>;  // 5 * n
  yStage: ptr<f64>; // n
  rhs: ptr<f64>;    // n
  wMat: ptr<f64>;   // n * n
  piv: ptr<i32>;    // n

  fn create(pool: ptr<ScratchPool>, n: i32, atol: f64, rtol: f64): ptr<Rodas4PWorkspace> {
    let dim: i32 = n > 0 ? n : 1;
    let ws: ptr<Rodas4PWorkspace> = pool.allocBytes(sizeof(Rodas4PWorkspace) as i32) as ptr<Rodas4PWorkspace>;
    ws.n = dim;
    ws.atol = atol;
    ws.rtol = rtol;
    ws.kBuf = pool.allocF64(6 * dim);
    ws.mkBuf = pool.allocF64(5 * dim);
    ws.yStage = pool.allocF64(dim);
    ws.rhs = pool.allocF64(dim);
    ws.wMat = pool.allocF64(dim * dim);
    ws.piv = pool.allocI32(dim);
    return ws;
  }

  fn assembleAndFactor(self: ptr<Rodas4PWorkspace>, h: f64, hasMass: bool, mPtr: ptr<f64>, jPtr: ptr<f64>): bool {
    return rodas4pAssembleFactorKernel(self, 1.0 / (RODAS4P_GAMMA * h), hasMass, mPtr, jPtr);
  }

  fn stageStep(
    self: ptr<Rodas4PWorkspace>,
    stage: i32,
    h: f64,
    hasMass: bool,
    mPtr: ptr<f64>,
    yPtr: ptr<f64>,
    fStagePtr: ptr<f64>,
    dfdtPtr: ptr<f64>
  ): bool {
    return rodas4pStageKernel(self, stage, h, hasMass, mPtr, yPtr, fStagePtr, dfdtPtr);
  }

  fn errorNormAndFinish(self: ptr<Rodas4PWorkspace>, yPtr: ptr<f64>, yNewOut: ptr<f64>): f64 {
    return rodas4pFinishKernel(self, yPtr, yNewOut);
  }

  fn interpolate(self: ptr<Rodas4PWorkspace>, theta: f64, y0Ptr: ptr<f64>, outPtr: ptr<f64>): void {
    rodas4pInterpKernel(self, theta, y0Ptr, outPtr);
  }
}

@no_gc
fn applyMassVec(n: i32, mPtr: ptr<f64>, x: ptr<f64>, out: ptr<f64>): void {
  for (let r: i32 = 0; r < n; r += 1) {
    let s: f64 = 0.0;
    let rowOff: i32 = r * n;
    for (let c: i32 = 0; c < n; c += 1) s += mPtr[rowOff + c] * x[c];
    out[r] = s;
  }
}

@no_gc
export fn rodas4pAssembleFactorKernel(
  ws: ptr<Rodas4PWorkspace>,
  invGammaH: f64,
  hasMass: bool,
  mPtr: ptr<f64>,
  jPtr: ptr<f64>
): bool {
  let n: i32 = ws.n;
  for (let r: i32 = 0; r < n; r += 1) {
    for (let c: i32 = 0; c < n; c += 1) {
      let idx: i32 = r * n + c;
      let mVal: f64 = hasMass ? mPtr[idx] : (r == c ? 1.0 : 0.0);
      ws.wMat[idx] = invGammaH * mVal - jPtr[idx];
    }
  }
  return luFactorF64(n, ws.wMat, ws.piv);
}

@no_gc
export fn rodas4pStageKernel(
  ws: ptr<Rodas4PWorkspace>,
  stage: i32,
  h: f64,
  hasMass: bool,
  mPtr: ptr<f64>,
  yPtr: ptr<f64>,
  fStage: ptr<f64>,
  dfdt: ptr<f64>
): bool {
  let n: i32 = ws.n;
  let k1: ptr<f64> = ws.kBuf;
  let k2: ptr<f64> = ((ws.kBuf as usize) + ((n * 8) as usize)) as ptr<f64>;
  let k3: ptr<f64> = ((ws.kBuf as usize) + ((2 * n * 8) as usize)) as ptr<f64>;
  let k4: ptr<f64> = ((ws.kBuf as usize) + ((3 * n * 8) as usize)) as ptr<f64>;
  let k5: ptr<f64> = ((ws.kBuf as usize) + ((4 * n * 8) as usize)) as ptr<f64>;
  let k6: ptr<f64> = ((ws.kBuf as usize) + ((5 * n * 8) as usize)) as ptr<f64>;

  let mkBase: usize = hasMass ? (ws.mkBuf as usize) : (ws.kBuf as usize);
  let mk1: ptr<f64> = mkBase as ptr<f64>;
  let mk2: ptr<f64> = (mkBase + ((n * 8) as usize)) as ptr<f64>;
  let mk3: ptr<f64> = (mkBase + ((2 * n * 8) as usize)) as ptr<f64>;
  let mk4: ptr<f64> = (mkBase + ((3 * n * 8) as usize)) as ptr<f64>;
  let mk5: ptr<f64> = (mkBase + ((4 * n * 8) as usize)) as ptr<f64>;

  let invH: f64 = 1.0 / h;
  if (stage == 1) {
    for (let i: i32 = 0; i < n; i += 1) ws.rhs[i] = fStage[i] + h * R4P_D1 * dfdt[i];
    luSolveF64(n, ws.wMat, ws.piv, ws.rhs, k1);
    if (hasMass) applyMassVec(n, mPtr, k1, mk1);
    for (let i: i32 = 0; i < n; i += 1) ws.yStage[i] = yPtr[i] + R4P_A21 * k1[i];
    return true;
  }
  if (stage == 2) {
    for (let i: i32 = 0; i < n; i += 1) ws.rhs[i] = fStage[i] + invH * R4P_C21 * mk1[i] + h * R4P_D2 * dfdt[i];
    luSolveF64(n, ws.wMat, ws.piv, ws.rhs, k2);
    if (hasMass) applyMassVec(n, mPtr, k2, mk2);
    for (let i: i32 = 0; i < n; i += 1) ws.yStage[i] = yPtr[i] + R4P_A31 * k1[i] + R4P_A32 * k2[i];
    return true;
  }
  if (stage == 3) {
    for (let i: i32 = 0; i < n; i += 1) ws.rhs[i] = fStage[i] + invH * (R4P_C31 * mk1[i] + R4P_C32 * mk2[i]) + h * R4P_D3 * dfdt[i];
    luSolveF64(n, ws.wMat, ws.piv, ws.rhs, k3);
    if (hasMass) applyMassVec(n, mPtr, k3, mk3);
    for (let i: i32 = 0; i < n; i += 1) ws.yStage[i] = yPtr[i] + R4P_A41 * k1[i] + R4P_A42 * k2[i] + R4P_A43 * k3[i];
    return true;
  }
  if (stage == 4) {
    for (let i: i32 = 0; i < n; i += 1) {
      ws.rhs[i] = fStage[i] + invH * (R4P_C41 * mk1[i] + R4P_C42 * mk2[i] + R4P_C43 * mk3[i]) + h * R4P_D4 * dfdt[i];
    }
    luSolveF64(n, ws.wMat, ws.piv, ws.rhs, k4);
    if (hasMass) applyMassVec(n, mPtr, k4, mk4);
    for (let i: i32 = 0; i < n; i += 1) {
      ws.yStage[i] = yPtr[i] + R4P_A51 * k1[i] + R4P_A52 * k2[i] + R4P_A53 * k3[i] + R4P_A54 * k4[i];
    }
    return true;
  }
  if (stage == 5) {
    for (let i: i32 = 0; i < n; i += 1) {
      ws.rhs[i] = fStage[i] + invH * (R4P_C51 * mk1[i] + R4P_C52 * mk2[i] + R4P_C53 * mk3[i] + R4P_C54 * mk4[i]);
    }
    luSolveF64(n, ws.wMat, ws.piv, ws.rhs, k5);
    if (hasMass) applyMassVec(n, mPtr, k5, mk5);
    for (let i: i32 = 0; i < n; i += 1) ws.yStage[i] = ws.yStage[i] + k5[i];
    return true;
  }
  if (stage == 6) {
    for (let i: i32 = 0; i < n; i += 1) {
      ws.rhs[i] = fStage[i] + invH * (R4P_C61 * mk1[i] + R4P_C62 * mk2[i] + R4P_C63 * mk3[i] + R4P_C64 * mk4[i] + R4P_C65 * mk5[i]);
    }
    luSolveF64(n, ws.wMat, ws.piv, ws.rhs, k6);
    return true;
  }
  return false;
}

@no_gc
export fn rodas4pFinishKernel(ws: ptr<Rodas4PWorkspace>, yPtr: ptr<f64>, yNewOut: ptr<f64>): f64 {
  let n: i32 = ws.n;
  let k6: ptr<f64> = ((ws.kBuf as usize) + ((5 * n * 8) as usize)) as ptr<f64>;
  let errSq: f64 = 0.0;
  for (let i: i32 = 0; i < n; i += 1) {
    let err: f64 = k6[i];
    let yn: f64 = ws.yStage[i] + err;
    if (!isFiniteF64(yn)) return INF_POS;
    yNewOut[i] = yn;
    let sc: f64 = ws.atol + ws.rtol * fmax(fabs(yPtr[i]), fabs(yn));
    let r: f64 = fabs(err) / sc;
    errSq += r * r;
  }
  return sqrtF64(errSq / (n as f64));
}

@no_gc
export fn rodas4pInterpKernel(ws: ptr<Rodas4PWorkspace>, theta: f64, y0Ptr: ptr<f64>, outPtr: ptr<f64>): void {
  let n: i32 = ws.n;
  let th2: f64 = theta * theta;
  let th3: f64 = th2 * theta;
  let b1: f64 = theta + th2 * (-R4P_D21 - R4P_D31) + th3 * R4P_D31;
  let b2: f64 = th2 * (-R4P_D22 - R4P_D32) + th3 * R4P_D32;
  let b3: f64 = th2 * (-R4P_D23 - R4P_D33) + th3 * R4P_D33;
  let b4: f64 = th2 * (-R4P_D24 - R4P_D34) + th3 * R4P_D34;
  let b5: f64 = th2 * (-R4P_D25 - R4P_D35) + th3 * R4P_D35;
  let k1: ptr<f64> = ws.kBuf;
  let k2: ptr<f64> = ((ws.kBuf as usize) + ((n * 8) as usize)) as ptr<f64>;
  let k3: ptr<f64> = ((ws.kBuf as usize) + ((2 * n * 8) as usize)) as ptr<f64>;
  let k4: ptr<f64> = ((ws.kBuf as usize) + ((3 * n * 8) as usize)) as ptr<f64>;
  let k5: ptr<f64> = ((ws.kBuf as usize) + ((4 * n * 8) as usize)) as ptr<f64>;
  for (let i: i32 = 0; i < n; i += 1) {
    outPtr[i] = y0Ptr[i] + b1 * k1[i] + b2 * k2[i] + b3 * k3[i] + b4 * k4[i] + b5 * k5[i];
  }
}

// ============================================================================
// 7. TR-BDF2 Composite L-Stable Stiff Solver
// ============================================================================

export struct TrBdf2Workspace {
  n: i32;
  atol: f64;
  rtol: f64;
  wMat: ptr<f64>;   // n * n
  piv: ptr<i32>;    // n
  rhs: ptr<f64>;    // n
  delta: ptr<f64>;  // n
  diff: ptr<f64>;   // n
  yGamma: ptr<f64>; // n
  fGamma: ptr<f64>; // n
  yNew: ptr<f64>;   // n
  fNew: ptr<f64>;   // n

  fn create(pool: ptr<ScratchPool>, n: i32, atol: f64, rtol: f64): ptr<TrBdf2Workspace> {
    let dim: i32 = n > 0 ? n : 1;
    let ws: ptr<TrBdf2Workspace> = pool.allocBytes(sizeof(TrBdf2Workspace) as i32) as ptr<TrBdf2Workspace>;
    ws.n = dim;
    ws.atol = atol;
    ws.rtol = rtol;
    ws.wMat = pool.allocF64(dim * dim);
    ws.piv = pool.allocI32(dim);
    ws.rhs = pool.allocF64(dim);
    ws.delta = pool.allocF64(dim);
    ws.diff = pool.allocF64(dim);
    ws.yGamma = pool.allocF64(dim);
    ws.fGamma = pool.allocF64(dim);
    ws.yNew = pool.allocF64(dim);
    ws.fNew = pool.allocF64(dim);
    return ws;
  }

  fn assembleAndFactor(self: ptr<TrBdf2Workspace>, h: f64, hasMass: bool, mPtr: ptr<f64>, jPtr: ptr<f64>): bool {
    return trbdf2AssembleFactorKernel(self, TRBDF2_D * h, hasMass, mPtr, jPtr);
  }

  fn trStageNewtonStep(self: ptr<TrBdf2Workspace>, h: f64, hasMass: bool, mPtr: ptr<f64>, y0Ptr: ptr<f64>, f0Ptr: ptr<f64>): f64 {
    return trbdf2TrStageKernel(self, TRBDF2_D * h, hasMass, mPtr, y0Ptr, f0Ptr);
  }

  fn bdf2StageNewtonStep(self: ptr<TrBdf2Workspace>, h: f64, hasMass: bool, mPtr: ptr<f64>, y0Ptr: ptr<f64>): f64 {
    return trbdf2Bdf2StageKernel(self, TRBDF2_D * h, hasMass, mPtr, y0Ptr);
  }

  fn errorEstimate(self: ptr<TrBdf2Workspace>, h: f64, y0Ptr: ptr<f64>, f0Ptr: ptr<f64>): f64 {
    return trbdf2ErrorEstKernel(self, h, y0Ptr, f0Ptr);
  }
}

@no_gc
export fn trbdf2AssembleFactorKernel(
  ws: ptr<TrBdf2Workspace>,
  dh: f64,
  hasMass: bool,
  mPtr: ptr<f64>,
  jPtr: ptr<f64>
): bool {
  let n: i32 = ws.n;
  for (let r: i32 = 0; r < n; r += 1) {
    for (let c: i32 = 0; c < n; c += 1) {
      let idx: i32 = r * n + c;
      let mVal: f64 = hasMass ? mPtr[idx] : (r == c ? 1.0 : 0.0);
      ws.wMat[idx] = mVal - dh * jPtr[idx];
    }
  }
  return luFactorF64(n, ws.wMat, ws.piv);
}

@no_gc
export fn trbdf2TrStageKernel(
  ws: ptr<TrBdf2Workspace>,
  dh: f64,
  hasMass: bool,
  mPtr: ptr<f64>,
  y0Ptr: ptr<f64>,
  f0Ptr: ptr<f64>
): f64 {
  let n: i32 = ws.n;
  for (let i: i32 = 0; i < n; i += 1) ws.diff[i] = ws.yGamma[i] - y0Ptr[i];
  for (let i: i32 = 0; i < n; i += 1) {
    let my: f64 = ws.diff[i];
    if (hasMass) {
      my = 0.0;
      let rowOff: i32 = i * n;
      for (let j: i32 = 0; j < n; j += 1) my += mPtr[rowOff + j] * ws.diff[j];
    }
    ws.rhs[i] = -(my - dh * (f0Ptr[i] + ws.fGamma[i]));
  }
  luSolveF64(n, ws.wMat, ws.piv, ws.rhs, ws.delta);
  let maxDelta: f64 = 0.0;
  for (let i: i32 = 0; i < n; i += 1) {
    ws.yGamma[i] += ws.delta[i];
    let tol: f64 = ws.atol + ws.rtol * fabs(ws.yGamma[i]);
    let ratio: f64 = fabs(ws.delta[i]) / tol;
    if (!isFiniteF64(ratio)) return INF_POS;
    if (ratio > maxDelta) maxDelta = ratio;
  }
  return maxDelta;
}

@no_gc
export fn trbdf2Bdf2StageKernel(
  ws: ptr<TrBdf2Workspace>,
  dh: f64,
  hasMass: bool,
  mPtr: ptr<f64>,
  y0Ptr: ptr<f64>
): f64 {
  let n: i32 = ws.n;
  let g: f64 = TRBDF2_GAMMA;
  let cGamma: f64 = 1.0 / (g * (2.0 - g));
  let c0: f64 = ((1.0 - g) * (1.0 - g)) / (g * (2.0 - g));
  for (let i: i32 = 0; i < n; i += 1) {
    ws.diff[i] = ws.yNew[i] - cGamma * ws.yGamma[i] + c0 * y0Ptr[i];
  }
  for (let i: i32 = 0; i < n; i += 1) {
    let my: f64 = ws.diff[i];
    if (hasMass) {
      my = 0.0;
      let rowOff: i32 = i * n;
      for (let j: i32 = 0; j < n; j += 1) my += mPtr[rowOff + j] * ws.diff[j];
    }
    ws.rhs[i] = -(my - dh * ws.fNew[i]);
  }
  luSolveF64(n, ws.wMat, ws.piv, ws.rhs, ws.delta);
  let maxDelta: f64 = 0.0;
  for (let i: i32 = 0; i < n; i += 1) {
    ws.yNew[i] += ws.delta[i];
    let tol: f64 = ws.atol + ws.rtol * fabs(ws.yNew[i]);
    let ratio: f64 = fabs(ws.delta[i]) / tol;
    if (!isFiniteF64(ratio)) return INF_POS;
    if (ratio > maxDelta) maxDelta = ratio;
  }
  return maxDelta;
}

@no_gc
export fn trbdf2ErrorEstKernel(ws: ptr<TrBdf2Workspace>, h: f64, y0Ptr: ptr<f64>, f0Ptr: ptr<f64>): f64 {
  let n: i32 = ws.n;
  let g: f64 = TRBDF2_GAMMA;
  let kErrScale: f64 = fabs((3.0 * g * g - 4.0 * g + 2.0) / (6.0 * (2.0 - g))) * h;
  let oneMinusG: f64 = 1.0 - g;
  let maxRatio: f64 = 0.0;
  for (let i: i32 = 0; i < n; i += 1) {
    let errI: f64 = kErrScale * fabs(oneMinusG * f0Ptr[i] - ws.fGamma[i] + g * ws.fNew[i]);
    let sc: f64 = ws.atol + ws.rtol * fmax(fabs(y0Ptr[i]), fabs(ws.yNew[i]));
    let r: f64 = errI / sc;
    if (!isFiniteF64(r)) return INF_POS;
    if (r > maxRatio) maxRatio = r;
  }
  return maxRatio;
}

// ============================================================================
// 8. IMEX KenCarp4 (ARK4(3)6L[2]SA)
// ============================================================================

export struct KenCarp4Workspace {
  n: i32;
  atol: f64;
  rtol: f64;
  kImp: ptr<f64>;     // 6 * n
  kExp: ptr<f64>;     // 6 * n
  rhsKnown: ptr<f64>; // n
  uStage: ptr<f64>;   // n
  fStage: ptr<f64>;   // n
  resVec: ptr<f64>;   // n
  delta: ptr<f64>;    // n
  wMat: ptr<f64>;     // n * n
  piv: ptr<i32>;      // n

  fn create(pool: ptr<ScratchPool>, n: i32, atol: f64, rtol: f64): ptr<KenCarp4Workspace> {
    let dim: i32 = n > 0 ? n : 1;
    let ws: ptr<KenCarp4Workspace> = pool.allocBytes(sizeof(KenCarp4Workspace) as i32) as ptr<KenCarp4Workspace>;
    ws.n = dim;
    ws.atol = atol;
    ws.rtol = rtol;
    ws.kImp = pool.allocF64(6 * dim);
    ws.kExp = pool.allocF64(6 * dim);
    ws.rhsKnown = pool.allocF64(dim);
    ws.uStage = pool.allocF64(dim);
    ws.fStage = pool.allocF64(dim);
    ws.resVec = pool.allocF64(dim);
    ws.delta = pool.allocF64(dim);
    ws.wMat = pool.allocF64(dim * dim);
    ws.piv = pool.allocI32(dim);
    return ws;
  }

  fn assembleAndFactor(self: ptr<KenCarp4Workspace>, h: f64, jStiffPtr: ptr<f64>): bool {
    return kencarp4FactorKernel(self, h, jStiffPtr);
  }

  fn prepareStage(self: ptr<KenCarp4Workspace>, s: i32, h: f64, yPtr: ptr<f64>): void {
    kencarp4PrepareStageKernel(self, s, h, yPtr);
  }

  fn newtonStepStage(self: ptr<KenCarp4Workspace>, h: f64): f64 {
    return kencarp4NewtonStageKernel(self, h);
  }

  fn finishStep(self: ptr<KenCarp4Workspace>, h: f64, yPtr: ptr<f64>, yNewOut: ptr<f64>): f64 {
    return kencarp4FinishKernel(self, h, yPtr, yNewOut);
  }
}

@no_gc
export fn kencarp4FactorKernel(ws: ptr<KenCarp4Workspace>, h: f64, jStiff: ptr<f64>): bool {
  let n: i32 = ws.n;
  let hGamma: f64 = h * KENCARP4_GAMMA;
  for (let r: i32 = 0; r < n; r += 1) {
    for (let c: i32 = 0; c < n; c += 1) {
      let idx: i32 = r * n + c;
      ws.wMat[idx] = (r == c ? 1.0 : 0.0) - hGamma * jStiff[idx];
    }
  }
  return luFactorF64(n, ws.wMat, ws.piv);
}

@no_gc
export fn kencarp4PrepareStageKernel(ws: ptr<KenCarp4Workspace>, s: i32, h: f64, yPtr: ptr<f64>): void {
  let n: i32 = ws.n;
  let hGamma: f64 = h * KENCARP4_GAMMA;
  for (let i: i32 = 0; i < n; i += 1) {
    let sum: f64 = 0.0;
    for (let j: i32 = 0; j < s; j += 1) {
      sum += kencarp4AImp(s, j) * ws.kImp[j * n + i] + kencarp4AExp(s, j) * ws.kExp[j * n + i];
    }
    let rk: f64 = yPtr[i] + h * sum;
    ws.rhsKnown[i] = rk;
    ws.uStage[i] = rk + hGamma * ws.kImp[(s - 1) * n + i];
  }
}

@no_gc
export fn kencarp4NewtonStageKernel(ws: ptr<KenCarp4Workspace>, h: f64): f64 {
  let n: i32 = ws.n;
  let hGamma: f64 = h * KENCARP4_GAMMA;
  for (let i: i32 = 0; i < n; i += 1) {
    ws.resVec[i] = -(ws.uStage[i] - hGamma * ws.fStage[i] - ws.rhsKnown[i]);
  }
  luSolveF64(n, ws.wMat, ws.piv, ws.resVec, ws.delta);
  let maxDelta: f64 = 0.0;
  for (let i: i32 = 0; i < n; i += 1) {
    ws.uStage[i] += ws.delta[i];
    let sc: f64 = ws.atol + ws.rtol * fabs(ws.uStage[i]);
    let ratio: f64 = fabs(ws.delta[i]) / sc;
    if (!isFiniteF64(ratio)) return INF_POS;
    if (ratio > maxDelta) maxDelta = ratio;
  }
  return maxDelta;
}

@no_gc
export fn kencarp4FinishKernel(ws: ptr<KenCarp4Workspace>, h: f64, yPtr: ptr<f64>, yNewOut: ptr<f64>): f64 {
  let n: i32 = ws.n;
  let errSq: f64 = 0.0;
  for (let i: i32 = 0; i < n; i += 1) {
    let sumB: f64 = 0.0;
    let sumBH: f64 = 0.0;
    for (let s: i32 = 0; s < 6; s += 1) {
      let kTot: f64 = ws.kImp[s * n + i] + ws.kExp[s * n + i];
      sumB += kencarp4B(s) * kTot;
      sumBH += kencarp4BHat(s) * kTot;
    }
    let yn: f64 = yPtr[i] + h * sumB;
    let yh: f64 = yPtr[i] + h * sumBH;
    yNewOut[i] = yn;
    let sc: f64 = ws.atol + ws.rtol * fmax(fabs(yPtr[i]), fabs(yn));
    let r: f64 = (yn - yh) / sc;
    errSq += r * r;
  }
  return sqrtF64(errSq / (n as f64));
}

// ============================================================================
// 9. SPRK Symplectic Partitioned Runge-Kutta (Verlet, Ruth3, Forest-Ruth4)
// ============================================================================

export struct SprkWorkspace {
  d: i32;      // number of coordinate/momentum pairs
  order: i32;  // 2 (Verlet), 3 (Ruth3), 4 (Forest-Ruth4)
  phase: i32;  // even = evaluate P (kick), odd = evaluate Q (drift)
  subStage: i32;
  t: f64;
  dt: f64;
  evalT: f64;
  needQ: bool; // true => caller fills evalF from fQ(evalT, p, q); false => fP(evalT, q, p)
  qPtr: ptr<f64>;
  pPtr: ptr<f64>;
  evalF: ptr<f64>;

  fn create(pool: ptr<ScratchPool>, d: i32, order: i32): ptr<SprkWorkspace> {
    let dim: i32 = d > 0 ? d : 1;
    let ws: ptr<SprkWorkspace> = pool.allocBytes(sizeof(SprkWorkspace) as i32) as ptr<SprkWorkspace>;
    ws.d = dim;
    ws.order = (order == 2 || order == 3) ? order : 4;
    ws.evalF = pool.allocF64(dim);
    return ws;
  }

  fn beginStep(self: ptr<SprkWorkspace>, t: f64, dt: f64, qPtr: ptr<f64>, pPtr: ptr<f64>): void {
    self.t = t;
    self.dt = dt;
    self.qPtr = qPtr;
    self.pPtr = pPtr;
    self.subStage = 0;
    self.evalT = t;
    if (self.order == 2) {
      // Verlet starts with half-kick: evalP(t, q, p)
      self.phase = 0;
      self.needQ = false;
    } else {
      // Ruth3 & Forest-Ruth4 start with drift: evalQ(t, p, q)
      self.phase = 1;
      self.needQ = true;
    }
  }

  fn advance(self: ptr<SprkWorkspace>): bool {
    return sprkAdvanceKernel(self);
  }
}

@no_gc
export fn sprkAdvanceKernel(ws: ptr<SprkWorkspace>): bool {
  let d: i32 = ws.d;
  let h: f64 = ws.dt;
  if (ws.order == 2) {
    if (ws.phase == 0) {
      let halfH: f64 = 0.5 * h;
      for (let i: i32 = 0; i < d; i += 1) ws.pPtr[i] += halfH * ws.evalF[i];
      ws.phase = 1;
      ws.needQ = true;
      ws.evalT = ws.t + halfH;
      return true;
    }
    if (ws.phase == 1) {
      for (let i: i32 = 0; i < d; i += 1) ws.qPtr[i] += h * ws.evalF[i];
      ws.phase = 2;
      ws.needQ = false;
      ws.evalT = ws.t + h;
      return true;
    }
    let halfH: f64 = 0.5 * h;
    for (let i: i32 = 0; i < d; i += 1) ws.pPtr[i] += halfH * ws.evalF[i];
    ws.t += h;
    return false;
  }

  let maxStage: i32 = ws.order == 3 ? 3 : 4;
  let s: i32 = ws.subStage;
  let ci: f64 = ws.order == 3 ? sprkRuth3C(s) : sprkForestRuth4C(s);
  let di: f64 = ws.order == 3 ? sprkRuth3D(s) : sprkForestRuth4D(s);

  if (ws.needQ) {
    for (let i: i32 = 0; i < d; i += 1) ws.qPtr[i] += h * ci * ws.evalF[i];
    ws.evalT += h * ci;
    if (fabs(di) > 0.0) {
      ws.needQ = false;
      return true;
    }
    // Skip zero-weight kick stage (e.g. d_3 = 0 in Forest-Ruth4)
    ws.subStage += 1;
    if (ws.subStage < maxStage) {
      ws.needQ = true;
      return true;
    }
    ws.t += h;
    return false;
  } else {
    for (let i: i32 = 0; i < d; i += 1) ws.pPtr[i] += h * di * ws.evalF[i];
    ws.subStage += 1;
    if (ws.subStage < maxStage) {
      ws.needQ = true;
      return true;
    }
    ws.t += h;
    return false;
  }
}

// ============================================================================
// 10. DDE Continuous Hermite History Ring Buffer (Method of Steps / NDDE)
// ============================================================================

export struct DdeHistoryRing {
  cap: i32;
  len: i32;
  head: i32;
  nVars: i32;
  tStart: ptr<f64>;
  tEnd: ptr<f64>;
  yStart: ptr<f64>; // cap * nVars
  yEnd: ptr<f64>;   // cap * nVars
  kStart: ptr<f64>; // cap * nVars
  kEnd: ptr<f64>;   // cap * nVars

  fn create(pool: ptr<ScratchPool>, cap: i32, nVars: i32): ptr<DdeHistoryRing> {
    let c: i32 = cap > 8 ? cap : 8;
    let nv: i32 = nVars > 0 ? nVars : 1;
    let r: ptr<DdeHistoryRing> = pool.allocBytes(sizeof(DdeHistoryRing) as i32) as ptr<DdeHistoryRing>;
    r.cap = c;
    r.len = 0;
    r.head = 0;
    r.nVars = nv;
    r.tStart = pool.allocF64(c);
    r.tEnd = pool.allocF64(c);
    r.yStart = pool.allocF64(c * nv);
    r.yEnd = pool.allocF64(c * nv);
    r.kStart = pool.allocF64(c * nv);
    r.kEnd = pool.allocF64(c * nv);
    return r;
  }

  fn pushStep(self: ptr<DdeHistoryRing>, t0: f64, t1: f64, y0: ptr<f64>, y1: ptr<f64>, f0: ptr<f64>, f1: ptr<f64>): void {
    ddePushKernel(self, t0, t1, y0, y1, f0, f1);
  }

  fn evaluate(self: ptr<DdeHistoryRing>, tQuery: f64, outY: ptr<f64>): bool {
    return ddeEvalKernel(self, tQuery, outY, false);
  }

  fn evaluateDerivative(self: ptr<DdeHistoryRing>, tQuery: f64, outDy: ptr<f64>): bool {
    return ddeEvalKernel(self, tQuery, outDy, true);
  }
}

@no_gc
export fn ddePushKernel(
  r: ptr<DdeHistoryRing>,
  t0: f64,
  t1: f64,
  y0: ptr<f64>,
  y1: ptr<f64>,
  f0: ptr<f64>,
  f1: ptr<f64>
): void {
  let slot: i32 = r.head;
  let nv: i32 = r.nVars;
  r.tStart[slot] = t0;
  r.tEnd[slot] = t1;
  let base: i32 = slot * nv;
  for (let i: i32 = 0; i < nv; i += 1) {
    r.yStart[base + i] = y0[i];
    r.yEnd[base + i] = y1[i];
    r.kStart[base + i] = f0[i];
    r.kEnd[base + i] = f1[i];
  }
  r.head = (slot + 1) % r.cap;
  if (r.len < r.cap) r.len += 1;
}

@no_gc
export fn ddeEvalKernel(r: ptr<DdeHistoryRing>, tQuery: f64, out: ptr<f64>, deriv: bool): bool {
  if (r.len == 0) return false;
  let nv: i32 = r.nVars;
  let oldest: i32 = r.len < r.cap ? 0 : r.head;
  if (tQuery < r.tStart[oldest]) return false;

  // Scan ring slots from newest backwards (typical delay is near current t)
  for (let off: i32 = 1; off <= r.len; off += 1) {
    let slot: i32 = (r.head - off + r.cap) % r.cap;
    let t0: f64 = r.tStart[slot];
    let t1: f64 = r.tEnd[slot];
    if (tQuery >= t0 && tQuery <= t1) {
      let h: f64 = t1 - t0;
      let theta: f64 = h > 1.0e-16 ? (tQuery - t0) / h : 0.0;
      let base: usize = ((slot * nv) as usize) * 8;
      let y0p: ptr<f64> = ((r.yStart as usize) + base) as ptr<f64>;
      let y1p: ptr<f64> = ((r.yEnd as usize) + base) as ptr<f64>;
      let k0p: ptr<f64> = ((r.kStart as usize) + base) as ptr<f64>;
      let k1p: ptr<f64> = ((r.kEnd as usize) + base) as ptr<f64>;
      if (deriv) {
        tsit5HermiteDeriv(nv, y0p, y1p, k0p, k1p, h, theta, out);
      } else {
        tsit5HermiteEval(nv, y0p, y1p, k0p, k1p, h, theta, out);
      }
      return true;
    }
  }
  let newest: i32 = (r.head - 1 + r.cap) % r.cap;
  let baseN: i32 = newest * nv;
  for (let i: i32 = 0; i < nv; i += 1) {
    out[i] = deriv ? r.kEnd[baseN + i] : r.yEnd[baseN + i];
  }
  return true;
}

// ============================================================================
// 11. BVP Solver Workspace (Direct Trapezoidal Collocation & Multiple Shooting)
// ============================================================================

export struct BvpWorkspace {
  n: i32;
  numIntervals: i32;
  totalVars: i32;
  dt: f64;
  tGrid: ptr<f64>; // numIntervals + 1
  yVec: ptr<f64>;  // totalVars
  res: ptr<f64>;   // totalVars
  jac: ptr<f64>;   // totalVars * totalVars
  delta: ptr<f64>; // totalVars
  piv: ptr<i32>;   // totalVars

  fn createCollocation(pool: ptr<ScratchPool>, n: i32, numIntervals: i32, t0: f64, tEnd: f64): ptr<BvpWorkspace> {
    let m: i32 = numIntervals > 2 ? numIntervals : 2;
    let dim: i32 = n > 0 ? n : 1;
    let tv: i32 = (m + 1) * dim;
    let ws: ptr<BvpWorkspace> = pool.allocBytes(sizeof(BvpWorkspace) as i32) as ptr<BvpWorkspace>;
    ws.n = dim;
    ws.numIntervals = m;
    ws.totalVars = tv;
    ws.dt = (tEnd - t0) / (m as f64);
    ws.tGrid = pool.allocF64(m + 1);
    ws.yVec = pool.allocF64(tv);
    ws.res = pool.allocF64(tv);
    ws.jac = pool.allocF64(tv * tv);
    ws.delta = pool.allocF64(tv);
    ws.piv = pool.allocI32(tv);
    for (let k: i32 = 0; k <= m; k += 1) ws.tGrid[k] = t0 + (k as f64) * ws.dt;
    return ws;
  }

  fn createShooting(pool: ptr<ScratchPool>, n: i32, numIntervals: i32, t0: f64, tEnd: f64): ptr<BvpWorkspace> {
    let m: i32 = numIntervals > 2 ? numIntervals : 2;
    let dim: i32 = n > 0 ? n : 1;
    let tv: i32 = m * dim;
    let ws: ptr<BvpWorkspace> = pool.allocBytes(sizeof(BvpWorkspace) as i32) as ptr<BvpWorkspace>;
    ws.n = dim;
    ws.numIntervals = m;
    ws.totalVars = tv;
    ws.dt = (tEnd - t0) / (m as f64);
    ws.tGrid = pool.allocF64(m + 1);
    ws.yVec = pool.allocF64(tv);
    ws.res = pool.allocF64(tv);
    ws.jac = pool.allocF64(tv * tv);
    ws.delta = pool.allocF64(tv);
    ws.piv = pool.allocI32(tv);
    for (let k: i32 = 0; k <= m; k += 1) ws.tGrid[k] = t0 + (k as f64) * ws.dt;
    return ws;
  }

  fn assembleCollocationResidual(self: ptr<BvpWorkspace>, fKnots: ptr<f64>, bcRes: ptr<f64>): f64 {
    return bvpCollocationResKernel(self, fKnots, bcRes);
  }

  fn assembleShootingResidual(self: ptr<BvpWorkspace>, endStates: ptr<f64>, bcRes: ptr<f64>): f64 {
    return bvpShootingResKernel(self, endStates, bcRes);
  }

  fn newtonStep(self: ptr<BvpWorkspace>, damping: f64): bool {
    return bvpNewtonStepKernel(self, damping);
  }
}

@no_gc
export fn bvpCollocationResKernel(ws: ptr<BvpWorkspace>, fKnots: ptr<f64>, bcRes: ptr<f64>): f64 {
  let n: i32 = ws.n;
  let m: i32 = ws.numIntervals;
  let halfDt: f64 = 0.5 * ws.dt;
  let maxR: f64 = 0.0;
  for (let k: i32 = 0; k < m; k += 1) {
    let o0: i32 = k * n;
    let o1: i32 = (k + 1) * n;
    for (let i: i32 = 0; i < n; i += 1) {
      let r: f64 = ws.yVec[o1 + i] - ws.yVec[o0 + i] - halfDt * (fKnots[o0 + i] + fKnots[o1 + i]);
      ws.res[o0 + i] = r;
      if (fabs(r) > maxR) maxR = fabs(r);
    }
  }
  let bcOff: i32 = m * n;
  for (let i: i32 = 0; i < n; i += 1) {
    ws.res[bcOff + i] = bcRes[i];
    if (fabs(bcRes[i]) > maxR) maxR = fabs(bcRes[i]);
  }
  return maxR;
}

@no_gc
export fn bvpShootingResKernel(ws: ptr<BvpWorkspace>, endStates: ptr<f64>, bcRes: ptr<f64>): f64 {
  let n: i32 = ws.n;
  let m: i32 = ws.numIntervals;
  let maxR: f64 = 0.0;
  for (let k: i32 = 0; k < m - 1; k += 1) {
    let o0: i32 = k * n;
    let o1: i32 = (k + 1) * n;
    for (let i: i32 = 0; i < n; i += 1) {
      let r: f64 = ws.yVec[o1 + i] - endStates[o0 + i];
      ws.res[o0 + i] = r;
      if (fabs(r) > maxR) maxR = fabs(r);
    }
  }
  let bcOff: i32 = (m - 1) * n;
  for (let i: i32 = 0; i < n; i += 1) {
    ws.res[bcOff + i] = bcRes[i];
    if (fabs(bcRes[i]) > maxR) maxR = fabs(bcRes[i]);
  }
  return maxR;
}

@no_gc
export fn bvpNewtonStepKernel(ws: ptr<BvpWorkspace>, damping: f64): bool {
  let tv: i32 = ws.totalVars;
  for (let i: i32 = 0; i < tv; i += 1) ws.delta[i] = -ws.res[i];
  if (!luFactorF64(tv, ws.jac, ws.piv)) return false;
  luSolveF64(tv, ws.jac, ws.piv, ws.delta, ws.res);
  for (let i: i32 = 0; i < tv; i += 1) ws.yVec[i] += damping * ws.res[i];
  return true;
}

// ============================================================================
// 12. QSS1 / QSS2 / QSS3 / LIQSS2 Quantized State System Solver (SoA)
// ============================================================================

@no_gc
export fn qssSmallestPositivePolyRoot(c0: f64, c1: f64, c2: f64, c3: f64): f64 {
  let minRoot: f64 = INF_POS;
  if (fabs(c3) < 1.0e-18) {
    if (fabs(c2) < 1.0e-18) {
      if (fabs(c1) > 1.0e-18) {
        let r: f64 = -c0 / c1;
        if (isFiniteF64(r) && r > 1.0e-14 && r < minRoot) minRoot = r;
      }
      return minRoot;
    }
    let disc: f64 = c1 * c1 - 4.0 * c2 * c0;
    if (disc >= 0.0) {
      let s: f64 = sqrtF64(disc);
      let inv2c2: f64 = 1.0 / (2.0 * c2);
      let r1: f64 = (-c1 - s) * inv2c2;
      if (isFiniteF64(r1) && r1 > 1.0e-14 && r1 < minRoot) minRoot = r1;
      let r2: f64 = (-c1 + s) * inv2c2;
      if (isFiniteF64(r2) && r2 > 1.0e-14 && r2 < minRoot) minRoot = r2;
    }
    return minRoot;
  }

  let p0: f64 = 0.0;
  let p1: f64 = 0.0;
  let p2: f64 = 0.0;
  let p3: f64 = 0.0;
  let numPts: i32 = 1;
  let dDisc: f64 = 4.0 * c2 * c2 - 12.0 * c3 * c1;
  if (dDisc >= 0.0) {
    let sd: f64 = sqrtF64(dDisc);
    let inv6c3: f64 = 1.0 / (6.0 * c3);
    let t1: f64 = (-2.0 * c2 - sd) * inv6c3;
    let t2: f64 = (-2.0 * c2 + sd) * inv6c3;
    if (t1 > 0.0 && t2 > 0.0) {
      p1 = t1 <= t2 ? t1 : t2;
      p2 = t1 <= t2 ? t2 : t1;
      numPts = 3;
    } else if (t1 > 0.0) {
      p1 = t1;
      numPts = 2;
    } else if (t2 > 0.0) {
      p1 = t2;
      numPts = 2;
    }
  }
  let maxCoeff: f64 = fmax(fabs(c0), fmax(fabs(c1), fabs(c2)));
  let scaleBound: f64 = 1.0 + maxCoeff / fabs(c3);
  if (numPts == 1) p1 = scaleBound;
  else if (numPts == 2) p2 = scaleBound;
  else p3 = scaleBound;
  numPts += 1;

  for (let i: i32 = 0; i < numPts - 1; i += 1) {
    let a: f64 = i == 0 ? p0 : (i == 1 ? p1 : p2);
    let b: f64 = i == 0 ? p1 : (i == 1 ? p2 : p3);
    let fa: f64 = ((c3 * a + c2) * a + c1) * a + c0;
    let fb: f64 = ((c3 * b + c2) * b + c1) * b + c0;
    if (fabs(fa) < 1.0e-15 && a > 1.0e-14) {
      if (isFiniteF64(a) && a < minRoot) minRoot = a;
      return minRoot;
    }
    if (fa * fb <= 0.0) {
      let mid: f64 = 0.5 * (a + b);
      for (let iter: i32 = 0; iter < 32; iter += 1) {
        mid = 0.5 * (a + b);
        let fm: f64 = ((c3 * mid + c2) * mid + c1) * mid + c0;
        if (fabs(fm) < 1.0e-14 || b - a < 1.0e-13) break;
        if (fa * fm <= 0.0) b = mid;
        else { a = mid; fa = fm; }
      }
      if (isFiniteF64(mid) && mid > 1.0e-14 && mid < minRoot) minRoot = mid;
      if (minRoot < INF_POS) return minRoot;
    }
  }
  return minRoot;
}

export struct QssWorkspace {
  n: i32;
  order: i32; // 1, 2, or 3
  isLiqss: bool;
  atol: f64;
  rtol: f64;
  x0: ptr<f64>;
  x1: ptr<f64>;
  x2: ptr<f64>;
  x3: ptr<f64>;
  tx: ptr<f64>;
  q0: ptr<f64>;
  q1: ptr<f64>;
  q2: ptr<f64>;
  tq: ptr<f64>;
  dq: ptr<f64>;
  diagJac: ptr<f64>;
  nextEventTime: ptr<f64>;

  fn create(pool: ptr<ScratchPool>, n: i32, order: i32, isLiqss: bool, atol: f64, rtol: f64): ptr<QssWorkspace> {
    let dim: i32 = n > 0 ? n : 1;
    let ws: ptr<QssWorkspace> = pool.allocBytes(sizeof(QssWorkspace) as i32) as ptr<QssWorkspace>;
    ws.n = dim;
    ws.order = (order >= 1 && order <= 3) ? order : 2;
    ws.isLiqss = isLiqss;
    ws.atol = atol;
    ws.rtol = rtol;
    ws.x0 = pool.allocF64(dim);
    ws.x1 = pool.allocF64(dim);
    ws.x2 = pool.allocF64(dim);
    ws.x3 = pool.allocF64(dim);
    ws.tx = pool.allocF64(dim);
    ws.q0 = pool.allocF64(dim);
    ws.q1 = pool.allocF64(dim);
    ws.q2 = pool.allocF64(dim);
    ws.tq = pool.allocF64(dim);
    ws.dq = pool.allocF64(dim);
    ws.diagJac = pool.allocF64(dim);
    ws.nextEventTime = pool.allocF64(dim);
    return ws;
  }

  fn init(self: ptr<QssWorkspace>, t0: f64, y0: ptr<f64>): void {
    qssInitKernel(self, t0, y0);
  }

  fn findMinEvent(self: ptr<QssWorkspace>): i32 {
    return qssFindMinEventKernel(self);
  }

  fn evalQAll(self: ptr<QssWorkspace>, t: f64, out: ptr<f64>): void {
    qssEvalQAllKernel(self, t, out);
  }

  fn evalXAll(self: ptr<QssWorkspace>, t: f64, out: ptr<f64>): void {
    qssEvalXAllKernel(self, t, out);
  }

  fn advanceQuantizedState(self: ptr<QssWorkspace>, idx: i32, t: f64): bool {
    return qssAdvanceKernel(self, idx, t);
  }

  fn scheduleNextCrossing(self: ptr<QssWorkspace>, idx: i32, t: f64, isSelfUpdate: bool): f64 {
    return qssScheduleKernel(self, idx, t, isSelfUpdate);
  }
}

@no_gc
export fn qssInitKernel(ws: ptr<QssWorkspace>, t0: f64, y0: ptr<f64>): void {
  for (let i: i32 = 0; i < ws.n; i += 1) {
    let yi: f64 = y0[i];
    ws.x0[i] = yi;
    ws.x1[i] = 0.0;
    ws.x2[i] = 0.0;
    ws.x3[i] = 0.0;
    ws.tx[i] = t0;
    ws.q0[i] = yi;
    ws.q1[i] = 0.0;
    ws.q2[i] = 0.0;
    ws.tq[i] = t0;
    let q: f64 = ws.rtol * fabs(yi);
    ws.dq[i] = q > ws.atol ? q : ws.atol;
    ws.diagJac[i] = 0.0;
    ws.nextEventTime[i] = INF_POS;
  }
}

@no_gc
export fn qssFindMinEventKernel(ws: ptr<QssWorkspace>): i32 {
  let minT: f64 = INF_POS;
  let minIdx: i32 = -1;
  for (let i: i32 = 0; i < ws.n; i += 1) {
    let t: f64 = ws.nextEventTime[i];
    if (t < minT) {
      minT = t;
      minIdx = i;
    }
  }
  return minIdx;
}

@no_gc
export fn qssEvalQAllKernel(ws: ptr<QssWorkspace>, t: f64, out: ptr<f64>): void {
  let n: i32 = ws.n;
  let ord: i32 = ws.order;
  if (ord == 1) {
    for (let i: i32 = 0; i < n; i += 1) out[i] = ws.q0[i];
  } else if (ord == 2) {
    for (let i: i32 = 0; i < n; i += 1) out[i] = ws.q0[i] + ws.q1[i] * (t - ws.tq[i]);
  } else {
    for (let i: i32 = 0; i < n; i += 1) {
      let dt: f64 = t - ws.tq[i];
      out[i] = ws.q0[i] + ws.q1[i] * dt + ws.q2[i] * dt * dt;
    }
  }
}

@no_gc
export fn qssEvalXAllKernel(ws: ptr<QssWorkspace>, t: f64, out: ptr<f64>): void {
  let n: i32 = ws.n;
  let ord: i32 = ws.order;
  for (let i: i32 = 0; i < n; i += 1) {
    let dt: f64 = t - ws.tx[i];
    let v: f64 = ws.x0[i] + ws.x1[i] * dt;
    if (ord >= 2) v += ws.x2[i] * dt * dt;
    if (ord >= 3) v += ws.x3[i] * dt * dt * dt;
    out[i] = v;
  }
}

@no_gc
export fn qssAdvanceKernel(ws: ptr<QssWorkspace>, idx: i32, t: f64): bool {
  let ord: i32 = ws.order;
  let dtPrevX: f64 = t - ws.tx[idx];
  let x0v: f64 = ws.x0[idx];
  let x1v: f64 = ws.x1[idx];
  let x2v: f64 = ord >= 2 ? ws.x2[idx] : 0.0;
  let x3v: f64 = ord >= 3 ? ws.x3[idx] : 0.0;
  let dt2: f64 = dtPrevX * dtPrevX;
  let xNow: f64 = x0v + x1v * dtPrevX + (ord >= 2 ? x2v * dt2 : 0.0) + (ord >= 3 ? x3v * dt2 * dtPrevX : 0.0);

  ws.x0[idx] = xNow;
  ws.tx[idx] = t;
  let relQ: f64 = ws.rtol * fabs(xNow);
  let quant: f64 = relQ > ws.atol ? relQ : ws.atol;
  ws.dq[idx] = quant;

  if (ws.isLiqss) {
    let aii: f64 = ws.diagJac[idx];
    if (aii < -1.0e-6) {
      let dtPrev: f64 = t - ws.tq[idx];
      let q1Prev: f64 = ws.q1[idx];
      let qPrev: f64 = ws.q0[idx] + q1Prev * dtPrev;
      let dxPrev: f64 = x1v + 2.0 * x2v * dtPrevX;
      let ddxPrev: f64 = 2.0 * x2v;
      let u0: f64 = dxPrev - aii * qPrev;
      let u1: f64 = ddxPrev - aii * q1Prev;
      let q1Eq: f64 = -u1 / aii;
      let eqState: f64 = (q1Eq - u0) / aii;
      let diff: f64 = eqState - xNow;
      ws.tq[idx] = t;
      if (fabs(diff) <= quant) {
        ws.q0[idx] = eqState;
        ws.q1[idx] = q1Eq;
        return true;
      }
      let sgn: f64 = diff > 0.0 ? 1.0 : (diff < 0.0 ? -1.0 : 0.0);
      ws.q0[idx] = xNow + sgn * quant;
      ws.q1[idx] = dxPrev;
      return false;
    }
  }

  ws.q0[idx] = xNow;
  ws.tq[idx] = t;
  if (ord >= 2) ws.q1[idx] = x1v + 2.0 * x2v * dtPrevX + 3.0 * x3v * dt2;
  if (ord >= 3) ws.q2[idx] = x2v + 3.0 * x3v * dtPrevX;
  return false;
}

@no_gc
export fn qssScheduleKernel(ws: ptr<QssWorkspace>, i: i32, t: f64, isSelfUpdate: bool): f64 {
  let ord: i32 = ws.order;
  let quant: f64 = ws.dq[i];
  if (isSelfUpdate) {
    let nextT: f64 = INF_POS;
    if (ord == 1) {
      let slope: f64 = fabs(ws.x1[i]);
      nextT = slope > 1.0e-18 ? t + quant / slope : INF_POS;
    } else if (ord == 2) {
      let accel: f64 = fabs(ws.x2[i]);
      if (accel > 1.0e-18) {
        nextT = t + sqrtF64(quant / accel);
      } else {
        let slopeDiff: f64 = fabs(ws.x1[i] - ws.q1[i]);
        nextT = slopeDiff > 1.0e-18 ? t + quant / slopeDiff : INF_POS;
      }
    } else {
      let jerk: f64 = fabs(ws.x3[i]);
      if (jerk > 1.0e-18) {
        nextT = t + cbrtPos(quant / jerk);
      } else {
        let curvDiff: f64 = fabs(ws.x2[i] - ws.q2[i]);
        nextT = curvDiff > 1.0e-18 ? t + sqrtF64(quant / curvDiff) : INF_POS;
      }
    }
    ws.nextEventTime[i] = nextT;
    return nextT;
  }

  let dtQ: f64 = t - ws.tq[i];
  let q0v: f64 = ws.q0[i];
  let q1v: f64 = ord >= 2 ? ws.q1[i] : 0.0;
  let q2v: f64 = ord >= 3 ? ws.q2[i] : 0.0;
  let qVal: f64 = q0v + q1v * dtQ + q2v * dtQ * dtQ;
  let qSlope: f64 = q1v + 2.0 * q2v * dtQ;
  let e0: f64 = ws.x0[i] - qVal;
  if (fabs(e0) >= quant * (1.0 - 1.0e-12)) {
    ws.nextEventTime[i] = t;
    return t;
  }
  let e1: f64 = ws.x1[i] - qSlope;
  let e2: f64 = (ord >= 2 ? ws.x2[i] : 0.0) - q2v;
  let e3: f64 = ord >= 3 ? ws.x3[i] : 0.0;
  let rUp: f64 = qssSmallestPositivePolyRoot(e0 - quant, e1, e2, e3);
  let rLo: f64 = qssSmallestPositivePolyRoot(e0 + quant, e1, e2, e3);
  let dt: f64 = rUp < rLo ? rUp : rLo;
  let nextT: f64 = dt < INF_POS ? t + dt : INF_POS;
  ws.nextEventTime[i] = nextT;
  return nextT;
}
