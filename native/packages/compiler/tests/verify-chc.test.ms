// SPDX-License-Identifier: AGPL-3.0-or-later
// Unit Tests for Worker 4B:
//   - (a) Inductive loop invariant synthesis (`i=0; while(i<n) i++; assert(i>=0 && i<=n)`)
//   - (b) Unsafe loop counterexample trace discovery (linear & pointer-chasing loops)
//   - (c) Craig interpolant synthesis & self-check (A => I, I /\ B => false, shared vars only)
//   - (d) Multi-predicate & nonlinear Horn clause verification + HornCert self-check
import { alloc } from "@modelscript/std/mem/arena";
import { String } from "@modelscript/std/text/string";
import {
  buildPointerLoopChcSystem,
  buildSimpleLoopChcSystem,
  CHC_SAFE,
  CHC_UNSAFE,
  ChcHornSystem,
  ChcSpacerSolver,
  chcUnitLemma,
  SpacerHornCert,
  HornPredInv,
  verifyHornCert,
} from "../src/verify/chc-spacer";
import {
  CRAIG_CONSISTENT,
  CRAIG_FOUND,
  craigInterpolate,
  craigInterpolateFromWeights,
  LinConstraintSet,
  linConstrBound,
  verifyCraigInterpolant,
  verifyCraigInterpolantSemantic,
} from "../src/verify/craig-interp";

function tcAbs(x: f64): f64 {
  if (x < 0.0) return -x;
  return x;
}

// (a) Inductive loop invariant synthesis: i=0; while(i<n) i++; assert(i>=0 && i<=n)
export function test_chc_inductive_loop_invariant(): i32 {
  let sys = buildSimpleLoopChcSystem(0, true, true, true);
  let solver = new ChcSpacerSolver(sys, 10);
  let res = solver.solve();
  if (res.status != CHC_SAFE) return 1;
  let cert = res.cert;
  if (cert == null) return 2;
  if (!cert.initiationOk) return 3;
  if (!cert.consecutionOk) return 4;
  if (!cert.safetyOk) return 5;
  if (!cert.verified) return 6;
  if (cert.totalLemmas() < 2) return 7;
  // Independently re-run TCB Horn certificate verifier.
  if (!verifyHornCert(sys, cert)) return 8;

  // Negative check: tampered/too-strong invariant (i >= 5) must fail initiation check!
  let badCert = new SpacerHornCert(1, 1, 0);
  let badPi = new HornPredInv(0, 2);
  badPi.addLemma(chcUnitLemma(linConstrBound(2, 0, -1.0, -5.0, false), -1, false)); // i >= 5
  badCert.addPredInv(badPi);
  if (verifyHornCert(sys, badCert)) return 9;
  if (badCert.initiationOk) return 10;

  // Negative check: weak invariant (i >= 0 only, missing i <= n) must fail safety check!
  let weakCert = new SpacerHornCert(1, 1, 0);
  let weakPi = new HornPredInv(0, 2);
  weakPi.addLemma(chcUnitLemma(linConstrBound(2, 0, -1.0, 0.0, false), -1, false)); // i >= 0
  weakCert.addPredInv(weakPi);
  if (verifyHornCert(sys, weakCert)) return 11;
  if (!weakCert.initiationOk || !weakCert.consecutionOk || weakCert.safetyOk) return 12;

  return 0;
}

