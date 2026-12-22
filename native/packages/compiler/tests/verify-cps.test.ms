// SPDX-License-Identifier: AGPL-3.0-or-later
// Unit Tests for Worker 5C — Hybrid / CPS Reachability, Barrier Certificates, STL & GR(1)/CEGIS Synthesis:
//   (a) SOS barrier certificate + `CERT_SOS_CHOLESKY` (`verifySosCholeskyCert` passes valid, rejects tampered)
//   (b) ODE flowpipe & hybrid guard-crossing safety (thermostat & bouncing ball mode transitions)
//   (c) STL quantitative robustness sign & exact numeric value on satisfying/violating signals + interval monitoring
//   (d) GR(1) reactive 2-client arbiter synthesis winning-region & deterministic trace playback
//   (e) CEGIS synthesis of a linear loop invariant, stabilizing controller gain, & DPLL(T) guarded sketch
import { alloc } from "@modelscript/std/mem/arena";
import { String } from "@modelscript/std/text/string";
import {
  BARRIER_PROVED,
  BARRIER_VIOLATED,
  checkLinearUpperBarrier,
  checkQuadraticSosBarrier,
  checkZonotopeFlowpipeUpper,
} from "../src/verify/barrier";
import {
  buildQuadProdMonoMap,
  buildSosCertFromExactQ,
  computeLinearFlowpipe,
  computeTaylorFlowpipe1D,
  PolyDynSystem,
  SOS_VERDICT_PROVEN,
  synthesizeSosBarrier,
} from "../src/verify/barriers-flowpipe";
import {
  CEGIS_SYNTHESIZED,
  CEGIS_UNREALIZABLE,
  synthesizeLinearGainCegis1D,
  synthesizeLinearThresholdInvariantCegis,
  synthesizeSketchCegisDpllt,
} from "../src/verify/cegis";
import { CERT_SOS_CHOLESKY, verifyProofCert, verifySosCholeskyCert } from "../src/verify/cert";
import {
  buildTwoClientArbiterGame,
  Gr1Game,
  simulateGr1Trace,
  synthesizeGr1,
} from "../src/verify/gr1-synth";
import {
  buildBouncingBallAutomaton,
  buildThermostatAutomaton,
  solveHybridReachability,
} from "../src/verify/reach-advanced";
import { POLY_INSIDE, POLY_OUTSIDE, vzFromBox } from "../src/verify/reach-poly";
import {
  STL_BOUNDARY,
  STL_CMP_EQ,
  STL_CMP_GE,
  STL_CMP_LE,
  STL_SATISFIED,
  STL_VIOLATED,
  StlFormula,
  StlIntervalTrace,
  stlMonitor,
  stlMonitorIntervalAt,
  stlRobustnessAt,
  StlTrace,
} from "../src/verify/stl";

function tc5cAbs(x: f64): f64 {
  if (x < 0.0) return -x;
  return x;
}

