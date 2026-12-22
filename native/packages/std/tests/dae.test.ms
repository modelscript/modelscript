// SPDX-License-Identifier: AGPL-3.0-or-later
// End-to-end verification tests for Native SoA DAE Engine (`@modelscript/std/dae/index`).
import { allocUninit, arenaInit } from "@modelscript/std/mem/arena";
import { fillBytes } from "@modelscript/std/mem/bytes";
import { abs, cos, exp, sin, sqrt } from "@modelscript/std/core/math";
import { String } from "@modelscript/std/text/string";
import {
  DAE_CAUS_INPUT,
  DAE_CAUS_OUTPUT,
  DAE_EQ_SIMPLE,
  DAE_FN_HOMOTOPY,
  DAE_FN_SIN,
  DAE_KIND_DYNAMIC,
  DAE_OP_ADD,
  DAE_OP_DIV,
  DAE_OP_LT,
  DAE_OP_MUL,
  DAE_OP_POW,
  DAE_OP_SUB,
  DAE_TYPE_BOOL,
  DAE_TYPE_INT,
  DAE_TYPE_REAL,
  DAE_VAR_CONTINUOUS,
  DAE_VAR_PARAM,
  DAE_VFLAG_FLOW,
  DAE_VFLAG_NONE,
  DaeCsrJac,
  DaeInitResult,
  DaeModel,
  EventState,
  FMI_VERSION_3_0,
  HomotopyResult,
  PantelidesResult,
  PodModel,
  SM_RESET_ON_TRANSITION,
  SM_TIMING_IMMEDIATE,
  StateMachine,
  TearPlan,
  BltPlan,
  ConnectGraph,
  connectAddPin,
  connectEmitEquations,
  connectGraphNew,
  connectPorts,
  daeActiveEqCount,
  daeActiveVarCount,
  daeAdd,
  daeAddDiscreteVar,
  daeAddEq,
  daeAddFlowVar,
  daeAddForEq,
  daeAddInput,
  daeAddOutput,
  daeAddParam,
  daeAddRealVar,
  daeAddSimpleEq,
  daeAddStateVar,
  daeAddVar,
  daeAddZeroCrossing,
  daeAdjointSolveDae,
  daeBuildBlt,
  daeBuildRhsSymbolicJac,
  daeBuildSymbolicJac,
  daeBuildTearPlan,
  daeConsistentInit,
  daeCsrToDense,
  daeDetectZeroCrossings,
  daeDiffExpr,
  daeEliminateAliases,
  daeEmitFmu2Xml,
  daeEmitFmu3Xml,
  daeEmitFmuCWrapper,
  daeEmitHilC23,
  daeEmitHilMir,
  daeEvalEqRhs,
  daeEvalExpr,
  daeEvalResiduals,
  daeEvalSymbolicJac,
  daeEvalZeroCrossings,
  daeEventBisect,
  daeEventStateNew,
  daeExprBin,
  daeExprCall1,
  daeExprCall2,
  daeExprDerVar,
  daeExprInt,
  daeExprNeg,
  daeExprReal,
  daeExprSubscript,
  daeExprVar,
  daeFindVar,
  daeHomotopySolve,
  daeInitLinearSolve,
  daeKrylovArnoldi,
  daeLoadStartVector,
  daeModelToString,
  daeMolHeat1DNeumann,
  daeMolHeat2D,
  daeMul,
  daeNew,
  daePantelides,
  daePodBuildReduced,
  daePodProject,
  daePodReconstruct,
  daePropagateParams,
  daeScalarize,
  daeSetBinding,
  daeSetShape,
  daeShapeNew1D,
  daeSimplifyModel,
  daeSmoothIf,
  daeSmoothMax,
  daeSmoothStep,
  daeSub,
  daeVecNormL2,
  smAddTransition,
  smEmitWhenEqs,
  smNew,
  smStepEval,
} from "@modelscript/std/dae/index";

function strContains(hay: String, needle: String): bool {
  if (needle.len <= 0) return true;
  if (hay.len < needle.len) return false;
  let limit: isize = hay.len - needle.len;
  unsafe {
    for (let i: isize = 0; i <= limit; i += 1) {
      let ok: bool = true;
      for (let j: isize = 0; j < needle.len; j += 1) {
        if (hay.data[i + j] != needle.data[j]) {
          ok = false;
          break;
        }
      }
      if (ok) return true;
    }
  }
  return false;
}