// (b) Unsafe loop counterexample trace discovery (linear & pointer-chasing loops)
export function test_chc_unsafe_counterexample_trace(): i32 {
  // Loop: i=0; while(i<n) i++; assert(i <= 2) => UNSAFE (reaches i = 3 in 3 steps)
  let sys = new ChcHornSystem(true);
  let loopPred = sys.addPredicate(String.fromCString("Loop" as usize), 2);
  unsafe {
    let hArgs = alloc(8 as usize) as i32*;
    hArgs[0] = 0; hArgs[1] = 1;
    let rHead = alloc(8 as usize) as i32*;
    rHead[0] = 2; rHead[1] = 3;

    let fCons = new LinConstraintSet(2, 3);
    fCons.addEq(0, 0.0); // i = 0
    fCons.addGe(1, 0.0); // n >= 0
    sys.addFact(loopPred, hArgs, fCons);

    let rCons = new LinConstraintSet(4, 6);
    rCons.addDiffLe(0, 1, -1.0); // i < n
    rCons.addDiffEq(2, 0, 1.0);  // i' = i + 1
    rCons.addDiffEq(3, 1, 0.0);  // n' = n
    sys.addRuleLinear(loopPred, rHead, loopPred, hArgs, 4, rCons);

    // Hazard: i >= 3
    let qBad = new LinConstraintSet(2, 1);
    qBad.addGe(0, 3.0);
    sys.addQuery(loopPred, hArgs, qBad);
  }

  let solver = new ChcSpacerSolver(sys, 8);
  let res = solver.solve();
  if (res.status != CHC_UNSAFE) return 1;
  if (res.cexLen < 2) return 2;
  // First step must start at i == 0; last step must violate assert (i >= 3).
  if (tcAbs(res.getCexValue(0, 0) - 0.0) > 1.0e-5) return 3;
  if (res.getCexValue(res.cexLen - 1, 0) < 2.99) return 4;

  // Pointer-chasing loop WITHOUT null check (initialHead = 0 = NULL) => UNSAFE at depth 0
  let ptrUnsafe = buildPointerLoopChcSystem(false, false, false, 0, 1, 10);
  let sPtrU = new ChcSpacerSolver(ptrUnsafe, 6);
  let rPtrU = sPtrU.solve();
  if (rPtrU.status != CHC_UNSAFE) return 5;
  if (rPtrU.cexLen < 1) return 6;
  if (tcAbs(rPtrU.getCexValue(0, 0) - 0.0) > 1.0e-5) return 7; // cur == NULL

  // Pointer-chasing loop WITH null check => SAFE with verified HornCert
  let ptrSafe = buildPointerLoopChcSystem(true, false, false, -1, 1, 10);
  let sPtrS = new ChcSpacerSolver(ptrSafe, 6);
  let rPtrS = sPtrS.solve();
  if (rPtrS.status != CHC_SAFE) return 8;
  if (rPtrS.cert == null || !verifyHornCert(ptrSafe, rPtrS.cert)) return 9;

  // Pointer-chasing loop with targetReachable precondition => SAFE with verified HornCert
  let ptrReach = buildPointerLoopChcSystem(false, true, true, -1, 5, 10);
  let sPtrR = new ChcSpacerSolver(ptrReach, 6);
  let rPtrR = sPtrR.solve();
  if (rPtrR.status != CHC_SAFE) return 10;
  if (rPtrR.cert == null || !verifyHornCert(ptrReach, rPtrR.cert)) return 11;

  return 0;
}