// (a) SOS barrier certificate + CERT_SOS_CHOLESKY (accept valid, reject tampered L/Q/scale/polyCoeffs)
export function test_sos_barrier_cholesky_cert(): i32 {
  // Existing barrier.ms API compatibility
  if (checkLinearUpperBarrier(0.0, 1.0, -2.0, 0.0, 1.0, 2.0) != BARRIER_PROVED) return 1;
  if (checkLinearUpperBarrier(0.0, 1.0, 1.0, 1.0, 2.0, 2.0) != BARRIER_VIOLATED) return 2;
  if (checkZonotopeFlowpipeUpper(0.0, 0.5, -1.0, 0.0, 0.2, 0.1, 20, 1.0) != BARRIER_PROVED) return 3;

  // Damped linear oscillator: dx0/dt = x1, dx1/dt = -2*x0 - 3*x1
  let sys = new PolyDynSystem(2);
  unsafe {
    let e = alloc(8 as usize) as i32*;
    e[0] = 0; e[1] = 1; sys.addTerm(0, 1.0, e);   // dx0/dt = x1
    e[0] = 1; e[1] = 0; sys.addTerm(1, -2.0, e);  // dx1/dt = -2*x0
    e[0] = 0; e[1] = 1; sys.addTerm(1, -3.0, e);  //          - 3*x1
  }
  let sRes = checkQuadraticSosBarrier(sys, 0.5, 2.5);
  if (!sRes.isCertifiedSafe || sRes.verdict != SOS_VERDICT_PROVEN) return 4;
  let pCert = sRes.sosCert;
  let qCert = sRes.lieCert;
  if (pCert == null || qCert == null) return 5;
  if (pCert.kind != CERT_SOS_CHOLESKY || qCert.kind != CERT_SOS_CHOLESKY) return 6;
  if (!verifyProofCert(pCert) || !verifyProofCert(qCert)) return 7;
  let sd = pCert.sosCert;
  if (sd == null || !verifySosCholeskyCert(sd)) return 8;
  if (sd.polyMonoCount != 3) return 9; // x0^2, x0*x1, x1^2

  // Tamper tests: L, Q, scaleDenom, polyCoeffs MUST ALL be rejected!
  unsafe {
    let savedL = sd.lMat[0];
    sd.lMat[0] = savedL + (1 as i64);
    if (verifySosCholeskyCert(sd)) return 10;
    sd.lMat[0] = savedL;

    let savedQ = sd.qMat[0];
    sd.qMat[0] = savedQ + (1 as i64);
    if (verifySosCholeskyCert(sd)) return 11;
    sd.qMat[0] = savedQ;

    let savedD = sd.scaleDenom;
    sd.scaleDenom = savedD + (1 as i64);
    if (verifySosCholeskyCert(sd)) return 12;
    sd.scaleDenom = savedD;

    let savedP = sd.polyCoeffs[0];
    sd.polyCoeffs[0] = savedP + (1 as i64);
    if (verifySosCholeskyCert(sd)) return 13;
    sd.polyCoeffs[0] = savedP;

    // Tamper upper-triangularity of L
    sd.lMat[1] = 1 as i64;
    if (verifySosCholeskyCert(sd)) return 14;
    sd.lMat[1] = 0 as i64;

    if (!verifySosCholeskyCert(sd)) return 15;
  }

  // Exact integer Cholesky test: d = 1, Q = [[5, 2], [2, 5]]? Not integer sqrt; use Q = [[4, 2], [2, 10]], L = [[2, 0], [1, 3]]
  unsafe {
    let qExact = alloc(32 as usize) as i64*;
    qExact[0] = 4 as i64; qExact[1] = 2 as i64;
    qExact[2] = 2 as i64; qExact[3] = 10 as i64;
    let prodMono = buildQuadProdMonoMap(2);
    let pCoeffs = alloc(24 as usize) as i64*;
    pCoeffs[0] = 4 as i64;  // 4*x0^2
    pCoeffs[1] = 4 as i64;  // 2 + 2 = 4*x0*x1
    pCoeffs[2] = 10 as i64; // 10*x1^2
    let eCert = buildSosCertFromExactQ(
      2, 1 as i64, qExact, 3, pCoeffs, prodMono,
      String.fromCString("exact_q" as usize),
      String.fromCString("4x^2+4xy+10y^2>=0" as usize)
    );
    if (eCert == null || !verifyProofCert(eCert)) return 16;
  }

  // Unstable system must NOT be certified safe: dx/dt = +x
  let uSys = new PolyDynSystem(1);
  unsafe {
    let e = alloc(4 as usize) as i32*;
    e[0] = 1;
    uSys.addTerm(0, 1.0, e);
  }
  let uRes = synthesizeSosBarrier(uSys, 0.5, 2.0, 100.0);
  if (uRes.isCertifiedSafe) return 17;

  return 0;
}