// -----------------------------------------------------------------------------
// (a) RLC Electrical Circuit: acausal connect() -> Pantelides/BLT/tearing
//     -> consistent initialization -> transient RK4 simulation accuracy
// -----------------------------------------------------------------------------
export function test_rlc_acausal_pipeline(): i32 {
  arenaInit(32);
  let mName: String = "RLCCircuit";
  let m: DaeModel = daeNew(mName, DAE_KIND_DYNAMIC);

  let R: f64 = 2.0;
  let L: f64 = 0.5;
  let C: f64 = 0.1;
  let Vs: f64 = 10.0;

  // Component parameters
  let sR: String = "R";
  let sL: String = "L";
  let sC: String = "C";
  let sVs: String = "Vs";
  let pR: i32 = daeAddParam(m, sR, R);
  let pL: i32 = daeAddParam(m, sL, L);
  let pC: i32 = daeAddParam(m, sC, C);
  let pVs: i32 = daeAddParam(m, sVs, Vs);

  // Acausal electrical pins: (potential v, flow i)
  let sSrcPV: String = "src_p_v"; let sSrcPI: String = "src_p_i";
  let sSrcNV: String = "src_n_v"; let sSrcNI: String = "src_n_i";
  let sRPV: String = "r_p_v"; let sRPI: String = "r_p_i";
  let sRNV: String = "r_n_v"; let sRNI: String = "r_n_i";
  let sLPV: String = "l_p_v"; let sLPI: String = "l_p_i";
  let sLNV: String = "l_n_v"; let sLNI: String = "l_n_i";
  let sCPV: String = "c_p_v"; let sCPI: String = "c_p_i";
  let sCNV: String = "c_n_v"; let sCNI: String = "c_n_i";
  let sGndV: String = "gnd_v"; let sGndI: String = "gnd_i";

  let srcPV: i32 = daeAddRealVar(m, sSrcPV, Vs); let srcPI: i32 = daeAddFlowVar(m, sSrcPI, 0.0);
  let srcNV: i32 = daeAddRealVar(m, sSrcNV, 0.0); let srcNI: i32 = daeAddFlowVar(m, sSrcNI, 0.0);
  let rPV: i32 = daeAddRealVar(m, sRPV, Vs); let rPI: i32 = daeAddFlowVar(m, sRPI, 0.0);
  let rNV: i32 = daeAddRealVar(m, sRNV, Vs); let rNI: i32 = daeAddFlowVar(m, sRNI, 0.0);
  let lPV: i32 = daeAddRealVar(m, sLPV, Vs); let lPI: i32 = daeAddFlowVar(m, sLPI, 0.0);
  let lNV: i32 = daeAddRealVar(m, sLNV, 0.0); let lNI: i32 = daeAddFlowVar(m, sLNI, 0.0);
  let cPV: i32 = daeAddRealVar(m, sCPV, 0.0); let cPI: i32 = daeAddFlowVar(m, sCPI, 0.0);
  let cNV: i32 = daeAddRealVar(m, sCNV, 0.0); let cNI: i32 = daeAddFlowVar(m, sCNI, 0.0);
  let gndV: i32 = daeAddRealVar(m, sGndV, 0.0); let gndI: i32 = daeAddFlowVar(m, sGndI, 0.0);

  // Branch states: inductor current iL, capacitor voltage vC
  let sIL: String = "iL";
  let sVC: String = "vC";
  let iL: i32 = daeAddStateVar(m, sIL, 0.0);
  let vC: i32 = daeAddStateVar(m, sVC, 0.0);

  // Connect graph: src.p -> R.p, R.n -> L.p, L.n -> C.p, C.n -> src.n -> gnd
  let cg: ConnectGraph = connectGraphNew(m);
  let pSrcP: i32 = connectAddPin(cg, srcPV, srcPI);
  let pSrcN: i32 = connectAddPin(cg, srcNV, srcNI);
  let pRP: i32 = connectAddPin(cg, rPV, rPI);
  let pRN: i32 = connectAddPin(cg, rNV, rNI);
  let pLP: i32 = connectAddPin(cg, lPV, lPI);
  let pLN: i32 = connectAddPin(cg, lNV, lNI);
  let pCP: i32 = connectAddPin(cg, cPV, cPI);
  let pCN: i32 = connectAddPin(cg, cNV, cNI);
  let pGnd: i32 = connectAddPin(cg, gndV, gndI);

  connectPorts(cg, pSrcP, pRP);
  connectPorts(cg, pRN, pLP);
  connectPorts(cg, pLN, pCP);
  connectPorts(cg, pCN, pSrcN);
  connectPorts(cg, pSrcN, pGnd);

  let nConnEqs: i32 = connectEmitEquations(cg);
  // 4 potential equalities in loop + 1 ground equality (5 total) + 4 KCL equations = 9 equations
  if (nConnEqs != 9) return 1;

  // Component constitutive equations
  // Ground: gnd_v = 0
  daeAddSimpleEq(m, daeExprVar(m, gndV), daeExprReal(m, 0.0));
  // Source: src_p_v - src_n_v = Vs; src_p_i + src_n_i = 0
  daeAddSimpleEq(m, daeSub(m, daeExprVar(m, srcPV), daeExprVar(m, srcNV)), daeExprVar(m, pVs));
  daeAddSimpleEq(m, daeAdd(m, daeExprVar(m, srcPI), daeExprVar(m, srcNI)), daeExprReal(m, 0.0));
  // Resistor: r_p_v - r_n_v = R * r_p_i; r_p_i + r_n_i = 0
  daeAddSimpleEq(m, daeSub(m, daeExprVar(m, rPV), daeExprVar(m, rNV)), daeMul(m, daeExprVar(m, pR), daeExprVar(m, rPI)));
  daeAddSimpleEq(m, daeAdd(m, daeExprVar(m, rPI), daeExprVar(m, rNI)), daeExprReal(m, 0.0));
  // Inductor: l_p_i = iL; l_p_i + l_n_i = 0; L * der(iL) = l_p_v - l_n_v
  daeAddSimpleEq(m, daeExprVar(m, lPI), daeExprVar(m, iL));
  daeAddSimpleEq(m, daeAdd(m, daeExprVar(m, lPI), daeExprVar(m, lNI)), daeExprReal(m, 0.0));
  daeAddSimpleEq(m, daeMul(m, daeExprVar(m, pL), daeExprDerVar(m, iL)), daeSub(m, daeExprVar(m, lPV), daeExprVar(m, lNV)));
  // Capacitor: vC = c_p_v - c_n_v; c_p_i + c_n_i = 0; C * der(vC) = c_p_i
  daeAddSimpleEq(m, daeExprVar(m, vC), daeSub(m, daeExprVar(m, cPV), daeExprVar(m, cNV)));
  daeAddSimpleEq(m, daeAdd(m, daeExprVar(m, cPI), daeExprVar(m, cNI)), daeExprReal(m, 0.0));
  daeAddSimpleEq(m, daeMul(m, daeExprVar(m, pC), daeExprDerVar(m, vC)), daeExprVar(m, cPI));

  // Verify alias elimination reduces redundant pin variables
  let beforeVars: i32 = daeActiveVarCount(m);
  let elimCount: i32 = daeEliminateAliases(m);
  daeSimplifyModel(m);
  let afterVars: i32 = daeActiveVarCount(m);
  if (elimCount < 4) return 2;
  if (afterVars >= beforeVars) return 3;

  // Test consistent initialization on the canonical 2x2 algebraic RLC voltage equations:
  //   vNode = Vs - R * iL
  //   vL    = vNode - vC
  let initM: DaeModel = daeNew("RLCInit", DAE_KIND_STATIC);
  let ivNode: i32 = daeAddRealVar(initM, "vNode", 0.0);
  let ivL: i32 = daeAddRealVar(initM, "vL", 0.0);
  let iiL: i32 = daeAddStateVar(initM, "iL", 0.5);
  let ivC: i32 = daeAddStateVar(initM, "vC", 3.0);
  let ipR: i32 = daeAddParam(initM, "R", R);
  let ipVs: i32 = daeAddParam(initM, "Vs", Vs);

  let ie0: i32 = daeAddSimpleEq(initM, daeExprVar(initM, ivNode), daeSub(initM, daeExprVar(initM, ipVs), daeMul(initM, daeExprVar(initM, ipR), daeExprVar(initM, iiL))));
  let ie1: i32 = daeAddSimpleEq(initM, daeExprVar(initM, ivL), daeSub(initM, daeExprVar(initM, ivNode), daeExprVar(initM, ivC)));

  let unkVars: i32* = 0 as i32*;
  let actEqs: i32* = 0 as i32*;
  let xVec: f64* = 0 as f64*;
  let dxVec: f64* = 0 as f64*;
  unsafe {
    unkVars = allocUninit(8usize) as i32*;
    actEqs = allocUninit(8usize) as i32*;
    unkVars[0] = ivNode; unkVars[1] = ivL;
    actEqs[0] = ie0; actEqs[1] = ie1;
    xVec = allocUninit((initM.varCount as usize) * 8usize) as f64*;
    dxVec = allocUninit((initM.varCount as usize) * 8usize) as f64*;
    fillBytes(dxVec as usize, 0u8, (initM.varCount as usize) * 8usize);
  }
  daeLoadStartVector(initM, xVec);

  // BLT decomposition verifies causal ordering with 2 singleton SCCs
  let blt: BltPlan = daeBuildBlt(initM, unkVars, actEqs, 2);
  if (blt.matchedCount != 2 || blt.numSccs != 2) return 4;

  // Pantelides check on clean algebraic init model (index 1, non-singular)
  let pan: PantelidesResult = daePantelides(initM, 4);
  if (pan.singular) return 5;

  // Consistent initialization solves vNode = 10 - 2*0.5 = 9.0, vL = 9.0 - 3.0 = 6.0
  let initRes: DaeInitResult = daeConsistentInit(initM, unkVars, actEqs, 2, xVec, dxVec, 0.0, xVec, 1.0e-12, 20);
  if (!initRes.converged) return 6;
  unsafe {
    if (abs(xVec[ivNode] - 9.0) > 1.0e-10) return 7;
    if (abs(xVec[ivL] - 6.0) > 1.0e-10) return 8;
  }

  // Test Cellier tearing on a coupled 3x3 algebraic loop:
  //   eq0: vars {0, 1}
  //   eq1: vars {1, 2}
  //   eq2: vars {0, 2}
  let incLoop: i32* = 0 as i32*;
  unsafe {
    incLoop = allocUninit(36usize) as i32*;
    fillBytes(incLoop as usize, 0u8, 36usize);
    incLoop[0 * 3 + 0] = 1; incLoop[0 * 3 + 1] = 1;
    incLoop[1 * 3 + 1] = 1; incLoop[1 * 3 + 2] = 1;
    incLoop[2 * 3 + 0] = 1; incLoop[2 * 3 + 2] = 1;
  }
  let tp: TearPlan = daeBuildTearPlan(3, incLoop);
  if (tp.tearCount != 1 || tp.residualCount != 1) return 9;

  // Transient RK4 simulation of reduced RLC ODE vs exact underdamped analytical solution
  let simM: DaeModel = daeNew("RLCOde", DAE_KIND_DYNAMIC);
  let siL: i32 = daeAddStateVar(simM, "iL", 0.0);
  let svC: i32 = daeAddStateVar(simM, "vC", 0.0);
  let spR: i32 = daeAddParam(simM, "R", R);
  let spL: i32 = daeAddParam(simM, "L", L);
  let spC: i32 = daeAddParam(simM, "C", C);
  let spVs: i32 = daeAddParam(simM, "Vs", Vs);

  // der(iL) = (Vs - R * iL - vC) / L
  let rhsI: i32 = daeExprBin(
    simM,
    DAE_OP_DIV,
    daeSub(simM, daeSub(simM, daeExprVar(simM, spVs), daeMul(simM, daeExprVar(simM, spR), daeExprVar(simM, siL))), daeExprVar(simM, svC)),
    daeExprVar(simM, spL)
  );
  // der(vC) = iL / C
  let rhsV: i32 = daeExprBin(simM, DAE_OP_DIV, daeExprVar(simM, siL), daeExprVar(simM, spC));
  let eqI: i32 = daeAddSimpleEq(simM, daeExprDerVar(simM, siL), rhsI);
  let eqV: i32 = daeAddSimpleEq(simM, daeExprDerVar(simM, svC), rhsV);

  let rhsEqs: i32* = 0 as i32*;
  let sx: f64* = 0 as f64*;
  let sTmp: f64* = 0 as f64*;
  let sDx: f64* = 0 as f64*;
  let k1: f64* = 0 as f64*;
  let k2: f64* = 0 as f64*;
  let k3: f64* = 0 as f64*;
  let k4: f64* = 0 as f64*;
  let nv: i32 = simM.varCount;
  unsafe {
    rhsEqs = allocUninit(8usize) as i32*;
    rhsEqs[0] = eqI; rhsEqs[1] = eqV;
    sx = allocUninit((nv as usize) * 8usize) as f64*;
    sTmp = allocUninit((nv as usize) * 8usize) as f64*;
    sDx = allocUninit((nv as usize) * 8usize) as f64*;
    k1 = allocUninit(16usize) as f64*;
    k2 = allocUninit(16usize) as f64*;
    k3 = allocUninit(16usize) as f64*;
    k4 = allocUninit(16usize) as f64*;
    fillBytes(sDx as usize, 0u8, (nv as usize) * 8usize);
  }
  daeLoadStartVector(simM, sx);

  let dt: f64 = 0.005;
  let nSteps: i32 = 200; // tEnd = 1.0 s
  for (let st: i32 = 0; st < nSteps; st += 1) {
    let t: f64 = (st as f64) * dt;
    daeEvalEqRhs(simM, rhsEqs, 2, sx, sDx, t, sx, k1);
    unsafe {
      for (let i: i32 = 0; i < nv; i += 1) sTmp[i] = sx[i];
      sTmp[siL] = sx[siL] + 0.5 * dt * k1[0];
      sTmp[svC] = sx[svC] + 0.5 * dt * k1[1];
    }
    daeEvalEqRhs(simM, rhsEqs, 2, sTmp, sDx, t + 0.5 * dt, sx, k2);
    unsafe {
      sTmp[siL] = sx[siL] + 0.5 * dt * k2[0];
      sTmp[svC] = sx[svC] + 0.5 * dt * k2[1];
    }
    daeEvalEqRhs(simM, rhsEqs, 2, sTmp, sDx, t + 0.5 * dt, sx, k3);
    unsafe {
      sTmp[siL] = sx[siL] + dt * k3[0];
      sTmp[svC] = sx[svC] + dt * k3[1];
    }
    daeEvalEqRhs(simM, rhsEqs, 2, sTmp, sDx, t + dt, sx, k4);
    unsafe {
      sx[siL] = sx[siL] + (dt / 6.0) * (k1[0] + 2.0 * k2[0] + 2.0 * k3[0] + k4[0]);
      sx[svC] = sx[svC] + (dt / 6.0) * (k1[1] + 2.0 * k2[1] + 2.0 * k3[1] + k4[1]);
    }
  }

  let tEnd: f64 = 1.0;
  let alpha: f64 = R / (2.0 * L); // 2.0
  let w0Sq: f64 = 1.0 / (L * C);  // 20.0
  let wd: f64 = sqrt(w0Sq - alpha * alpha); // 4.0
  let exactVC: f64 = Vs * (1.0 - exp(-alpha * tEnd) * (cos(wd * tEnd) + (alpha / wd) * sin(wd * tEnd)));
  let exactIL: f64 = (Vs / (L * wd)) * exp(-alpha * tEnd) * sin(wd * tEnd);

  unsafe {
    if (abs(sx[svC] - exactVC) > 1.0e-5) return 10;
    if (abs(sx[siL] - exactIL) > 1.0e-5) return 11;
  }

  // Ensure printer runs cleanly without crashing
  let printed: String = daeModelToString(m);
  if (printed.len < 50) return 12;

  return 0;
}

