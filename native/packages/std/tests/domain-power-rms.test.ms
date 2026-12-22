// SPDX-License-Identifier: AGPL-3.0-or-later
// Test suite for `@modelscript/std/domain/power/rms-index`:
//   1. Control-block primitives (power-blocks.ms)
//   2. AC Newton-Raphson, DC Power Flow, Economic Dispatch, DC-OPF, AC-OPF (power-flow.ms)
//   3. Dynamic model registry & 62-model family bank (models/)
//   4. Schur-complement & Francis double-shift QR modal analysis (power-modal.ms)
//   5. Sparse shift-invert Arnoldi modal solver (power-modal-sparse.ms, dim <= 64 and dim > 64)
//   6. Simultaneous implicit trapezoidal RMS DAE solver + fault/relay events (power-rms-dae.ms)
//   7. Power system study kernels: islands, N-1, CPF, breaker duty, CCT, MOV, VSC, THD, freq scan (power-studies.ms)

import { PI, TAU, abs, isFinite, sin, sqrt } from "@modelscript/std/core/math";
import { alloc, arenaInit } from "@modelscript/std/mem/arena";
import {
  AcOpfResult,
  BranchId,
  BusId,
  BusType,
  DcOpfResult,
  DcOpfSolver,
  DyrModelBank,
  DyrModelFamily,
  DyrModelKind,
  EmtVscState,
  GenId,
  MK_ESST1A,
  MK_GENROU,
  MK_TGOV1,
  ModalAnalysisResult,
  PbOut,
  PowerFlowResult,
  PowerFlowSolver,
  RmsDaeSystem,
  SparseModalResult,
  acOpfSolveKernel,
  dcOpfSolverNew,
  dyrBankAddRecord,
  dyrBankCountByFamily,
  dyrBankInitAll,
  dyrBankStepAll,
  dyrExciterInitKernel,
  dyrGovernorInitKernel,
  dyrModelBankNew,
  dyrModelKindFamily,
  dyrResolveModelKind,
  dyrSyncGenInitKernel,
  emtFreqScanKernel,
  emtMovCurrentKernel,
  emtThdPercentKernel,
  emtVscStepKernel,
  modalAnalyzeMatrix,
  modalComputeEigenvalues,
  modalDenseToCsr,
  modalReduceStateMatrix,
  modalSparseShiftInvert,
  pbClamp,
  pbDeadband,
  pbExponentialSat,
  pbFirstOrderLag,
  pbLeadLag,
  pbNonWindupIntegrator,
  pbNonWindupLag,
  pbQuadraticSat,
  pbRateLimitedLag,
  pbWashout,
  pbWindupLag,
  pfBreakerDutyKaKernel,
  pfContingencyScreenKernel,
  pfContinuationStepKernel,
  pfDetectIslandsKernel,
  powerFlowSolverNew,
  rmsCctSearchKernel,
  rmsDaeAddDynLoad,
  rmsDaeAddEvent,
  rmsDaeAddFacts,
  rmsDaeAddIbr,
  rmsDaeAddMachine,
  rmsDaeAddRelay,
  rmsDaeInitFromPowerFlow,
  rmsDaeNew,
  rmsDaeRun,
  rmsDaeSetMachinePss,
  rmsDaeSetProbeBus,
  rmsDaeStepTrap,
} from "../src/domain/power/rms-index";
import { CsrMatrix } from "../src/math/sparse";

function assertClose(a: f64, b: f64, tol: f64): bool {
  return isFinite(a) && isFinite(b) && abs(a - b) <= tol;
}

function make3BusPf(): PowerFlowSolver {
  let pf: PowerFlowSolver = powerFlowSolverNew(3, 3, 100.0);
  // Bus 0: Slack, Bus 1: PV gen (50 MW), Bus 2: PQ load (-100 MW, -30 Mvar)
  pf.setBus(0 as BusId, BusType.Slack, 1.02, 0.0, 0.0, 0.0);
  pf.setBus(1 as BusId, BusType.Pv, 1.01, 0.0, 50.0, 0.0);
  pf.setBus(2 as BusId, BusType.Pq, 1.0, 0.0, -100.0, -30.0);
  pf.setBranch(0 as BranchId, 0 as BusId, 1 as BusId, 0.02, 0.08, 0.02, 200.0);
  pf.setBranch(1 as BranchId, 0 as BusId, 2 as BusId, 0.03, 0.12, 0.02, 200.0);
  pf.setBranch(2 as BranchId, 1 as BusId, 2 as BusId, 0.02, 0.10, 0.02, 200.0);
  pf.buildYbus();
  return pf;
}

