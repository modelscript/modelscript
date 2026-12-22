// SPDX-License-Identifier: AGPL-3.0-or-later
// Domain tests for `@modelscript/std/domain/{robotics,twin,humanities}`.

import { abs, PI, sqrt } from "@modelscript/std/core/math";
import { alloc, arenaInit } from "@modelscript/std/mem/arena";
import { Rng } from "@modelscript/std/math/random";
import { daeActiveEqCount, daeActiveVarCount, daeEvalResiduals, daeLoadStartVector } from "@modelscript/std/dae/dae-model";
import {
  DcMotorPlant,
  dcMotorBuildDae,
  dcMotorEncoderTicks,
  dcMotorInit,
  dcMotorStep,
  featherstonePlanarAba,
} from "@modelscript/std/domain/robotics/index";
import {
  DamageLaw,
  DigitalTwin,
  DoeStrategy,
  DriftDetector,
  DriftSeverity,
  HmcWorkspace,
  ParticleFilter,
  PceBasis,
  PceModel,
  RulPredictor,
  TwinFilterMode,
  TwinStatus,
  UkfFilter,
  VectorFitModel,
  doeGenerateLhs,
  doeGenerateQuasiRandom,
  doeSampleCount,
  formIhlrfStep,
  identifySubspaceN4sid,
  mheWindowLoss,
  normalCdfF64,
  normalQuantileF64,
  palcBorderedSolve,
  palcComputeUnitTangent,
  pceEvalPoly1D,
  runIrkaMor,
  sobolJansenIndices,
  sormBreitungProb,
  svdThinJacobi,
} from "@modelscript/std/domain/twin/index";
import {
  CliodynamicsConfig,
  CosimMethod,
  EpidemicConfig,
  HumanitiesConflictKind,
  HumanitiesCoordinator,
  HumanitiesSatStatus,
  LinguisticConfig,
  LiveCosimOrchestrator,
  MultiphysicsPortCoupler,
  PortCouplingRole,
  QuantitativeTextModel,
  SpanId,
  StandoffEdgeId,
  StandoffGraphArena,
  WasmCosimMaster,
} from "@modelscript/std/domain/humanities/index";

function identityModelFn(xIn: f64*, xOut: f64*, ctx: usize): void {
  let _c = ctx;
  unsafe {
    xOut[0] = xIn[0];
    xOut[1] = xIn[1];
  }
}

function measFirstCoordFn(xIn: f64*, zOut: f64*, ctx: usize): void {
  let _c = ctx;
  unsafe {
    zOut[0] = xIn[0];
  }
}

function testRobotics(): i32 {
  let motor: DcMotorPlant = DcMotorPlant.create(1.0f32, 0.01f32, 0.1f32, 0.1f32, 0.001f32, 0.001f32, 12.0f32, 1440);
  let mPtr: usize = motor as usize;
  for (let i: i32 = 0; i < 50; i += 1) {
    dcMotorStep(mPtr, 0.5f32, 0.0f32, 0.002f32);
  }
  if (motor.omegaRadPerSec <= 1.0f32) return 101;
  if (motor.thetaRad <= 0.0f32) return 102;
  if (dcMotorEncoderTicks(mPtr) <= 0) return 103;

  // Verify `dcMotorBuildDae` builds a valid 3-state, 3-equation, 12-variable SoA DaeModel.
  let dae = dcMotorBuildDae(1.0, 0.01, 0.1, 0.1, 0.001, 0.001, 12.0);
  if (daeActiveVarCount(dae) != 12) return 104;
  if (daeActiveEqCount(dae) != 3) return 105;
  unsafe {
    let x = alloc(12usize * 8usize) as f64*;
    let dx = alloc(12usize * 8usize) as f64*;
    let res = alloc(3usize * 8usize) as f64*;
    let eqIdx = alloc(3usize * 4usize) as i32*;
    daeLoadStartVector(dae, x);
    for (let i: i32 = 0; i < 12; i += 1) dx[i] = 0.0;
    eqIdx[0] = 0; eqIdx[1] = 1; eqIdx[2] = 2;
    daeEvalResiduals(dae, eqIdx, 3, x, dx, 0.0, x, res);
    if (abs(res[0]) > 1.0e-12 || abs(res[1]) > 1.0e-12 || abs(res[2]) > 1.0e-12) return 106;
  }

  // Featherstone O(N) planar ABA on a 2-link arm.
  unsafe {
    let lengths = alloc(16usize) as f64*;
    let masses = alloc(16usize) as f64*;
    let inertias = alloc(16usize) as f64*;
    let q = alloc(16usize) as f64*;
    let dq = alloc(16usize) as f64*;
    let tau = alloc(16usize) as f64*;
    let ddq = alloc(16usize) as f64*;
    lengths[0] = 1.0; lengths[1] = 0.5;
    masses[0] = 2.0; masses[1] = 1.0;
    inertias[0] = 0.2; inertias[1] = 0.05;
    q[0] = 0.0; q[1] = 0.0;
    dq[0] = 0.0; dq[1] = 0.0;
    tau[0] = 0.0; tau[1] = 0.0;
    featherstonePlanarAba(2, lengths, masses, inertias, q, dq, tau, 9.81, ddq);
    if (ddq[0] >= 0.0 || ddq[1] >= 0.0) return 107;
  }
  return 0;
}