// Helper for Backward Euler rollout of test (b) nonlinear 2-state parameterized ODE
function rolloutNonlinearBE(
  m: DaeModel,
  sVars: i32*,
  rhsEqs: i32*,
  xOutTraj: f64*,
  p0Val: f64,
  p1Val: f64,
  p0Idx: i32,
  p1Idx: i32,
  dt: f64,
  nSteps: i32
): f64 {
  let nv: i32 = m.varCount;
  let xCur: f64* = 0 as f64*;
  let xNext: f64* = 0 as f64*;
  let dxZero: f64* = 0 as f64*;
  let fVal: f64* = 0 as f64*;
  let fPert: f64* = 0 as f64*;
  let res: f64* = 0 as f64*;
  let jMat: f64* = 0 as f64*;
  let delta: f64* = 0 as f64*;
  unsafe {
    xCur = allocUninit((nv as usize) * 8usize) as f64*;
    xNext = allocUninit((nv as usize) * 8usize) as f64*;
    dxZero = allocUninit((nv as usize) * 8usize) as f64*;
    fVal = allocUninit(16usize) as f64*;
    fPert = allocUninit(16usize) as f64*;
    res = allocUninit(16usize) as f64*;
    jMat = allocUninit(32usize) as f64*;
    delta = allocUninit(16usize) as f64*;
    fillBytes(dxZero as usize, 0u8, (nv as usize) * 8usize);
  }
  daeLoadStartVector(m, xCur);
  unsafe {
    xCur[p0Idx] = p0Val;
    xCur[p1Idx] = p1Val;
    if ((xOutTraj as usize) != 0) {
      for (let i: i32 = 0; i < nv; i += 1) xOutTraj[i] = xCur[i];
    }
  }

  for (let step: i32 = 1; step <= nSteps; step += 1) {
    unsafe {
      for (let i: i32 = 0; i < nv; i += 1) xNext[i] = xCur[i];
    }
    let t: f64 = (step as f64) * dt;
    // Newton solve: xNext - dt * f(xNext, p) - xCur = 0
    for (let it: i32 = 0; it < 12; it += 1) {
      daeEvalEqRhs(m, rhsEqs, 2, xNext, dxZero, t, xCur, fVal);
      unsafe {
        let v0: i32 = sVars[0];
        let v1: i32 = sVars[1];
        res[0] = xNext[v0] - dt * fVal[0] - xCur[v0];
        res[1] = xNext[v1] - dt * fVal[1] - xCur[v1];
      }
      if (daeVecNormL2(res, 2) < 1.0e-13) break;
      // FD Jacobian for BE residual
      let h: f64 = 1.0e-7;
      for (let c: i32 = 0; c < 2; c += 1) {
        let cv: i32 = 0;
        let orig: f64 = 0.0;
        unsafe { cv = sVars[c]; orig = xNext[cv]; xNext[cv] = orig + h; }
        daeEvalEqRhs(m, rhsEqs, 2, xNext, dxZero, t, xCur, fPert);
        unsafe {
          xNext[cv] = orig;
          for (let r: i32 = 0; r < 2; r += 1) {
            let id: f64 = 1.0 if r == c else 0.0;
            jMat[r * 2 + c] = id - dt * (fPert[r] - fVal[r]) / h;
          }
        }
      }
      if (!daeInitLinearSolve(2, jMat, res, delta)) break;
      unsafe {
        xNext[sVars[0]] = xNext[sVars[0]] + delta[0];
        xNext[sVars[1]] = xNext[sVars[1]] + delta[1];
      }
    }
    unsafe {
      for (let i: i32 = 0; i < nv; i += 1) xCur[i] = xNext[i];
      if ((xOutTraj as usize) != 0) {
        let off: i32 = step * nv;
        for (let i: i32 = 0; i < nv; i += 1) xOutTraj[off + i] = xCur[i];
      }
    }
  }
  unsafe {
    return xCur[sVars[0]] + 0.5 * xCur[sVars[1]];
  }
}