export function test_power_blocks(): i32 {
  if (!assertClose(pbClamp(5.0, -1.0, 2.0), 2.0, 1.0e-12)) return 1;
  if (!assertClose(pbClamp(-5.0, -1.0, 2.0), -1.0, 1.0e-12)) return 2;
  if (!assertClose(pbDeadband(0.02, -0.05, 0.05), 0.0, 1.0e-12)) return 3;
  if (!assertClose(pbDeadband(0.10, -0.05, 0.05), 0.05, 1.0e-12)) return 4;
  if (!assertClose(pbDeadband(-0.10, -0.05, 0.05), -0.05, 1.0e-12)) return 5;

  let lag: PbOut = pbFirstOrderLag(1.0, 2.0, 1.5, 0.5);
  if (!assertClose(lag.dx, 4.0, 1.0e-12) || !assertClose(lag.y, 1.0, 1.0e-12) || lag.algebraic != 0) return 6;

  let lagAlg: PbOut = pbFirstOrderLag(1.0, 2.0, 1.5, 0.0);
  if (!assertClose(lagAlg.y, 3.0, 1.0e-12) || lagAlg.algebraic != 1) return 7;

  let wl: PbOut = pbWindupLag(3.0, 4.0, 1.0, 0.5, 0.0, 2.0);
  if (!assertClose(wl.y, 2.0, 1.0e-12) || wl.clamped != 1) return 8;

  let nwl: PbOut = pbNonWindupLag(2.0, 3.0, 1.0, 0.5, 0.0, 2.0);
  if (!assertClose(nwl.dx, 0.0, 1.0e-12) || !assertClose(nwl.y, 2.0, 1.0e-12) || nwl.clamped != 1) return 9;

  let nwi: PbOut = pbNonWindupIntegrator(1.0, 2.0, 0.5, 0.0, 1.0);
  if (!assertClose(nwi.dx, 0.0, 1.0e-12) || nwi.clamped != 1) return 10;

  let ll: PbOut = pbLeadLag(0.0, 2.0, 0.5, 1.0);
  if (!assertClose(ll.dx, 2.0, 1.0e-12) || !assertClose(ll.y, 1.0, 1.0e-12)) return 11;

  let wo: PbOut = pbWashout(0.2, 1.0, 2.0, 0.5);
  if (!assertClose(wo.y, 1.8, 1.0e-12) || !assertClose(wo.dx, 3.6, 1.0e-12)) return 12;

  let rl: PbOut = pbRateLimitedLag(0.0, 10.0, 0.1, -1.0, 2.0, -5.0, 5.0);
  if (!assertClose(rl.dx, 2.0, 1.0e-12)) return 13;

  let q1: f64 = pbQuadraticSat(1.0, 1.0, 0.1, 1.2, 0.4);
  let q2: f64 = pbQuadraticSat(1.2, 1.0, 0.1, 1.2, 0.4);
  if (!assertClose(q1, 0.1, 1.0e-6) || !assertClose(q2, 0.4, 1.0e-6)) return 14;

  let e1: f64 = pbExponentialSat(1.0, 1.0, 0.1, 1.2, 0.4);
  let e2: f64 = pbExponentialSat(1.2, 1.0, 0.1, 1.2, 0.4);
  if (!assertClose(e1, 0.1, 1.0e-6) || !assertClose(e2, 0.4, 1.0e-6)) return 15;

  return 0;
}