// (b) ODE flowpipe & hybrid guard-crossing safety (thermostat & bouncing ball)
export function test_flowpipe_and_hybrid_reach(): i32 {
  // 2D damped linear ODE: dx0/dt = x1, dx1/dt = -2*x0 - 3*x1
  unsafe {
    let a = alloc(32 as usize) as f64*;
    a[0] = 0.0; a[1] = 1.0;
    a[2] = -2.0; a[3] = -3.0;
    let b = alloc(16 as usize) as f64*;
    b[0] = 0.0; b[1] = 0.0;
    let x0Lo = alloc(16 as usize) as f64*;
    let x0Hi = alloc(16 as usize) as f64*;
    x0Lo[0] = 0.9; x0Hi[0] = 1.1;
    x0Lo[1] = -0.1; x0Hi[1] = 0.1;
    let safeN = alloc(16 as usize) as f64*;
    safeN[0] = 1.0; safeN[1] = 0.0; // x0 <= 1.5

    let fpSafe = computeLinearFlowpipe(2, a, b, x0Lo, x0Hi, 0 as f64*, 0 as f64*, 0.05, 40, safeN, 1.5, true);
    if (!fpSafe.safe) return 1;
    if (fpSafe.maxHi(0) > 1.5) return 2;
    // State should decay significantly by t = 2.0s
    if (fpSafe.getHi(39, 0) > 0.5) return 3;

    // Tight violated bound x0 <= 1.05 must flag unsafe at step 0
    let fpBad = computeLinearFlowpipe(2, a, b, x0Lo, x0Hi, 0 as f64*, 0 as f64*, 0.05, 10, safeN, 1.05, true);
    if (fpBad.safe || fpBad.violatedStep != 0) return 4;

    // Zonotope halfspace sanity check
    let zBox = vzFromBox(2, x0Lo, x0Hi);
    if (zBox.checkHalfspace(safeN, 1.5) != POLY_INSIDE) return 5;
    if (zBox.checkHalfspace(safeN, 0.5) != POLY_OUTSIDE) return 6;
  }

  // 1D nonlinear Taylor flowpipe: dx/dt = -x - 0.5*x^2 starting in [0.5, 0.6], stays <= 0.7
  let nlFp = computeTaylorFlowpipe1D(0.5, 0.6, -1.0, -0.5, 0.05, 20, 0.7);
  if (!nlFp.safe) return 7;
  if (nlFp.getHi(19, 0) > 0.35) return 8;

  // Thermostat hybrid automaton: switches Cooling (0) -> Heating (1) at T <= 19.0, stays safe below 26.0
  let therm = buildThermostatAutomaton(19.0, 22.0, 0.2, 8.0, 26.0);
  unsafe {
    let tLo = alloc(8 as usize) as f64*;
    let tHi = alloc(8 as usize) as f64*;
    tLo[0] = 20.0; tHi[0] = 20.5;
    let initT = vzFromBox(1, tLo, tHi);
    let tRes = solveHybridReachability(therm, 0, initT, 0.05, 40, 2);
    if (!tRes.safe || tRes.hitUnsafe) return 9;
    if (!tRes.didVisitMode(0) || !tRes.didVisitMode(1)) return 10;
    if (tRes.jumpCount < 1) return 11;
    if (tRes.maxHiInMode(1, 0) > 26.0) return 12;
  }

  // Bouncing ball hybrid automaton: Falling (0) crosses y <= 0.05, v <= 0 and resets v' = -0.8*v into Rebound (1)
  let ball = buildBouncingBallAutomaton(9.81, 0.8, 3.0);
  unsafe {
    let bLo = alloc(16 as usize) as f64*;
    let bHi = alloc(16 as usize) as f64*;
    bLo[0] = 0.95; bHi[0] = 1.05; // y in [0.95, 1.05]
    bLo[1] = -0.1; bHi[1] = 0.1;  // v near 0
    let initB = vzFromBox(2, bLo, bHi);
    let bRes = solveHybridReachability(ball, 0, initB, 0.05, 30, 1);
    if (!bRes.safe || bRes.hitUnsafe) return 13;
    if (!bRes.didVisitMode(0) || !bRes.didVisitMode(1)) return 14;
    if (bRes.jumpCount < 1) return 15;
    // After bounce, rebound velocity must become strictly positive
    if (bRes.maxHiInMode(1, 1) <= 1.0) return 16;
  }

  return 0;
}