// (c) Craig interpolant validity: A => I /\ (I /\ B => false), vars(I) subseteq vars(A) cap vars(B)
export function test_craig_interpolant_validity(): i32 {
  // Case 1: vars = [x=0, y=1, z=2]
  //   A: x - y >= 2 (i.e. -x + y <= -2) /\ y >= 3 (i.e. -y <= -3)   ==> x >= 5
  //   B: x + z <= 4 /\ z >= 0 (i.e. -z <= 0)                        ==> x <= 4
  //   Shared: {x} only. Local A: {y}. Local B: {z}.
  let setA = new LinConstraintSet(3, 2);
  let a0 = linConstrBound(3, 0, -1.0, -2.0, false);
  unsafe { a0.coeffs[1] = 1.0; }
  setA.addConstraint(a0);
  setA.addGe(1, 3.0);

  let setB = new LinConstraintSet(3, 2);
  let b0 = linConstrBound(3, 0, 1.0, 4.0, false);
  unsafe { b0.coeffs[2] = 1.0; }
  setB.addConstraint(b0);
  setB.addGe(2, 0.0);

  let r1 = craigInterpolate(3, setA, setB);
  if (r1.status != CRAIG_FOUND) return 1;
  if (!r1.verified) return 2;
  let i1 = r1.interpolant;
  if (i1 == null) return 3;
  // Must NOT mention local variables y (1) or z (2)!
  unsafe {
    if (tcAbs(i1.coeffs[1]) > 1.0e-6) return 4;
    if (tcAbs(i1.coeffs[2]) > 1.0e-6) return 5;
  }
  if (!verifyCraigInterpolant(3, setA, setB, i1, r1.lambdaA, r1.lambdaB, 1.0e-5)) return 6;
  if (!verifyCraigInterpolantSemantic(3, setA, setB, i1, 1.0e-5)) return 7;

  // Negative check: leaking local var `y` must be rejected by validator!
  let badLeak = linConstrBound(3, 1, -1.0, -3.0, false);
  if (verifyCraigInterpolantSemantic(3, setA, setB, badLeak, 1.0e-5)) return 8;
  // Negative check: too-weak interpolant (x >= 2) fails I /\ B => false!
  let badWeak = linConstrBound(3, 0, -1.0, -2.0, false);
  if (verifyCraigInterpolantSemantic(3, setA, setB, badWeak, 1.0e-5)) return 9;

  // Case 2: Multi-variable shared hyperplane: vars = [a=0 (local A), x=1 (shared), y=2 (shared)]
  //   A: a + x <= 3 /\ y - a <= 1   ==> x + y <= 4
  //   B: x + y >= 6 (-x - y <= -6)
  let sA2 = new LinConstraintSet(3, 2);
  let c1 = linConstrBound(3, 0, 1.0, 3.0, false);
  unsafe { c1.coeffs[1] = 1.0; }
  sA2.addConstraint(c1);
  let c2 = linConstrBound(3, 0, -1.0, 1.0, false);
  unsafe { c2.coeffs[2] = 1.0; }
  sA2.addConstraint(c2);

  let sB2 = new LinConstraintSet(3, 1);
  let c3 = linConstrBound(3, 1, -1.0, -6.0, false);
  unsafe { c3.coeffs[2] = -1.0; }
  sB2.addConstraint(c3);

  let r2 = craigInterpolate(3, sA2, sB2);
  let i2 = r2.interpolant;
  if (r2.status != CRAIG_FOUND || !r2.verified || i2 == null) return 10;
  unsafe {
    if (tcAbs(i2.coeffs[0]) > 1.0e-6) return 11; // `a` eliminated!
  }
  if (!verifyCraigInterpolantSemantic(3, sA2, sB2, i2, 1.0e-5)) return 12;

  // Case 3: Strict inequality UNSAT: x < 5 /\ x >= 5
  let sA3 = new LinConstraintSet(1, 1);
  sA3.addLt(0, 5.0);
  let sB3 = new LinConstraintSet(1, 1);
  sB3.addGe(0, 5.0);
  let r3 = craigInterpolate(1, sA3, sB3);
  let i3 = r3.interpolant;
  if (r3.status != CRAIG_FOUND || !r3.verified || i3 == null) return 13;
  if (!verifyCraigInterpolantSemantic(1, sA3, sB3, i3, 1.0e-5)) return 14;

  // Case 4: Consistent pair: x <= 5 /\ x >= 4 => CRAIG_CONSISTENT
  let sA4 = new LinConstraintSet(1, 1);
  sA4.addLe(0, 5.0);
  let sB4 = new LinConstraintSet(1, 1);
  sB4.addGe(0, 4.0);
  let r4 = craigInterpolate(1, sA4, sB4);
  if (r4.status != CRAIG_CONSISTENT) return 15;

  // Case 5: Direct user-supplied Farkas weights
  unsafe {
    let wA = alloc(16 as usize) as f64*;
    let wB = alloc(16 as usize) as f64*;
    wA[0] = 1.0; wA[1] = 1.0;
    wB[0] = 1.0; wB[1] = 1.0;
    let r5 = craigInterpolateFromWeights(3, setA, setB, wA, wB);
    let i5 = r5.interpolant;
    if (r5.status != CRAIG_FOUND || !r5.verified || i5 == null) return 16;
    if (tcAbs(i5.coeffs[1]) > 1.0e-6 || tcAbs(i5.coeffs[2]) > 1.0e-6) return 17;
  }

  return 0;
}