export function test_power_flow_and_opf(): i32 {
  arenaInit(64);
  let pf: PowerFlowSolver = make3BusPf();
  let res: PowerFlowResult = pf.solveAcNewtonRaphson(1.0e-9, 30);
  if (!res.converged) return 1;
  if (res.maxMismatchPu > 1.0e-8) return 2;
  if (res.totalLossMw <= 0.0 || res.totalLossMw > 15.0) return 3;

  unsafe {
    let pBr = alloc(24usize) as f64*;
    let qBr = alloc(24usize) as f64*;
    let lBr = alloc(24usize) as f64*;
    let totL: f64 = pf.computeBranchFlows(pBr, qBr, lBr);
    if (!assertClose(totL, res.totalLossMw, 1.0e-9)) return 4;
    if (pf.vm[2] <= 0.85 || pf.vm[2] >= 1.05) return 5;

    let flowsDc = alloc(24usize) as f64*;
    if (!pf.solveDc(flowsDc)) return 6;
    if (!isFinite(flowsDc[1]) || flowsDc[1] <= 0.0) return 7;

    // Economic Dispatch & DC-OPF
    let opf: DcOpfSolver = dcOpfSolverNew(3, 2, 3, 100.0);
    opf.setSlackBus(0 as BusId);
    opf.setBusLoad(2 as BusId, 120.0);
    opf.setGen(0 as GenId, 0 as BusId, 10.0, 200.0, 0.0, 20.0, 0.05);
    opf.setGen(1 as GenId, 1 as BusId, 10.0, 200.0, 0.0, 25.0, 0.08);
    opf.setBranch(0 as BranchId, 0 as BusId, 1 as BusId, 0.02, 0.08, 0.0, 200.0);
    opf.setBranch(1 as BranchId, 0 as BusId, 2 as BusId, 0.03, 0.12, 0.0, 200.0);
    opf.setBranch(2 as BranchId, 1 as BusId, 2 as BusId, 0.02, 0.10, 0.0, 200.0);

    let pg = alloc(16usize) as f64*;
    let th = alloc(24usize) as f64*;
    let fl = alloc(24usize) as f64*;
    let lmps = alloc(24usize) as f64*;
    let lam: f64 = opf.solveEconomicDispatch(120.0, pg);
    if (!assertClose(pg[0] + pg[1], 120.0, 1.0e-4) || lam <= 20.0) return 8;

    let dcRes: DcOpfResult = opf.solveDcOpf(true, 10, pg, th, fl, lmps);
    if (!dcRes.feasible) return 9;
    if (!assertClose(dcRes.totalGenMw, 120.0, 1.0)) return 10;

    // AC-OPF
    let bt = alloc(12usize) as i32*;
    bt[0] = 0; bt[1] = 1; bt[2] = 2;
    let v0 = alloc(24usize) as f64*;
    v0[0] = 1.02; v0[1] = 1.01; v0[2] = 1.0;
    let ql = alloc(24usize) as f64*;
    ql[0] = 0.0; ql[1] = 0.0; ql[2] = 20.0;
    let outVm = alloc(24usize) as f64*;
    let outVa = alloc(24usize) as f64*;
    let acRes: AcOpfResult = acOpfSolveKernel(opf, bt, v0, ql, 1.0e-6, 25, pg, outVm, outVa);
    if (!acRes.converged || acRes.totalLossMw <= 0.0) return 11;
  }
  return 0;
}