function testDigitalTwin(): i32 {
  let dt = DigitalTwin.create(TwinFilterMode.UnscentedKalman, 2, 1, 0.5, 2.0, 0.0);
  if (dt.status() != TwinStatus.Ok) return 201;
  if (dt.stateDim() != 2 || dt.measDim() != 1) return 202;
  dt.setProcessNoise(1.0e-3);
  dt.setMeasNoise(1.0e-2);
  if (dt.generateSigmas() != TwinStatus.Ok) return 203;

  // Test `math/uq-ext` delegation through `predictWithModel` and `updateWithModel`.
  if (dt.predictWithModel(identityModelFn, 0, 0.5, 2.0, 0.0) != TwinStatus.Ok) return 204;
  unsafe {
    let z = alloc(8usize) as f64*;
    z[0] = 3.0;
    if (dt.updateWithModel(measFirstCoordFn, 0, z, 0.5, 2.0, 0.0) != TwinStatus.Ok) return 205;
    let st = dt.state();
    if (st[0] <= 2.5 || st[0] >= 3.05) return 206;
  }

  dt.reset();
  unsafe {
    if (dt.state()[0] != 0.0 || dt.covariance()[0] != 1.0) return 207;
  }
  return 0;
}

function testUqTwin(): i32 {
  // Normal CDF / quantile round-trip (via `math/dist`).
  let q95 = normalQuantileF64(0.95);
  if (abs(q95 - 1.6448536) > 1.0e-4) return 301;
  if (abs(normalCdfF64(q95) - 0.95) > 1.0e-4) return 302;

  // Orthonormal polynomials (via `math/uq`).
  unsafe {
    let poly = alloc(4usize * 8usize) as f64*;
    pceEvalPoly1D(PceBasis.Hermite, 3, 2.0, poly);
    if (abs(poly[0] - 1.0) > 1.0e-12) return 303;
    if (abs(poly[1] - 2.0) > 1.0e-12) return 304;
    if (abs(poly[2] - (3.0 / sqrt(2.0))) > 1.0e-12) return 305;

    // PCE linear regression: y = 1 + 2*x0 + 3*x1
    let pce = PceModel.create(2, 1);
    let nS: i32 = 8;
    let xs = alloc(((nS * 2) as usize) * 8usize) as f64*;
    let ys = alloc((nS as usize) * 8usize) as f64*;
    let rng = Rng.fromSeed(42u64);
    for (let i: i32 = 0; i < nS; i += 1) {
      let x0 = rng.nextNormal(0.0, 1.0);
      let x1 = rng.nextNormal(0.0, 1.0);
      xs[i * 2] = x0;
      xs[i * 2 + 1] = x1;
      ys[i] = 1.0 + 2.0 * x0 + 3.0 * x1;
    }
    if (!pce.fitRegression(nS, xs, ys, 1.0e-12)) return 306;
    if (abs(pce.mean - 1.0) > 1.0e-6) return 307;
    if (abs(pce.variance - 13.0) > 1.0e-6) return 308;
    let s1 = alloc(16usize) as f64*;
    let sT = alloc(16usize) as f64*;
    pce.sobolIndices(s1, sT);
    if (abs(s1[0] - (4.0 / 13.0)) > 1.0e-5) return 309;
    if (abs(s1[1] - (9.0 / 13.0)) > 1.0e-5) return 310;

    let pt = alloc(16usize) as f64*;
    pt[0] = 0.5; pt[1] = -1.0;
    if (abs(pce.predict(pt) - (-1.0)) > 1.0e-5) return 311;

    // Sobol Jansen indices.
    let nSob: i32 = 512;
    let fA = alloc((nSob as usize) * 8usize) as f64*;
    let fB = alloc((nSob as usize) * 8usize) as f64*;
    let fAB = alloc(((2 * nSob) as usize) * 8usize) as f64*;
    let a0 = alloc((nSob as usize) * 8usize) as f64*;
    let a1 = alloc((nSob as usize) * 8usize) as f64*;
    let b0 = alloc((nSob as usize) * 8usize) as f64*;
    let b1 = alloc((nSob as usize) * 8usize) as f64*;
    for (let k: i32 = 0; k < nSob; k += 1) {
      a0[k] = rng.nextNormal(0.0, 1.0);
      a1[k] = rng.nextNormal(0.0, 1.0);
      b0[k] = rng.nextNormal(0.0, 1.0);
      b1[k] = rng.nextNormal(0.0, 1.0);
      fA[k] = 3.0 * a0[k] + a1[k];
      fB[k] = 3.0 * b0[k] + b1[k];
      fAB[k] = 3.0 * b0[k] + a1[k];
      fAB[nSob + k] = 3.0 * a0[k] + b1[k];
    }
    let outMean = alloc(8usize) as f64*;
    let outVar = alloc(8usize) as f64*;
    sobolJansenIndices(nSob, 2, fA, fB, fAB, outMean, outVar, s1, sT);
    if (s1[0] <= 0.7 || s1[0] >= 1.1) return 312;
    if (s1[1] <= 0.0 || s1[1] >= 0.3) return 313;

    // HMC workspace.
    let hmc = HmcWorkspace.create(2, 0.1, 3, 7u64);
    let grad = alloc(16usize) as f64*;
    grad[0] = 0.0; grad[1] = 0.0;
    hmc.beginProposal(grad);
    hmc.leapfrogStep(grad, true);
    let _acc = hmc.metropolisAccept(-1.0, -0.5);
    let _ignAcc = _acc;

    // Particle filter (via `math/uq-ext`).
    let pf = ParticleFilter.create(16, 1, 99u64);
    let logLik = alloc(16usize * 8usize) as f64*;
    for (let i: i32 = 0; i < 16; i += 1) {
      pf.particles[i] = i as f64;
      logLik[i] = -20.0;
    }
    pf.particles[12] = 42.0;
    logLik[12] = 0.0;
    let pfMean = alloc(8usize) as f64*;
    let didResample = pf.updateAndResampleIfNeeded(logLik, 0.5, pfMean);
    if (!didResample) return 314;
    if (abs(pfMean[0] - 42.0) > 1.0e-2) return 315;

    // FORM & SORM.
    let u = alloc(16usize) as f64*;
    let gradG = alloc(16usize) as f64*;
    let alpha = alloc(16usize) as f64*;
    let dir = alloc(16usize) as f64*;
    u[0] = 0.0; u[1] = 0.0;
    gradG[0] = -1.0; gradG[1] = 0.0;
    let beta = formIhlrfStep(2, u, 2.0, gradG, alpha, dir);
    if (abs(beta - 2.0) > 1.0e-12) return 316;
    let kappas = alloc(8usize) as f64*;
    kappas[0] = 0.5;
    let pSorm = sormBreitungProb(2.0, 1, kappas);
    if (pSorm <= 0.0 || pSorm >= normalCdfF64(-2.0)) return 317;

    // DoE.
    if (doeSampleCount(DoeStrategy.FullFactorial, 3, 2, 0) != 8) return 318;
    if (doeSampleCount(DoeStrategy.CentralComposite, 3, 2, 0) != 15) return 319;
    let lo = alloc(16usize) as f64*;
    let hi = alloc(16usize) as f64*;
    lo[0] = 0.0; lo[1] = -1.0;
    hi[0] = 10.0; hi[1] = 1.0;
    let perm = alloc(8usize * 4usize) as i32*;
    let doeOut = alloc(16usize * 8usize) as f64*;
    doeGenerateLhs(8, 2, lo, hi, perm, rng, doeOut);
    doeGenerateQuasiRandom(8, 2, 0, lo, hi, doeOut);
    if (doeOut[0] < 0.0 || doeOut[0] > 10.0) return 320;

    // UkfFilter & MHE loss.
    let ukf = UkfFilter.create(1, 1, 0.5, 2.0, 0.0);
    if (!ukf.generateSigmas()) return 321;
    let xSig = alloc(3usize * 8usize) as f64*;
    let ySig = alloc(3usize * 8usize) as f64*;
    let yMeas = alloc(8usize) as f64*;
    for (let k: i32 = 0; k < 3; k += 1) {
      xSig[k] = ukf.sigmas[k];
      ySig[k] = ukf.sigmas[k];
    }
    yMeas[0] = 2.0;
    if (!ukf.measurementUpdate(xSig, ySig, yMeas)) return 322;
    if (abs(ukf.state[0] - 2.0) > 0.1) return 323;
    let pZero = alloc(8usize) as f64*;
    pZero[0] = 1.0;
    let mheL = mheWindowLoss(1, 1, 1, yMeas, yMeas, pZero, pZero, pZero, 0.1);
    if (abs(mheL) > 1.0e-12) return 324;

    // DriftDetector & RulPredictor.
    let dd = DriftDetector.create(2, 1.0, 3.0);
    let res = alloc(16usize) as f64*;
    let trig = alloc(4usize) as i32*;
    res[0] = 0.0; res[1] = 10.0;
    let sev = dd.updateCusum(res, trig);
    if (sev == DriftSeverity.None || trig[0] != 1) return 325;
    let _ph = dd.updatePageHinkley(0, 50.0, 0.1, 1.0);
    let _ignPh = _ph;
    dd.reset();

    let rul = RulPredictor.create(DamageLaw.LinearWear, 1.0, 0.1, 0.0, 1.0, 1.0);
    let fc = rul.predictRul(0.2, 2.0, 0.1);
    if (abs(fc.rulP50 - 4.0) > 1.0e-9) return 326;
    if (abs(fc.healthScore - 80.0) > 1.0e-9) return 327;
    if (!(fc.rulP10 < fc.rulP50 && fc.rulP50 < fc.rulP90)) return 328;

    // Thin SVD via `math/dense::svdDecompose`.
    let aMat = alloc(6usize * 8usize) as f64*;
    let uOut = alloc(6usize * 8usize) as f64*;
    let sOut = alloc(2usize * 8usize) as f64*;
    let vOut = alloc(4usize * 8usize) as f64*;
    aMat[0] = 3.0; aMat[1] = 0.0;
    aMat[2] = 0.0; aMat[3] = 5.0;
    aMat[4] = 0.0; aMat[5] = 0.0;
    svdThinJacobi(3, 2, aMat, uOut, sOut, vOut);
    if (abs(sOut[0] - 5.0) > 1.0e-9 || abs(sOut[1] - 3.0) > 1.0e-9) return 329;

    // Subspace ID N4SID.
    let nOut: i32 = 20;
    let outs = alloc((nOut as usize) * 8usize) as f64*;
    for (let k: i32 = 0; k < nOut; k += 1) {
      outs[k] = 1.0 / ((k + 1) as f64);
    }
    let outA = alloc(4usize * 8usize) as f64*;
    let outC = alloc(2usize * 8usize) as f64*;
    if (!identifySubspaceN4sid(nOut, 1, 2, outs, outA, outC)) return 330;

    // Vector Fitting on a 1-pole lowpass H(s) = 1 / (s + 2*pi*10).
    let nF: i32 = 10;
    let freqs = alloc((nF as usize) * 8usize) as f64*;
    let respRe = alloc((nF as usize) * 8usize) as f64*;
    let respIm = alloc((nF as usize) * 8usize) as f64*;
    let pTrue: f64 = -2.0 * PI * 10.0;
    for (let i: i32 = 0; i < nF; i += 1) {
      let f = 1.0 + (i as f64) * 5.0;
      freqs[i] = f;
      let w = 2.0 * PI * f;
      let denom = pTrue * pTrue + w * w;
      respRe[i] = -pTrue / denom;
      respIm[i] = -w / denom;
    }
    let vf = VectorFitModel.create(1);
    if (!vf.fit(nF, freqs, respRe, respIm, 10, false)) return 331;
    if (vf.rmsError > 0.1) return 332;

    // IRKA MOR (2 -> 1).
    let aIrka = alloc(4usize * 8usize) as f64*;
    let bIrka = alloc(2usize * 8usize) as f64*;
    let cIrka = alloc(2usize * 8usize) as f64*;
    aIrka[0] = -1.0; aIrka[1] = 0.0;
    aIrka[2] = 0.0;  aIrka[3] = -10.0;
    bIrka[0] = 1.0;  bIrka[1] = 1.0;
    cIrka[0] = 1.0;  cIrka[1] = 0.1;
    let ar = alloc(8usize) as f64*;
    let br = alloc(8usize) as f64*;
    let cr = alloc(8usize) as f64*;
    let _irkaOk = runIrkaMor(2, 1, aIrka, bIrka, cIrka, 20, 1.0e-3, ar, br, cr);
    if (!_irkaOk && ar[0] >= 0.0) return 333;

    // PALC bordered solve & unit tangent.
    let jx = alloc(8usize) as f64*;
    let jp = alloc(8usize) as f64*;
    let tx = alloc(8usize) as f64*;
    let fRes = alloc(8usize) as f64*;
    let dx = alloc(8usize) as f64*;
    let dp = alloc(8usize) as f64*;
    let oTx = alloc(8usize) as f64*;
    let oTp = alloc(8usize) as f64*;
    jx[0] = 2.0; jp[0] = -1.0; tx[0] = 0.0; fRes[0] = 0.0;
    if (!palcBorderedSolve(1, jx, jp, tx, 1.0, fRes, 1.0, dx, dp)) return 334;
    if (!palcComputeUnitTangent(1, jx, jp, tx, 1.0, oTx, oTp)) return 335;
    let tNorm = sqrt(oTx[0] * oTx[0] + oTp[0] * oTp[0]);
    if (abs(tNorm - 1.0) > 1.0e-12) return 336;
  }
  return 0;
}