// (c) STL quantitative robustness sign & exact numeric value on positive/violating signals + interval monitoring
export function test_stl_quantitative_robustness(): i32 {
  // Trace over t = [0, 1, 2, 3, 4], x = [1, 3, 5, 2, 0]
  unsafe {
    let times = alloc(40 as usize) as f64*;
    let vals = alloc(40 as usize) as f64*;
    times[0] = 0.0; times[1] = 1.0; times[2] = 2.0; times[3] = 3.0; times[4] = 4.0;
    vals[0] = 1.0; vals[1] = 3.0; vals[2] = 5.0; vals[3] = 2.0; vals[4] = 0.0;
    let trace = new StlTrace(1, 5, times, vals);

    let f = new StlFormula();
    // Atomic predicate: x <= 6 => at t=0, rob = 5.0; G_[0,4](x <= 6) => min = 6 - 5 = 1.0
    let pLe6 = f.addPred(0, STL_CMP_LE, 6.0);
    let gSafe = f.addAlways(0.0, 4.0, pLe6);
    let rSafe = stlMonitor(f, gSafe, trace);
    if (!rSafe.satisfied || rSafe.sign != STL_SATISFIED) return 1;
    if (tc5cAbs(rSafe.robustness - 1.0) > 1.0e-9) return 2;

    // Violating: G_[0,4](x <= 3.5) => min = 3.5 - 5.0 = -1.5, violation at t = 2.0
    let pLe35 = f.addPred(0, STL_CMP_LE, 3.5);
    let gBad = f.addAlways(0.0, 4.0, pLe35);
    let rBad = stlMonitor(f, gBad, trace);
    if (rBad.satisfied || rBad.sign != STL_VIOLATED) return 3;
    if (tc5cAbs(rBad.robustness - (-1.5)) > 1.0e-9) return 4;

    // Boundary: G_[0,4](x <= 5.0) => rob = 0.0
    let pLe5 = f.addPred(0, STL_CMP_LE, 5.0);
    let gBnd = f.addAlways(0.0, 4.0, pLe5);
    let rBnd = stlMonitor(f, gBnd, trace);
    if (rBnd.sign != STL_BOUNDARY || tc5cAbs(rBnd.robustness) > 1.0e-9) return 5;

    // Eventually F_[0,2](x >= 4.0) => max = 5.0 - 4.0 = 1.0
    let pGe4 = f.addPred(0, STL_CMP_GE, 4.0);
    let fEv = f.addEventually(0.0, 2.0, pGe4);
    if (tc5cAbs(stlRobustnessAt(f, fEv, trace, 0.0) - 1.0) > 1.0e-9) return 6;

    // Piecewise-linear interpolation at midpoint t = 1.5 => x(1.5) = 4.0
    let fMid = f.addAlways(0.0, 1.5, f.addPred(0, STL_CMP_LE, 4.5));
    if (tc5cAbs(stlRobustnessAt(f, fMid, trace, 0.0) - 0.5) > 1.0e-9) return 7;

    // NOT / AND / OR exact values at t = 1.0 (x = 3.0)
    let pNot = f.addNot(pGe4); // -(3 - 4) = +1.0
    if (tc5cAbs(stlRobustnessAt(f, pNot, trace, 1.0) - 1.0) > 1.0e-9) return 8;
    let pAnd = f.addAnd(pLe6, pNot); // min(3.0, 1.0) = 1.0
    if (tc5cAbs(stlRobustnessAt(f, pAnd, trace, 1.0) - 1.0) > 1.0e-9) return 9;
    let pOr = f.addOr(pLe6, pGe4); // max(3.0, -1.0) = 3.0
    if (tc5cAbs(stlRobustnessAt(f, pOr, trace, 1.0) - 3.0) > 1.0e-9) return 10;

    // Equality predicate: x == 3.0 at t=1.0 -> 0.0, at t=2.0 -> -2.0
    let pEq3 = f.addPred(0, STL_CMP_EQ, 3.0);
    if (tc5cAbs(stlRobustnessAt(f, pEq3, trace, 1.0)) > 1.0e-9) return 11;
    if (tc5cAbs(stlRobustnessAt(f, pEq3, trace, 2.0) - (-2.0)) > 1.0e-9) return 12;

    // Bounded Until: (x <= 4.0) U_[1, 3] (x >= 4.5)
    // At t2 = 2.0: right = 5.0 - 4.5 = 0.5, left on [0, 2] min = 4.0 - 5.0 = -1.0 => min = -1.0
    // With (x <= 5.5) U_[1, 3] (x >= 4.5): at t2 = 2.0, right = 0.5, left min = 0.5 => rob = 0.5
    let pLe55 = f.addPred(0, STL_CMP_LE, 5.5);
    let pGe45 = f.addPred(0, STL_CMP_GE, 4.5);
    let uBad = f.addUntil(1.0, 3.0, f.addPred(0, STL_CMP_LE, 4.0), pGe45);
    let uGood = f.addUntil(1.0, 3.0, pLe55, pGe45);
    if (stlRobustnessAt(f, uBad, trace, 0.0) >= 0.0) return 13;
    if (tc5cAbs(stlRobustnessAt(f, uGood, trace, 0.0) - 0.5) > 1.0e-9) return 14;

    // Interval-valued quantitative monitoring: x in [vals - 0.25, vals + 0.25]
    let loArr = alloc(40 as usize) as f64*;
    let hiArr = alloc(40 as usize) as f64*;
    let i: i32 = 0;
    while (i < 5) {
      loArr[i] = vals[i] - 0.25;
      hiArr[i] = vals[i] + 0.25;
      i += 1;
    }
    let ivTrace = new StlIntervalTrace(1, 5, times, loArr, hiArr);
    let ivRob = stlMonitorIntervalAt(f, gSafe, ivTrace, 0.0);
    // G_[0,4](x <= 6) with x_max in [4.75, 5.25] => rob in [0.75, 1.25]
    if (tc5cAbs(ivRob.lo - 0.75) > 1.0e-9 || tc5cAbs(ivRob.hi - 1.25) > 1.0e-9) return 15;
  }
  return 0;
}