export function test_dynamic_model_registry(): i32 {
  arenaInit(64);
  if (dyrResolveModelKind("genrou" as u8*, 6) != (DyrModelKind.GENROU as i32)) return 1;
  if (dyrResolveModelKind(" 'ESST1A' " as u8*, 10) != (DyrModelKind.ESST1A as i32)) return 2;
  if (dyrResolveModelKind("REGCAU1" as u8*, 7) != (DyrModelKind.REGC_A as i32)) return 3;
  if (dyrResolveModelKind("WECCGFM" as u8*, 7) != (DyrModelKind.REGFM_A1 as i32)) return 4;
  if (dyrResolveModelKind("CIM5BL" as u8*, 6) != (DyrModelKind.CIM5 as i32)) return 5;
  if (dyrResolveModelKind("SWSHNT" as u8*, 6) != (DyrModelKind.SVSMO1 as i32)) return 6;
  if (dyrResolveModelKind("BUSFRQ" as u8*, 6) != (DyrModelKind.BUSFRQ as i32)) return 7;
  if (dyrModelKindFamily(DyrModelKind.GENROU as i32) != (DyrModelFamily.Generator as i32)) return 8;
  if (dyrModelKindFamily(DyrModelKind.REGFM_A1 as i32) != (DyrModelFamily.Ibr as i32)) return 9;
  if (dyrModelKindFamily(DyrModelKind.LD1PAC as i32) != (DyrModelFamily.Load as i32)) return 10;

  let bank: DyrModelBank = dyrModelBankNew(8);
  unsafe {
    let pZero = alloc(16usize * 8usize) as f64*;
    dyrBankAddRecord(bank, 1, DyrModelKind.GENROU as i32, 0, pZero);
    dyrBankAddRecord(bank, 1, DyrModelKind.ESST1A as i32, 0, pZero);
    dyrBankAddRecord(bank, 1, DyrModelKind.TGOV1 as i32, 0, pZero);
    dyrBankAddRecord(bank, 1, DyrModelKind.PSS2A as i32, 0, pZero);
    dyrBankAddRecord(bank, 2, DyrModelKind.REGC_A as i32, 0, pZero);
    dyrBankAddRecord(bank, 2, DyrModelKind.REGFM_A1 as i32, 0, pZero);
    dyrBankAddRecord(bank, 3, DyrModelKind.CIM5 as i32, 0, pZero);
    dyrBankAddRecord(bank, 3, DyrModelKind.LD1PAC as i32, 0, pZero);
    // Triggers dynamic growth past initial capacity of 8
    dyrBankAddRecord(bank, 3, DyrModelKind.SVSMO1 as i32, 0, pZero);
    dyrBankAddRecord(bank, 3, DyrModelKind.CDC4T as i32, 0, pZero);
    dyrBankAddRecord(bank, 3, DyrModelKind.FRQTPAT as i32, 0, pZero);
    dyrBankAddRecord(bank, 3, DyrModelKind.BUSFRQ as i32, 0, pZero);

    if (bank.count != 12) return 11;
    if (dyrBankCountByFamily(bank, DyrModelFamily.Ibr as i32) != 2) return 12;
    if (dyrBankCountByFamily(bank, DyrModelFamily.Load as i32) != 2) return 13;

    dyrBankInitAll(bank);
    for (let s: i32 = 0; s < 10; s += 1) {
      dyrBankStepAll(bank, 0.005, 0.98, 1.001);
    }
    for (let i: i32 = 0; i < bank.count; i += 1) {
      if (!isFinite(bank.outVal[i])) return 14;
    }
  }
  return 0;
}