// -----------------------------------------------------------------------------
// (b) Symbolic Jacobian + CPR coloring + discrete adjoint gradient vs FD
// -----------------------------------------------------------------------------
export function test_symbolic_jac_and_adjoint(): i32 {
  arenaInit(32);
  let m: DaeModel = daeNew("AdjTest", DAE_KIND_DYNAMIC);
  let vx: i32 = daeAddStateVar(m, "x", 1.0);
  let vy: i32 = daeAddStateVar(m, "y", 0.5);
  let p0: i32 = daeAddParam(m, "p0", 1.2);
  let p1: i32 = daeAddParam(m, "p1", 0.8);

  // dx/dt = -p0 * x + p1 * sin(y)
  let rhs0: i32 = daeAdd(
    m,
    daeExprNeg(m, daeMul(m, daeExprVar(m, p0), daeExprVar(m, vx))),
    daeMul(m, daeExprVar(m, p1), daeExprCall1(m, DAE_FN_SIN, daeExprVar(m, vy)))
  );
  // dy/dt = p0 * x - 0.5 * y^2
  let rhs1: i32 = daeSub(
    m,
    daeMul(m, daeExprVar(m, p0), daeExprVar(m, vx)),
    daeMul(m, daeExprReal(m, 0.5), daeExprBin(m, DAE_OP_POW, daeExprVar(m, vy), daeExprReal(m, 2.0)))
  );
  let eq0: i32 = daeAddSimpleEq(m, daeExprDerVar(m, vx), rhs0);
  let eq1: i32 = daeAddSimpleEq(m, daeExprDerVar(m, vy), rhs1);

  let sVars: i32* = 0 as i32*;
  let pVars: i32* = 0 as i32*;
  let rhsEqs: i32* = 0 as i32*;
  let xTest: f64* = 0 as f64*;
  let dxZero: f64* = 0 as f64*;
  let jDense: f64* = 0 as f64*;
  let fBase: f64* = 0 as f64*;
  let fPert: f64* = 0 as f64*;
  unsafe {
    sVars = allocUninit(8usize) as i32*;
    pVars = allocUninit(8usize) as i32*;
    rhsEqs = allocUninit(8usize) as i32*;
    sVars[0] = vx; sVars[1] = vy;
    pVars[0] = p0; pVars[1] = p1;
    rhsEqs[0] = eq0; rhsEqs[1] = eq1;
    xTest = allocUninit((m.varCount as usize) * 8usize) as f64*;
    dxZero = allocUninit((m.varCount as usize) * 8usize) as f64*;
    jDense = allocUninit(32usize) as f64*;
    fBase = allocUninit(16usize) as f64*;
    fPert = allocUninit(16usize) as f64*;
    fillBytes(dxZero as usize, 0u8, (m.varCount as usize) * 8usize);
  }
  daeLoadStartVector(m, xTest);

  // Verify symbolic Jacobian against central finite differences
  let jacSym: DaeCsrJac = daeBuildRhsSymbolicJac(m, rhsEqs, 2, sVars, 2);
  if (jacSym.nnz != 4 || jacSym.numColors != 2) return 1;
  daeEvalSymbolicJac(m, jacSym, xTest, dxZero, 0.0, xTest);
  daeCsrToDense(jacSym, jDense);

  let eps: f64 = 1.0e-6;
  for (let c: i32 = 0; c < 2; c += 1) {
    let vid: i32 = 0;
    let orig: f64 = 0.0;
    unsafe { vid = sVars[c]; orig = xTest[vid]; xTest[vid] = orig + eps; }
    daeEvalEqRhs(m, rhsEqs, 2, xTest, dxZero, 0.0, xTest, fPert);
    unsafe { xTest[vid] = orig - eps; }
    daeEvalEqRhs(m, rhsEqs, 2, xTest, dxZero, 0.0, xTest, fBase);
    unsafe {
      xTest[vid] = orig;
      for (let r: i32 = 0; r < 2; r += 1) {
        let fd: f64 = (fPert[r] - fBase[r]) / (2.0 * eps);
        if (abs(jDense[r * 2 + c] - fd) > 1.0e-7) return 2 + r * 2 + c;
      }
    }
  }

  // Forward BE trajectory + discrete reverse-mode adjoint gradient
  let dt: f64 = 0.005;
  let nSteps: i32 = 100;
  let trajX: f64* = 0 as f64*;
  let dgDx: f64* = 0 as f64*;
  let gradAdj: f64* = 0 as f64*;
  unsafe {
    trajX = allocUninit((((nSteps + 1) * m.varCount) as usize) * 8usize) as f64*;
    dgDx = allocUninit(16usize) as f64*;
    gradAdj = allocUninit(16usize) as f64*;
    dgDx[0] = 1.0;
    dgDx[1] = 0.5;
  }
  rolloutNonlinearBE(m, sVars, rhsEqs, trajX, 1.2, 0.8, p0, p1, dt, nSteps);

  let adjOk: bool = daeAdjointSolveDae(m, sVars, pVars, rhsEqs, 2, 2, trajX, 0.0, dt, nSteps, dgDx, gradAdj);
  if (!adjOk) return 10;

  let hP: f64 = 1.0e-6;
  let j0p: f64 = rolloutNonlinearBE(m, sVars, rhsEqs, 0 as f64*, 1.2 + hP, 0.8, p0, p1, dt, nSteps);
  let j0m: f64 = rolloutNonlinearBE(m, sVars, rhsEqs, 0 as f64*, 1.2 - hP, 0.8, p0, p1, dt, nSteps);
  let fdP0: f64 = (j0p - j0m) / (2.0 * hP);

  let j1p: f64 = rolloutNonlinearBE(m, sVars, rhsEqs, 0 as f64*, 1.2, 0.8 + hP, p0, p1, dt, nSteps);
  let j1m: f64 = rolloutNonlinearBE(m, sVars, rhsEqs, 0 as f64*, 1.2, 0.8 - hP, p0, p1, dt, nSteps);
  let fdP1: f64 = (j1p - j1m) / (2.0 * hP);

  unsafe {
    if (abs(gradAdj[0] - fdP0) > 1.0e-5) return 11;
    if (abs(gradAdj[1] - fdP1) > 1.0e-5) return 12;
  }
  return 0;
}