// (d) GR(1) reactive 2-client arbiter synthesis winning-region & deterministic trace playback
export function test_gr1_two_client_arbiter(): i32 {
  let arb = buildTwoClientArbiterGame();
  let strat = synthesizeGr1(arb);
  if (!strat.realizable) return 1;
  if (!strat.isWinningState(0)) return 2;
  // Unsafe mutex state 12 must NOT be in the winning region!
  if (strat.isWinningState(12)) return 3;

  // Replay adversarial request sequence: both clients request repeatedly (envMove=3), plus single requests
  unsafe {
    let steps: i32 = 8;
    let envMoves = alloc((steps * 4) as usize) as i32*;
    envMoves[0] = 3; envMoves[1] = 3; envMoves[2] = 1; envMoves[3] = 2;
    envMoves[4] = 3; envMoves[5] = 3; envMoves[6] = 0; envMoves[7] = 3;
    let outStates = alloc(((steps + 1) * 4) as usize) as i32*;
    let outGoals = alloc(((steps + 1) * 4) as usize) as i32*;
    if (!simulateGr1Trace(arb, strat, 0, envMoves, steps, outStates, outGoals)) return 4;

    let visitedG0 = false;
    let visitedG1 = false;
    let i: i32 = 1;
    while (i <= steps) {
      let s = outStates[i];
      if (s == 12) return 5; // Mutex violated!
      let gr = s % 3;
      if (gr == 1) visitedG0 = true;
      if (gr == 2) visitedG1 = true;
      i += 1;
    }
    if (!visitedG0 || !visitedG1) return 6;
  }

  // Unrealizable game: system can only reach unsafe state 1 from initial state 0
  let bad = new Gr1Game(2, 1, 1, 1);
  bad.setInitial(0);
  bad.setSafe(0, true);
  bad.setSafe(1, false);
  bad.addMove(0, 0, 1);
  bad.addMove(1, 0, 1);
  bad.addSysJustice(0, 0);
  let badStrat = synthesizeGr1(bad);
  if (badStrat.realizable) return 7;

  return 0;
}