export function test_modal_dense_and_sparse(): i32 {
  arenaInit(64);
  unsafe {
    // 1. Schur complement: fx = [[-1, 0], [0, -2]], fy = [[1], [0]], gx = [[1, 0]], gy = [[2]]
    // A_red = fx - fy * gy^-1 * gx = [[-1.5, 0], [0, -2]]
    let fx = alloc(32usize) as f64*;
    let fy = alloc(16usize) as f64*;
    let gx = alloc(16usize) as f64*;
    let gy = alloc(8usize) as f64*;
    let aOut = alloc(32usize) as f64*;
    fx[0] = -1.0; fx[1] = 0.0; fx[2] = 0.0; fx[3] = -2.0;
    fy[0] = 1.0; fy[1] = 0.0;
    gx[0] = 1.0; gx[1] = 0.0;
    gy[0] = 2.0;
    if (!modalReduceStateMatrix(2, 1, fx, fy, gx, gy, aOut)) return 1;
    if (!assertClose(aOut[0], -1.5, 1.0e-12) || !assertClose(aOut[3], -2.0, 1.0e-12)) return 2;

    // 2. Oscillatory 2x2 matrix: eigenvalues -0.5 +/- j*4.0
    let osc = alloc(32usize) as f64*;
    osc[0] = -0.5; osc[1] = 4.0;
    osc[2] = -4.0; osc[3] = -0.5;
    let reOut = alloc(16usize) as f64*;
    let imOut = alloc(16usize) as f64*;
    let cnt: i32 = modalComputeEigenvalues(osc, 2, reOut, imOut);
    if (cnt != 2) return 3;
    if (!assertClose(reOut[0], -0.5, 1.0e-9) || !assertClose(abs(imOut[0]), 4.0, 1.0e-9)) return 4;

    let mRes: ModalAnalysisResult = modalAnalyzeMatrix(osc, 2);
    if ((mRes as usize) == 0 || mRes.nModes != 1 || mRes.unstableCount != 0) return 5;
    let expectedZeta: f64 = 0.5 / sqrt(0.25 + 16.0);
    if (!assertClose(mRes.modeDampingRatio[0], expectedZeta, 1.0e-6)) return 6;
    if (!assertClose(mRes.modeFreqHz[0], 4.0 / TAU, 1.0e-6)) return 7;

    // 3. Sparse shift-invert Arnoldi (small path, dim <= 64)
    let fxCsr: CsrMatrix = modalDenseToCsr(2, 2, fx, 1.0e-15);
    let fyCsr: CsrMatrix = modalDenseToCsr(2, 1, fy, 1.0e-15);
    let gxCsr: CsrMatrix = modalDenseToCsr(1, 2, gx, 1.0e-15);
    let gyCsr: CsrMatrix = modalDenseToCsr(1, 1, gy, 1.0e-15);
    let sRes: SparseModalResult = modalSparseShiftInvert(2, 1, fxCsr, fyCsr, gxCsr, gyCsr, -1.2, 2, 2);
    if ((sRes as usize) == 0 || sRes.nConverged < 2) return 8;
    if (!assertClose(sRes.re[0], -1.5, 1.0e-5) && !assertClose(sRes.re[1], -1.5, 1.0e-5)) return 9;

    // 4. Sparse shift-invert Arnoldi (large cached sparse LU path, dim = 70 > 64)
    let nBig: i32 = 70;
    let nbU: usize = nBig as usize;
    let rpBig = alloc((nbU + 1usize) * sizeof(isize)) as isize*;
    let ciBig = alloc(nbU * sizeof(isize)) as isize*;
    let vBig = alloc(nbU * 8usize) as f64*;
    for (let i: i32 = 0; i < nBig; i += 1) {
      rpBig[i as isize] = i as isize;
      ciBig[i as isize] = i as isize;
      vBig[i] = -0.5 - 0.1 * (i as f64);
    }
    rpBig[nBig as isize] = nBig as isize;
    let bigMat = CsrMatrix.fromRaw(nBig as isize, nBig as isize, nBig as isize, rpBig, ciBig, vBig);
    let emptyCsr = 0 as CsrMatrix;
    let bigRes: SparseModalResult = modalSparseShiftInvert(nBig, 0, bigMat, emptyCsr, emptyCsr, emptyCsr, -0.45, 2, 8);
    if ((bigRes as usize) == 0 || bigRes.nConverged < 1) return 10;
    if (!assertClose(bigRes.re[0], -0.5, 1.0e-4)) return 11;
  }
  return 0;
}