// -----------------------------------------------------------------------------
// (c) Hybrid bouncing-ball zero-crossing event detection + bisection + SM
// -----------------------------------------------------------------------------
export function test_hybrid_bouncing_ball(): i32 {
  arenaInit(32);
  let m: DaeModel = daeNew("BouncingBall", DAE_KIND_DYNAMIC);
  let g: f64 = 9.81;
  let e: f64 = 0.8;
  let h0: f64 = 1.0;

  let vh: i32 = daeAddStateVar(m, "h", h0);
  let vv: i32 = daeAddStateVar(m, "v", 0.0);
  let pg: i32 = daeAddParam(m, "g", g);
  let pe: i32 = daeAddParam(m, "e", e);

  daeAddSimpleEq(m, daeExprDerVar(m, vh), daeExprVar(m, vv));
  daeAddSimpleEq(m, daeExprDerVar(m, vv), daeExprNeg(m, daeExprVar(m, pg)));

  // Zero-crossing indicator: h = 0
  let zcId: i32 = daeAddZeroCrossing(m, daeExprVar(m, vh), 0);

  // State machine: 0=Falling, 1=Bounced, 2=Resting
  let sm: StateMachine = smNew(m, "mode", 0);
  let condImpact: i32 = daeExprBin(m, DAE_OP_LT, daeExprVar(m, vh), daeExprReal(m, 1.0e-6));
  smAddTransition(sm, 0, 1, condImpact, 1, SM_TIMING_IMMEDIATE, SM_RESET_ON_TRANSITION);
  smEmitWhenEqs(sm, m);

  let ev: EventState = daeEventStateNew(1);
  let nv: i32 = m.varCount;
  let x0: f64* = 0 as f64*;
  let x1: f64* = 0 as f64*;
  let dx0: f64* = 0 as f64*;
  let gPrev: f64* = 0 as f64*;
  let gCurr: f64* = 0 as f64*;
  unsafe {
    x0 = allocUninit((nv as usize) * 8usize) as f64*;
    x1 = allocUninit((nv as usize) * 8usize) as f64*;
    dx0 = allocUninit((nv as usize) * 8usize) as f64*;
    gPrev = allocUninit(8usize) as f64*;
    gCurr = allocUninit(8usize) as f64*;
    fillBytes(dx0 as usize, 0u8, (nv as usize) * 8usize);
  }
  daeLoadStartVector(m, x0);

  let dt: f64 = 0.01;
  let t: f64 = 0.0;
  let bounces: i32 = 0;
  let firstImpactT: f64 = -1.0;
  let maxHAfterBounce: f64 = 0.0;

  for (let step: i32 = 0; step < 120; step += 1) {
    daeEvalZeroCrossings(m, x0, dx0, t, x0, gPrev);
    // Exact constant-acceleration step for bouncing ball
    unsafe {
      for (let i: i32 = 0; i < nv; i += 1) x1[i] = x0[i];
      x1[vh] = x0[vh] + x0[vv] * dt - 0.5 * g * dt * dt;
      x1[vv] = x0[vv] - g * dt;
    }
    daeEvalZeroCrossings(m, x1, dx0, t + dt, x0, gCurr);

    if (daeDetectZeroCrossings(ev, gPrev, gCurr, 1.0e-12) > 0) {
      let tEvt: f64 = daeEventBisect(m, zcId, t, t + dt, x0, x1, dx0, dx0, x0, 1.0e-10, 40);
      if (bounces == 0) firstImpactT = tEvt;
      let dt1: f64 = tEvt - t;
      let dt2: f64 = (t + dt) - tEvt;
      unsafe {
        let vImpact: f64 = x0[vv] - g * dt1;
        let vRebound: f64 = -e * vImpact;
        x1[vh] = vRebound * dt2 - 0.5 * g * dt2 * dt2;
        x1[vv] = vRebound - g * dt2;
        // Fire state machine transition on impact
        let xEvt: f64* = allocUninit((nv as usize) * 8usize) as f64*;
        for (let i: i32 = 0; i < nv; i += 1) xEvt[i] = x0[i];
        xEvt[vh] = 0.0;
        smStepEval(sm, m, xEvt, dx0, tEvt, x0);
        x1[sm.modeVarId] = sm.activeState as f64;
      }
      bounces += 1;
    }
    unsafe {
      if (bounces == 1 && x1[vh] > maxHAfterBounce) maxHAfterBounce = x1[vh];
      for (let i: i32 = 0; i < nv; i += 1) x0[i] = x1[i];
    }
    t += dt;
  }

  let exactImpactT: f64 = sqrt(2.0 * h0 / g);
  let exactApexH: f64 = e * e * h0;
  if (bounces < 1) return 1;
  if (abs(firstImpactT - exactImpactT) > 5.0e-3) return 2;
  if (abs(maxHAfterBounce - exactApexH) > 2.0e-3) return 3;
  if (sm.activeState != 1) return 4;

  // Smooth relaxation helpers sanity
  if (abs(daeSmoothStep(0.0, 20.0) - 0.5) > 1.0e-12) return 5;
  if (abs(daeSmoothIf(10.0, 3.0, 7.0, 20.0) - 3.0) > 1.0e-6) return 6;
  if (abs(daeSmoothMax(2.0, 5.0, 50.0) - 5.0) > 1.0e-6) return 7;
  return 0;
}