function testHumanitiesAndCosim(): i32 {
  // 1. StandoffGraphArena.
  let sg = StandoffGraphArena.create(32, 32);
  unsafe {
    let l1 = sg.internLayer("morph" as usize, 5);
    let k1 = sg.internKind("token" as usize, 5);
    let s0 = sg.addSpan(l1, k1, 0, 5, -1);
    let s1 = sg.addSpan(l1, k1, 4, 10, -1);
    let _e0 = sg.addEdge(k1, s0, s1, "next" as usize, 4);
    let outIds = alloc(4usize * 4usize) as SpanId*;
    let outEdges = alloc(4usize * 4usize) as StandoffEdgeId*;
    if (sg.queryOverlappingSpans(2, 6, l1, outIds, 4) != 2) return 401;
    if (sg.queryContainedSpans(0, 6, l1, outIds, 4) != 1) return 402;
    if (sg.getEdgesFrom(s0, outEdges, 4) != 1) return 403;
  }

  // 2. QuantitativeTextModel (Cliodynamics, SIR Epidemic, Linguistic Competition).
  let clio = QuantitativeTextModel.buildCliodynamics(CliodynamicsConfig.defaults());
  if (clio.varCount() != 7 || clio.eqCount() != 3) return 404;

  let epi = QuantitativeTextModel.buildHistoricalEpidemic(EpidemicConfig.defaults());
  unsafe {
    let steps: i32 = 20;
    let traj = alloc(((steps * 3) as usize) * 8usize) as f64*;
    if (epi.simulate(10.0, steps, traj) != 3) return 405;
    let lastBase = (steps - 1) * 3;
    let totalPop = traj[lastBase] + traj[lastBase + 1] + traj[lastBase + 2];
    if (abs(totalPop - 1000.0) > 1.0e-4) return 406;
    if (traj[lastBase] >= 999.0) return 407;
  }

  let ling = QuantitativeTextModel.buildLinguisticCompetition(LinguisticConfig.defaults());
  if (ling.varCount() != 3 || ling.eqCount() != 1) return 408;

  // 3. HumanitiesCoordinator (Nelson-Oppen 5-Oracle Bridge).
  let hc = HumanitiesCoordinator.create(64);
  unsafe {
    let cA = hc.internSym("Person" as usize, 6);
    let cB = hc.internSym("Artifact" as usize, 8);
    let e1 = hc.internSym("Socrates" as usize, 8);
    let e2 = hc.internSym("Sokr" as usize, 4);
    hc.addDisjoint(cA, cB);
    hc.assertInstanceOf(e1, cA);
    hc.assertSameIndividual(e1, e2);
    hc.assertEntitySpan(e1, -470, -399);
    if (hc.checkSat() != HumanitiesSatStatus.Sat) return 409;

    hc.assertInstanceOf(e2, cB);
    if (hc.checkSat() != HumanitiesSatStatus.Unsat) return 410;
    if (hc.conflictKind() != HumanitiesConflictKind.DisjointClassViolation) return 411;
  }

  // 4. WasmCosimMaster (Jacobi & Gauss-Seidel).
  let cm = WasmCosimMaster.create(CosimMethod.GaussSeidel, 5, 1.0e-6, 0.8);
  let p0 = cm.addParticipant(3, 2, 2);
  let p1 = cm.addParticipant(2, 2, 1);
  cm.setParticipantDynamics(p0, 1.0, 2.0);
  cm.setParticipantDynamics(p1, 0.5, 1.0);
  cm.setVar(p0, 0, 1.0);
  cm.setVar(p1, 0, 0.0);
  let _c = cm.addCoupling(p0, 0, p1, 1, 1.0, 0.0);
  if (cm.step(0.05) <= 0) return 412;
  if (cm.getVar(p1, 0) <= 0.0) return 413;

  // 5. MultiphysicsPortCoupler & LiveCosimOrchestrator.
  let cpl = MultiphysicsPortCoupler.create();
  let fluidBid = cpl.registerBinding(PortCouplingRole.FluidPort, 1.0, 0.0, 0.0, 0.02, 1.225, 1.0);
  let etBid = cpl.registerBinding(PortCouplingRole.ElectroThermalDiePort, 0.0, 0.0, 1.0, 0.001, 1.0, 0.1);
  cpl.configureElectroThermal(etBid, 1.0e-3, 0.004, 25.0, 50.0, 0.05);
  let _v = cpl.sync1DToContinuum(fluidBid, 0.5, 101325.0, 0.01);
  let _p = cpl.syncContinuumTo1D(fluidBid, 101325.0, -0.5, 0.0);
  let _q = cpl.sync1DToContinuum(etBid, 100.0, 0.0, 0.01);
  if (!cpl.verifyConservation(1.0e-6, 1.0)) return 414;
  if (cpl.getDieTemp(etBid) <= 25.0) return 415;

  let orch = LiveCosimOrchestrator.create(0.01, 4, 2.0, 10.0, 0.5);
  orch.enableAitken(0.5, 0.05, 1.0);
  orch.attachPortCoupler(cpl);
  let pos1 = orch.step(50.0, 2.0, 0.001);
  let pos2 = orch.step(50.0, 2.0, 0.002);
  if (pos1 <= 0.0 || pos2 <= pos1) return 416;
  if (!orch.isConservative()) return 417;

  return 0;
}

export function test_domain_robotics_twin_humanities(): i32 {
  arenaInit(64);
  let rc1 = testRobotics();
  if (rc1 != 0) return rc1;
  let rc2 = testDigitalTwin();
  if (rc2 != 0) return rc2;
  let rc3 = testUqTwin();
  if (rc3 != 0) return rc3;
  let rc4 = testHumanitiesAndCosim();
  if (rc4 != 0) return rc4;
  return 0;
}