export function test_rms_dae_solver(): i32 {
  arenaInit(128);
  let pf: PowerFlowSolver = make3BusPf();
  let pfRes: PowerFlowResult = pf.solveAcNewtonRaphson(1.0e-10, 30);
  if (!pfRes.converged) return 1;

  let sys: RmsDaeSystem = rmsDaeNew(pf, 4, 8);
  let m0: i32 = rmsDaeAddMachine(sys, 0, 100.0, 4.0, 2.0, 1.8, 1.7, 0.3, 0.55, 6.0, 0.5, 0.002, 50.0, 0.05, 0.05, 0.5, 2.0);
  let m1: i32 = rmsDaeAddMachine(sys, 1, 100.0, 3.5, 1.5, 1.6, 1.5, 0.28, 0.5, 5.0, 0.5, 0.002, 40.0, 0.05, 0.05, 0.4, 1.5);
  if (m0 != 0 || m1 != 1) return 2;
  rmsDaeSetMachinePss(sys, m0, 10.0, 5.0, 0.2, 0.05, -0.1, 0.1);
  rmsDaeSetProbeBus(sys, 2);

  let initRes: f64 = rmsDaeInitFromPowerFlow(sys);
  if (initRes > 1.0e-8) return 3;

  // Apply a brief 3-phase fault on bus 2 at t=0.05s and clear at t=0.10s
  rmsDaeAddEvent(sys, 1, 0.05, 2, 0.01, 0.05, 0.0, 0.0);
  rmsDaeAddEvent(sys, 2, 0.10, 2, 0.0, 0.0, 0.0, 0.0);

  unsafe {
    let maxPts: i32 = 200;
    let outT = alloc((maxPts as usize) * 8usize) as f64*;
    let outD = alloc((maxPts as usize) * 8usize) as f64*;
    let outV = alloc((maxPts as usize) * 8usize) as f64*;
    let nPts: i32 = rmsDaeRun(sys, 0.20, 0.01, outT, outD, outV, maxPts);
    if (nPts < 10) return 4;
    if (!assertClose(outT[nPts - 1], 0.20, 1.0e-9)) return 5;
    // Check voltage sag occurred during fault
    let minV: f64 = 10.0;
    for (let i: i32 = 0; i < nPts; i += 1) {
      if (!isFinite(outD[i]) || !isFinite(outV[i])) return 6;
      if (outV[i] < minV) minV = outV[i];
    }
    if (minV >= 0.7) return 7;

    // Extended device smoke test: IBR + dynamic load + FACTS + relay
    let pf2: PowerFlowSolver = make3BusPf();
    pf2.solveAcNewtonRaphson(1.0e-9, 30);
    let sys2: RmsDaeSystem = rmsDaeNew(pf2, 4, 8);
    rmsDaeAddMachine(sys2, 0, 100.0, 4.0, 2.0, 1.8, 1.7, 0.3, 0.55, 6.0, 0.5, 0.002, 50.0, 0.05, 0.05, 0.5, 2.0);
    rmsDaeAddIbr(sys2, 1, DyrModelKind.REGC_A as i32, 100.0, 1.2, 2.0, 0.05, 0.02, 0.05, 0.05, 2.0, 0.15);
    rmsDaeAddDynLoad(sys2, 2, DyrModelKind.CIM5 as i32, 0.0, 0.0, 0.5, 1.2, 0.02, 0.18, 2.0);
    rmsDaeAddFacts(sys2, 2, DyrModelKind.SVSMO1 as i32, 0.0, 0.05, 50.0, 0.02, -1.0, 1.5);
    rmsDaeAddRelay(sys2, 2, DyrModelKind.VTGTPAT as i32, 3, 2, 0.5, 1.3, 0.05);
    let res2: f64 = rmsDaeInitFromPowerFlow(sys2);
    if (res2 > 1.0e-6) return 8;
    if (!rmsDaeStepTrap(sys2, 0.01)) return 9;
  }
  return 0;
}