// -----------------------------------------------------------------------------
// (d) FMI 3.0 XML & C wrapper + Real-time HIL C23 & MIR stepper emission
// -----------------------------------------------------------------------------
export function test_fmu_and_hil_codegen(): i32 {
  arenaInit(32);
  let m: DaeModel = daeNew("MotorDrive", DAE_KIND_DYNAMIC);
  let wu: i32 = daeAddInput(m, "u", 0.0);
  let wx: i32 = daeAddStateVar(m, "omega", 0.0);
  let wy: i32 = daeAddOutput(m, "speed", 0.0);
  let pk: i32 = daeAddParam(m, "K", 5.0);
  let pt: i32 = daeAddParam(m, "tau", 0.2);

  // der(omega) = (K * u - omega) / tau
  let rhs: i32 = daeExprBin(m, DAE_OP_DIV, daeSub(m, daeMul(m, daeExprVar(m, pk), daeExprVar(m, wu)), daeExprVar(m, wx)), daeExprVar(m, pt));
  let eq0: i32 = daeAddSimpleEq(m, daeExprDerVar(m, wx), rhs);
  daeAddSimpleEq(m, daeExprVar(m, wy), daeExprVar(m, wx));

  let xml3: String = daeEmitFmu3Xml(m, "token-abc-123");
  if (!strContains(xml3, "fmiVersion=\"3.0\"")) return 1;
  if (!strContains(xml3, "<Float64 name=\"omega\"")) return 2;
  if (!strContains(xml3, "<ContinuousStateDerivative")) return 3;
  if (!strContains(xml3, "<Output valueReference=")) return 4;
  if (!strContains(xml3, "instantiationToken=\"token-abc-123\"")) return 5;

  let xml2: String = daeEmitFmu2Xml(m, "guid-0001");
  if (!strContains(xml2, "fmiVersion=\"2.0\"")) return 6;
  if (!strContains(xml2, "<ScalarVariable name=\"omega\"")) return 7;

  let cWrap: String = daeEmitFmuCWrapper(m, "MotorDrive", FMI_VERSION_3_0);
  if (!strContains(cWrap, "fmi3GetFloat64")) return 8;
  if (!strContains(cWrap, "fmi3DoStep")) return 9;
  if (!strContains(cWrap, "MotorDrive_FmuInstance")) return 10;

  let sVars: i32* = 0 as i32*;
  let rEqs: i32* = 0 as i32*;
  unsafe {
    sVars = allocUninit(4usize) as i32*;
    rEqs = allocUninit(4usize) as i32*;
    sVars[0] = wx;
    rEqs[0] = eq0;
  }

  let c23: String = daeEmitHilC23(m, "MotorDrive", 0.001, sVars, 1, rEqs, 1);
  if (!strContains(c23, "MotorDrive_step_rk4")) return 11;
  if (!strContains(c23, "MotorDrive_rhs")) return 12;
  if (!strContains(c23, "constexpr double h =")) return 13;

  let mir: String = daeEmitHilMir(m, "MotorDrive", 0.001, sVars, 1, rEqs, 1);
  if (!strContains(mir, "mir.fn @MotorDrive_step_fixed")) return 14;
  if (!strContains(mir, "f64.fma")) return 15;
  return 0;
}