// (d) Multi-predicate recursive & nonlinear Horn clause verification + HornCert self-check
export function test_chc_nonlinear_and_multipredicate(): i32 {
  // System 1 (SAFE nonlinear join):
  //   ProdA(x):  0 <= x <= 2;   ProdA(x) /\ x < 5 /\ x' = x + 1 => ProdA(x')
  //   ProdB(y):  0 <= y <= 1;   ProdB(y) /\ y < 4 /\ y' = y + 1 => ProdB(y')
  //   Join(z):   ProdA(x) /\ ProdB(y) /\ z = x + y => Join(z)
  //   Query:     Join(z) /\ z >= 10 => false
  let sys = new ChcHornSystem(true);
  let pA = sys.addPredicate(String.fromCString("ProdA" as usize), 1);
  let pB = sys.addPredicate(String.fromCString("ProdB" as usize), 1);
  let pJ = sys.addPredicate(String.fromCString("Join" as usize), 1);

  unsafe {
    let a0 = alloc(4 as usize) as i32*; a0[0] = 0;
    let a1 = alloc(4 as usize) as i32*; a1[0] = 1;

    // Facts
    let fA = new LinConstraintSet(1, 2);
    fA.addGe(0, 0.0); fA.addLe(0, 2.0);
    sys.addFact(pA, a0, fA);

    let fB = new LinConstraintSet(1, 2);
    fB.addGe(0, 0.0); fB.addLe(0, 1.0);
    sys.addFact(pB, a0, fB);

    // Self-recursive rules for ProdA and ProdB
    let rA = new LinConstraintSet(2, 3);
    rA.addLe(0, 4.0);         // x < 5
    rA.addDiffEq(1, 0, 1.0);  // x' = x + 1
    sys.addRuleLinear(pA, a1, pA, a0, 2, rA);

    let rB = new LinConstraintSet(2, 3);
    rB.addLe(0, 3.0);         // y < 4
    rB.addDiffEq(1, 0, 1.0);  // y' = y + 1
    sys.addRuleLinear(pB, a1, pB, a0, 2, rB);

    // Nonlinear join rule: ProdA(x=0) /\ ProdB(y=1) /\ z(=2) = x + y => Join(z=2)
    let rJ = new LinConstraintSet(3, 2);
    let eq1 = linConstrBound(3, 2, 1.0, 0.0, false);
    eq1.coeffs[0] = -1.0; eq1.coeffs[1] = -1.0; // z - x - y <= 0
    rJ.addConstraint(eq1);
    let eq2 = linConstrBound(3, 2, -1.0, 0.0, false);
    eq2.coeffs[0] = 1.0; eq2.coeffs[1] = 1.0;   // -z + x + y <= 0
    rJ.addConstraint(eq2);

    let bPreds = alloc(8 as usize) as i32*;
    bPreds[0] = pA; bPreds[1] = pB;
    let bOffs = alloc(8 as usize) as i32*;
    bOffs[0] = 0; bOffs[1] = 1;
    let bArgs = alloc(8 as usize) as i32*;
    bArgs[0] = 0; bArgs[1] = 1;
    let hJ = alloc(4 as usize) as i32*;
    hJ[0] = 2;
    sys.addRuleNonlinear(pJ, hJ, 2, bPreds, bOffs, bArgs, 2, 3, rJ);

    // Query: Join(z) /\ z >= 10 => false
    let qJ = new LinConstraintSet(1, 1);
    qJ.addGe(0, 10.0);
    sys.addQuery(pJ, a0, qJ);
  }

  let solver = new ChcSpacerSolver(sys, 12);
  let res = solver.solve();
  if (res.status != CHC_SAFE) return 1;
  let cert = res.cert;
  if (cert == null) return 2;
  if (!verifyHornCert(sys, cert)) return 3;
  if (!cert.initiationOk || !cert.consecutionOk || !cert.safetyOk) return 4;

  // System 2 (UNSAFE nonlinear join):
  //   ProdA(x): x == 3, ProdB(y): y == 4, Join(z): z == x + y, Query: z >= 7 => UNSAFE!
  let uSys = new ChcHornSystem(true);
  let uA = uSys.addPredicate(String.fromCString("UA" as usize), 1);
  let uB = uSys.addPredicate(String.fromCString("UB" as usize), 1);
  let uJ = uSys.addPredicate(String.fromCString("UJ" as usize), 1);
  unsafe {
    let a0 = alloc(4 as usize) as i32*; a0[0] = 0;
    let fA = new LinConstraintSet(1, 2); fA.addEq(0, 3.0); uSys.addFact(uA, a0, fA);
    let fB = new LinConstraintSet(1, 2); fB.addEq(0, 4.0); uSys.addFact(uB, a0, fB);

    let rJ = new LinConstraintSet(3, 2);
    let e1 = linConstrBound(3, 2, 1.0, 0.0, false); e1.coeffs[0] = -1.0; e1.coeffs[1] = -1.0; rJ.addConstraint(e1);
    let e2 = linConstrBound(3, 2, -1.0, 0.0, false); e2.coeffs[0] = 1.0; e2.coeffs[1] = 1.0; rJ.addConstraint(e2);

    let bp = alloc(8 as usize) as i32*; bp[0] = uA; bp[1] = uB;
    let bo = alloc(8 as usize) as i32*; bo[0] = 0; bo[1] = 1;
    let ba = alloc(8 as usize) as i32*; ba[0] = 0; ba[1] = 1;
    let hj = alloc(4 as usize) as i32*; hj[0] = 2;
    uSys.addRuleNonlinear(uJ, hj, 2, bp, bo, ba, 2, 3, rJ);

    let qU = new LinConstraintSet(1, 1); qU.addGe(0, 7.0);
    uSys.addQuery(uJ, a0, qU);
  }
  let uSolver = new ChcSpacerSolver(uSys, 6);
  let uRes = uSolver.solve();
  if (uRes.status != CHC_UNSAFE) return 5;
  if (uRes.cexLen < 1) return 6;

  // System 3 (Two-predicate pipeline SAFE):
  //   Stage1(x): x == 0; Stage1(x) /\ x < 3 /\ x' = x + 1 => Stage1(x')
  //   Stage2(y): Stage1(x) /\ y = x + 10 => Stage2(y)
  //   Query: Stage2(y) /\ y >= 14 => false
  let pSys = new ChcHornSystem(true);
  let s1 = pSys.addPredicate(String.fromCString("Stage1" as usize), 1);
  let s2 = pSys.addPredicate(String.fromCString("Stage2" as usize), 1);
  unsafe {
    let a0 = alloc(4 as usize) as i32*; a0[0] = 0;
    let a1 = alloc(4 as usize) as i32*; a1[0] = 1;

    let f1 = new LinConstraintSet(1, 2); f1.addEq(0, 0.0);
    pSys.addFact(s1, a0, f1);

    let r1 = new LinConstraintSet(2, 3);
    r1.addLe(0, 2.0);
    r1.addDiffEq(1, 0, 1.0);
    pSys.addRuleLinear(s1, a1, s1, a0, 2, r1);

    let r12 = new LinConstraintSet(2, 2);
    r12.addDiffEq(1, 0, 10.0); // y - x == 10
    pSys.addRuleLinear(s2, a1, s1, a0, 2, r12);

    let q2 = new LinConstraintSet(1, 1);
    q2.addGe(0, 14.0);
    pSys.addQuery(s2, a0, q2);
  }
  let pSolver = new ChcSpacerSolver(pSys, 10);
  let pRes = pSolver.solve();
  if (pRes.status != CHC_SAFE) return 7;
  if (pRes.cert == null || !verifyHornCert(pSys, pRes.cert)) return 8;

  return 0;
}