export function test_power_studies(): i32 {
  arenaInit(64);
  unsafe {
    let pf: PowerFlowSolver = make3BusPf();
    pf.solveAcNewtonRaphson(1.0e-9, 30);

    // 1. Island detection: connected (1 island) vs split (2 islands)
    let isl = alloc(12usize) as i32*;
    if (pfDetectIslandsKernel(pf, isl) != 1) return 1;
    pf.status[1] = 0;
    pf.status[2] = 0;
    if (pfDetectIslandsKernel(pf, isl) != 2) return 2;
    pf.status[1] = 1;
    pf.status[2] = 1;
    pf.buildYbus();

    // 2. N-1 contingency screening
    let maxDev = alloc(8usize) as f64*;
    let vio: i32 = pfContingencyScreenKernel(pf, maxDev);
    if (vio < 0 || !isFinite(maxDev[0])) return 3;

    // 3. P-V continuation power flow
    let lam: f64 = pfContinuationStepKernel(pf, 0.25, 10);
    if (lam < 1.25) return 4;

    // 4. Breaker duty (kA)
    let ka: f64 = pfBreakerDutyKaKernel(pf, 0, 230.0, 0.15);
    if (ka <= 0.5 || !isFinite(ka)) return 5;

    // 5. CCT search using 9A's DYR kernels
    let gP = alloc(16usize * 8usize) as f64*;
    let gS = alloc(16usize * 8usize) as f64*;
    let eP = alloc(16usize * 8usize) as f64*;
    let eS = alloc(16usize * 8usize) as f64*;
    let vP = alloc(16usize * 8usize) as f64*;
    let vS = alloc(16usize * 8usize) as f64*;
    dyrSyncGenInitKernel(MK_GENROU, 0, gP, gS, 1.0, 0.8, 0.1);
    dyrExciterInitKernel(MK_ESST1A, 0, eP, eS, 1.0, gS[7]);
    dyrGovernorInitKernel(MK_TGOV1, 0, vP, vS, 0.8);
    let cct: f64 = rmsCctSearchKernel(0, gP, gS, 0, eP, eS, 0, vP, vS, 0.05, 0.5, 0.01);
    if (cct < 0.04 || cct > 0.51) return 6;

    // 6. MOV arrester
    let iMov: f64 = emtMovCurrentKernel(120000.0, 100000.0, 10.0, 20.0);
    if (iMov <= 10.0 || !isFinite(iMov)) return 7;

    // 7. VSC dq-axis PI controller
    let vsc: EmtVscState = new EmtVscState();
    vsc.kp = 0.5; vsc.ki = 10.0; vsc.idRef = 1.0; vsc.iqRef = 0.2;
    vsc.intD = 0.0; vsc.intQ = 0.0; vsc.vdCmd = 0.0; vsc.vqCmd = 0.0;
    let vMag: f64 = emtVscStepKernel(vsc, 0.001, 0.5, 0.0);
    if (vMag <= 0.0 || !isFinite(vMag)) return 8;

    // 8. IEEE 519 THD%: pure sine ~ 0%, with 10% 5th harmonic ~ 10%
    let nS: i32 = 64;
    let samples = alloc((nS as usize) * 8usize) as f64*;
    for (let k: i32 = 0; k < nS; k += 1) {
      samples[k] = sin(TAU * (k as f64) / (nS as f64));
    }
    let thdPure: f64 = emtThdPercentKernel(samples, nS, nS);
    if (thdPure > 1.0e-6) return 9;
    for (let k: i32 = 0; k < nS; k += 1) {
      let ang: f64 = TAU * (k as f64) / (nS as f64);
      samples[k] = sin(ang) + 0.1 * sin(5.0 * ang);
    }
    let thdDist: f64 = emtThdPercentKernel(samples, nS, nS);
    if (!assertClose(thdDist, 10.0, 1.0e-4)) return 10;

    // 9. Series RLC frequency scan: resonance near 60 Hz for L=0.01H, C=1/(w^2*L)
    let w0: f64 = TAU * 60.0;
    let lH: f64 = 0.01;
    let cF: f64 = 1.0 / (w0 * w0 * lH);
    let zOut = alloc(21usize * 8usize) as f64*;
    emtFreqScanKernel(2.0, lH, cF, 40.0, 80.0, 21, zOut);
    // Index 10 is exactly 60.0 Hz where |Z| == R == 2.0
    if (!assertClose(zOut[10], 2.0, 1.0e-6)) return 11;
    if (zOut[0] <= zOut[10] || zOut[20] <= zOut[10]) return 12;
  }
  return 0;
}

export function main(): i32 {
  let r: i32 = test_power_blocks();
  if (r != 0) return 100 + r;
  r = test_power_flow_and_opf();
  if (r != 0) return 200 + r;
  r = test_dynamic_model_registry();
  if (r != 0) return 300 + r;
  r = test_modal_dense_and_sparse();
  if (r != 0) return 400 + r;
  r = test_rms_dae_solver();
  if (r != 0) return 500 + r;
  r = test_power_studies();
  if (r != 0) return 600 + r;
  return 0;
}