// (e) CEGIS synthesis of a linear loop invariant, stabilizing controller gain, & DPLL(T) sketch
export function test_cegis_invariant_and_gain(): i32 {
  // 1. Inductive linear loop invariant:
  //    Init: 0 <= x <= 2
  //    Guard: x <= 9
  //    Trans: x' = x + 1
  //    Bad:   x >= 12  (i.e. -x <= -12)
  //    Template: w = [1], h in [0, 20]  => synthesizes inductive `x <= h` with 10 <= h < 12!
  unsafe {
    let w = alloc(8 as usize) as i64*; w[0] = 1 as i64;
    let iLo = alloc(8 as usize) as i64*; iLo[0] = 0 as i64;
    let iHi = alloc(8 as usize) as i64*; iHi[0] = 2 as i64;
    let gC = alloc(8 as usize) as i64*; gC[0] = 1 as i64;
    let gR = alloc(8 as usize) as i64*; gR[0] = 9 as i64;
    let tM = alloc(8 as usize) as i64*; tM[0] = 1 as i64;
    let tV = alloc(8 as usize) as i64*; tV[0] = 1 as i64;
    let bC = alloc(8 as usize) as i64*; bC[0] = -1 as i64;
    let bR = alloc(8 as usize) as i64*; bR[0] = -12 as i64;

    let invRes = synthesizeLinearThresholdInvariantCegis(
      1, w, 0 as i64, 20 as i64, iLo, iHi, gC, gR, 1, tM, tV, bC, bR, 1, 20
    );
    if (invRes.status != CEGIS_SYNTHESIZED) return 1;
    if (!invRes.initOk || !invRes.stepOk || !invRes.safeOk) return 2;
    let hVal = (invRes.hBound as f64) / (invRes.hDenom as f64);
    if (hVal < 10.0 - 1.0e-6 || hVal >= 12.0 + 1.0e-6) return 3;
  }

  // 2. Stabilizing linear state-feedback gain: dx/dt = (2.0 + 1.0 * k) * x <= -1.0, k in [-10, 10], |k * 1| <= 5
  let gainRes = synthesizeLinearGainCegis1D(2.0, 1.0, 1.0, -10.0, 10.0, 1.0, 5.0, 15);
  if (gainRes.status != CEGIS_SYNTHESIZED) return 4;
  if (gainRes.closedLoopEig > -1.0 + 1.0e-6) return 5;
  if (tc5cAbs(gainRes.kGain) > 5.0 + 1.0e-6) return 6;

  // Unrealizable gain (saturation |k| <= 1 cannot stabilize a=2.0, b=1.0)
  let badGain = synthesizeLinearGainCegis1D(2.0, 1.0, 1.0, -10.0, 10.0, 1.0, 1.0, 10);
  if (badGain.status != CEGIS_UNREALIZABLE) return 7;

  // 3. DPLL(T)-backed Boolean+LRA guarded sketch selector:
  //    Branch 0: t in [1, 4], Branch 1: t in [8, 12], req: t in [9, 11] => must pick Branch 1!
  let skRes = synthesizeSketchCegisDpllt(1 as i64, 4 as i64, 8 as i64, 12 as i64, 9 as i64, 11 as i64, 10);
  if (skRes.status != CEGIS_SYNTHESIZED) return 8;
  if (skRes.chosenBranch != 1) return 9;
  if (skRes.thresholdVal < 9.0 - 1.0e-6 || skRes.thresholdVal > 11.0 + 1.0e-6) return 10;

  return 0;
}