// -----------------------------------------------------------------------------
// (e) MOR (POD/Arnoldi), 1D/2D PDE-MOL, Homotopy continuation & Scalarize
// -----------------------------------------------------------------------------
export function test_mor_pde_homotopy_scalarize(): i32 {
  arenaInit(32);

  // 1. Homotopy continuation on x^3 - 2*x - 5 = 0 starting from x - 2 = 0
  let hm: DaeModel = daeNew("HomTest", DAE_KIND_STATIC);
  let hx: i32 = daeAddRealVar(hm, "x", 0.0);
  let actual: i32 = daeSub(hm, daeSub(hm, daeExprBin(hm, DAE_OP_POW, daeExprVar(hm, hx), daeExprReal(hm, 3.0)), daeMul(hm, daeExprReal(hm, 2.0), daeExprVar(hm, hx))), daeExprReal(hm, 5.0));
  let simp: i32 = daeSub(hm, daeExprVar(hm, hx), daeExprReal(hm, 2.0));
  let hEq: i32 = daeAddSimpleEq(hm, daeExprCall2(hm, DAE_FN_HOMOTOPY, actual, simp), daeExprReal(hm, 0.0));

  let hVars: i32* = 0 as i32*;
  let hEqs: i32* = 0 as i32*;
  let hX: f64* = 0 as f64*;
  let hDx: f64* = 0 as f64*;
  unsafe {
    hVars = allocUninit(4usize) as i32*;
    hEqs = allocUninit(4usize) as i32*;
    hX = allocUninit(8usize) as f64*;
    hDx = allocUninit(8usize) as f64*;
    hVars[0] = hx; hEqs[0] = hEq;
    hX[0] = 0.0; hDx[0] = 0.0;
  }
  let hRes: HomotopyResult = daeHomotopySolve(hm, hVars, hEqs, 1, hX, hDx, 0.0, hX, 1.0e-10, 50, 20);
  if (!hRes.converged) return 1;
  unsafe {
    if (abs(hX[0] - 2.0945514815423265) > 1.0e-8) return 2;
  }

  // 2. 1D Neumann heat equation energy conservation + 2D heat equation count
  let pm1: DaeModel = daeNew("Heat1D", DAE_KIND_DYNAMIC);
  let f1: i32 = daeMolHeat1DNeumann(pm1, "T", 5, 1.0, 0.2, 300.0);
  if (f1 != 0 || pm1.varCount != 5 || pm1.eqCount != 5) return 3;
  let tx: f64* = 0 as f64*;
  let tdx: f64* = 0 as f64*;
  let tdOut: f64* = 0 as f64*;
  let teqs: i32* = 0 as i32*;
  unsafe {
    tx = allocUninit(40usize) as f64*;
    tdx = allocUninit(40usize) as f64*;
    tdOut = allocUninit(40usize) as f64*;
    teqs = allocUninit(20usize) as i32*;
    tx[0] = 100.0; tx[1] = 200.0; tx[2] = 400.0; tx[3] = 250.0; tx[4] = 150.0;
    fillBytes(tdx as usize, 0u8, 40usize);
    for (let i: i32 = 0; i < 5; i += 1) teqs[i] = i;
  }
  daeEvalEqRhs(pm1, teqs, 5, tx, tdx, 0.0, tx, tdOut);
  let sumDeriv: f64 = 0.0;
  unsafe {
    for (let i: i32 = 0; i < 5; i += 1) sumDeriv += tdOut[i];
  }
  if (abs(sumDeriv) > 1.0e-10) return 4;

  let pm2: DaeModel = daeNew("Heat2D", DAE_KIND_DYNAMIC);
  daeMolHeat2D(pm2, "T", 3, 4, 0.5, 0.1, 0.1, 0.0, 1.0);
  if (pm2.varCount != 12 || pm2.eqCount != 12) return 5;

  // 3. POD / Galerkin reduction on rank-1 snapshot matrix & Arnoldi orthogonality
  let snaps: f64* = 0 as f64*;
  let aMat: f64* = 0 as f64*;
  let bVec: f64* = 0 as f64*;
  let zTmp: f64* = 0 as f64*;
  let xRec: f64* = 0 as f64*;
  let kV: f64* = 0 as f64*;
  unsafe {
    snaps = allocUninit(12usize * 8usize) as f64*; // 4 x 3 col-major
    // All columns proportional to [1, 2, 0, -1]
    snaps[0] = 1.0; snaps[1] = 2.0; snaps[2] = 0.0; snaps[3] = -1.0;
    snaps[4] = 2.0; snaps[5] = 4.0; snaps[6] = 0.0; snaps[7] = -2.0;
    snaps[8] = -0.5; snaps[9] = -1.0; snaps[10] = 0.0; snaps[11] = 0.5;
    aMat = allocUninit(16usize * 8usize) as f64*;
    fillBytes(aMat as usize, 0u8, 16usize * 8usize);
    aMat[0] = -1.0; aMat[5] = -2.0; aMat[10] = -3.0; aMat[15] = -4.0;
    bVec = allocUninit(4usize * 8usize) as f64*;
    bVec[0] = 1.0; bVec[1] = 1.0; bVec[2] = 1.0; bVec[3] = 1.0;
    zTmp = allocUninit(8usize) as f64*;
    xRec = allocUninit(32usize) as f64*;
    kV = allocUninit(12usize * 8usize) as f64*;
  }
  let pod: PodModel = daePodBuildReduced(4, 3, snaps, 1, aMat, bVec);
  if (!pod.converged) return 6;
  daePodProject(4, 1, pod.basisV, snaps, zTmp);
  daePodReconstruct(4, 1, pod.basisV, zTmp, xRec);
  unsafe {
    for (let i: i32 = 0; i < 4; i += 1) {
      if (abs(xRec[i] - snaps[i]) > 1.0e-8) return 7;
    }
  }
  let kDim: i32 = daeKrylovArnoldi(4, 3, aMat, bVec, kV);
  if (kDim != 3) return 8;
  // Check V^T * V = I_3
  unsafe {
    for (let i: i32 = 0; i < 3; i += 1) {
      for (let j: i32 = 0; j < 3; j += 1) {
        let dot: f64 = 0.0;
        for (let r: i32 = 0; r < 4; r += 1) dot += kV[i * 4 + r] * kV[j * 4 + r];
        let want: f64 = 1.0 if i == j else 0.0;
        if (abs(dot - want) > 1.0e-10) return 9;
      }
    }
  }

  // 4. Array shape + daeScalarize unrolling for-equation
  let sm: DaeModel = daeNew("ArrayTest", DAE_KIND_DYNAMIC);
  let sh1: i32 = daeShapeNew1D(sm, 4);
  let arrV: i32 = daeAddRealVar(sm, "arr", 0.0);
  daeSetShape(sm, arrV, sh1);
  let itV: i32 = daeAddVar(sm, "idx", DAE_TYPE_INT, DAE_VAR_PARAM, 0, DAE_VFLAG_NONE, 0.0);
  daeAddForEq(sm, itV, 0, 3, daeExprSubscript(sm, daeExprVar(sm, arrV), -1, -1), daeExprVar(sm, itV));
  daeScalarize(sm);
  if (daeFindVar(sm, "arr_0") < 0 || daeFindVar(sm, "arr_3") < 0) return 10;
  if (daeActiveEqCount(sm) != 4) return 11;

  return 0;
}
