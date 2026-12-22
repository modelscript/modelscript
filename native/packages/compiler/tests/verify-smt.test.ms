// SPDX-License-Identifier: AGPL-3.0-or-later
// Verification SMT Suite Tests (Worker 4A):
// (a) Pigeonhole PHP(3,2) UNSAT with CDCL + self-verified LRAT hint chain (+ SAT case)
// (b) DPLL(T) EUF+LRA Nelson-Oppen combined refutation (`a == b && f(a) > 0 && f(b) < 0`) + SAT model
// (c) Strict inequality Delta-Simplex (`x > 0 && x < 1` SAT; `x > 1 && x < 1` UNSAT w/ Farkas)
// (d) HC4 / NLSAT nonlinear polynomial contradiction (`x*x + y*y < 0` UNSAT, `x*x == 4 && x > 0` -> [2,2])
// (e) EUF explicit proof trace steps (hyp/symm/trans/cong) validating `a == b, b == c => f(a) == f(c)`
import { alloc } from "@modelscript/std/mem/arena";
import { verifyLraIntFarkasCert } from "../src/verify/cert";
import { DPLLT_SAT, DPLLT_UNSAT, DpllTSolver } from "../src/verify/dpll-t";
import {
  EUF_PROOF_CONG,
  EUF_PROOF_HYP,
  EUF_PROOF_SYMM,
  EUF_PROOF_TRANS,
  EufContext,
  EufProofStep,
  verifyEufProofChain,
} from "../src/verify/euf";
import {
  HC4_EMPTY,
  HC4_EQ,
  HC4_GT,
  HC4_LT,
  Hc4Contractor,
} from "../src/verify/hc4";
import { f64NegInf, f64PosInf } from "../src/verify/interval";
import {
  DLRA_OP_EQ,
  DLRA_OP_GE,
  DLRA_OP_GT,
  DLRA_OP_LE,
  DLRA_OP_LT,
  DLRA_SAT,
  DLRA_UNSAT,
  DeltaLraSimplex,
  verifyDeltaFarkasWitness,
} from "../src/verify/lra-simplex";
import { NLSAT_SAT, NLSAT_UNSAT, NlsatContext, nlsatCheckPoly2 } from "../src/verify/nlsat";
import { CdclSatSolver, SAT_SAT, SAT_UNSAT } from "../src/verify/sat";

// Helper to add a 1-, 2-, or 3-literal clause to CdclSatSolver
function addC1(s: CdclSatSolver, a: i32): i32 {
  unsafe {
    let b = alloc(4 as usize) as i32*;
    b[0] = a;
    return s.addClause(b, 1);
  }
}

function addC2(s: CdclSatSolver, a: i32, b: i32): i32 {
  unsafe {
    let buf = alloc(8 as usize) as i32*;
    buf[0] = a; buf[1] = b;
    return s.addClause(buf, 2);
  }
}

function addC3(s: CdclSatSolver, a: i32, b: i32, c: i32): i32 {
  unsafe {
    let buf = alloc(12 as usize) as i32*;
    buf[0] = a; buf[1] = b; buf[2] = c;
    return s.addClause(buf, 3);
  }
}

// (a1) Pigeonhole PHP(3, 2): 3 pigeons into 2 holes -> UNSAT with verifiable LRAT proof chain.
export function test_cdcl_php32_unsat_lrat(): i32 {
  // Variables: p(i,j) = i*2 + j + 1 for pigeon i in 0..2, hole j in 0..1 (vars 1..6)
  let s = new CdclSatSolver(6);
  // At-least-one hole per pigeon
  addC2(s, 1, 2); // p0 in h0 or h1
  addC2(s, 3, 4); // p1 in h0 or h1
  addC2(s, 5, 6); // p2 in h0 or h1
  // At-most-one pigeon per hole
  // Hole 0: vars 1, 3, 5
  addC2(s, -1, -3);
  addC2(s, -1, -5);
  addC2(s, -3, -5);
  // Hole 1: vars 2, 4, 6
  addC2(s, -2, -4);
  addC2(s, -2, -6);
  addC2(s, -4, -6);

  let res = s.solve();
  if (res != SAT_UNSAT) return 1;
  if (s.lratStepCount() <= 0) return 2;
  if (!s.verifyLratProof()) return 3;
  let txt = s.exportLratText();
  if (txt.len <= 0) return 4;
  return 0;
}

// (a2) SAT 3-CNF + incremental push/pop & assumptions
export function test_cdcl_sat_and_incremental(): i32 {
  let s = new CdclSatSolver(4);
  addC3(s, 1, 2, 3);
  addC2(s, -1, 4);
  addC2(s, -2, -4);
  addC2(s, -3, 1);

  if (s.solve() != SAT_SAT) return 1;
  if (!s.verifyModel()) return 2;

  // Incremental push/pop: add contradiction inside push scope, then pop and verify SAT again
  s.push();
  addC1(s, 1);
  addC1(s, -1);
  if (s.solve() != SAT_UNSAT) return 3;
  if (!s.verifyLratProof()) return 4;
  s.pop();

  if (s.solve() != SAT_SAT) return 5;
  if (!s.verifyModel()) return 6;

  // Assumptions test: force conflicting assumption pair
  unsafe {
    let assump = alloc(8 as usize) as i32*;
    assump[0] = 2;
    assump[1] = 4;
    if (s.solveWithAssumptions(assump, 2) != SAT_UNSAT) return 7;
    assump[0] = 1;
    assump[1] = 4;
    if (s.solveWithAssumptions(assump, 2) != SAT_SAT) return 8;
    if (!s.verifyModel()) return 9;
  }
  return 0;
}

// (b) DPLL(T) Nelson-Oppen EUF + LRA combined refutation & SAT model check
export function test_dpllt_euf_lra(): i32 {
  // UNSAT: a == b && f(a) > 0 && f(b) < 0
  let smt = new DpllTSolver(32);
  let va = smt.newVar("a");
  let vb = smt.newVar("b");
  let vfa = smt.newApp1("f", va, "f_a");
  let vfb = smt.newApp1("f", vb, "f_b");

  let eqAB = smt.newEqAtom(va, vb);
  let faGt0 = smt.newVarCmpConst(vfa, DLRA_OP_GT, 0 as i64, 1 as i64);
  let fbLt0 = smt.newVarCmpConst(vfb, DLRA_OP_LT, 0 as i64, 1 as i64);

  smt.assertUnit(eqAB);
  smt.assertUnit(faGt0);
  smt.assertUnit(fbLt0);

  let r1 = smt.solve();
  if (r1 != DPLLT_UNSAT) return 1;
  if (smt.theoryConflicts <= 0) return 2;
  if (smt.eufToLraProps <= 0) return 3;

  // SAT case via push/pop: allow (a == b && f(a) > 0 && f(b) > 0) OR (a != b && f(a) > 0 && f(b) < 0)
  let smt2 = new DpllTSolver(32);
  let va2 = smt2.newVar("a");
  let vb2 = smt2.newVar("b");
  let vfa2 = smt2.newApp1("f", va2, "f_a");
  let vfb2 = smt2.newApp1("f", vb2, "f_b");
  let eq2 = smt2.newEqAtom(va2, vb2);
  let gt2 = smt2.newVarCmpConst(vfa2, DLRA_OP_GT, 0 as i64, 1 as i64);
  let lt2 = smt2.newVarCmpConst(vfb2, DLRA_OP_LT, 0 as i64, 1 as i64);

  smt2.assertUnit(gt2);
  smt2.assertUnit(lt2);
  // Assert (eq2 || -eq2) -> solver must discover eq2 MUST be false due to EUF+LRA conflict!
  unsafe {
    let cl = alloc(8 as usize) as i32*;
    cl[0] = eq2; cl[1] = -eq2;
    // Note: add non-tautological clause forcing solver to pick eq2 first via another var
    let p = smt2.atomCount + 1;
    cl[0] = eq2; cl[1] = p;
    smt2.addClause(cl, 2);
    cl[0] = -p; cl[1] = -eq2;
    smt2.addClause(cl, 2);
  }
  let r2 = smt2.solve();
  if (r2 != DPLLT_SAT) return 4;
  if (smt2.boolValue(eq2) != -1) return 5; // a == b must be FALSE!
  if (!(smt2.lraModelF64(vfa2) > 0.0)) return 6;
  if (!(smt2.lraModelF64(vfb2) < 0.0)) return 7;

  // Incremental push/pop check on DPLL(T): adding a == b inside push makes it UNSAT
  smt2.push();
  smt2.assertUnit(eq2);
  if (smt2.solve() != DPLLT_UNSAT) return 8;
  smt2.pop();
  if (smt2.solve() != DPLLT_SAT) return 9;
  return 0;
}

// (c) Strict inequality Delta-Simplex + weak & strict exact integer-cleared Farkas witnesses
export function test_delta_lra_simplex(): i32 {
  let lra = new DeltaLraSimplex();
  let vx = lra.internVar("x");
  let vy = lra.internVar("y");

  // SAT: x > 0 && x < 1
  if (!lra.assertBoundRat(vx, DLRA_OP_GT, 0 as i64, 1 as i64, 1)) return 1;
  if (!lra.assertBoundRat(vx, DLRA_OP_LT, 1 as i64, 1 as i64, 2)) return 2;
  if (lra.check(64) != DLRA_SAT) return 3;
  let mx = lra.getModelF64(vx);
  if (!(mx > 0.0 && mx < 1.0)) return 4;

  // Verify exact rational delta pair: x = 0 + 1*delta
  unsafe {
    let rn = alloc(8 as usize) as i64*;
    let rd = alloc(8 as usize) as i64*;
    let dn = alloc(8 as usize) as i64*;
    let dd = alloc(8 as usize) as i64*;
    if (!lra.getModelRat(vx, rn, rd, dn, dd)) return 5;
    if (rn[0] == (0 as i64) && dn[0] <= (0 as i64)) return 6;
  }

  // Push/pop: assert x > 1 inside push -> UNSAT with strict Farkas witness!
  lra.push();
  let ok = lra.assertBoundRat(vx, DLRA_OP_GT, 1 as i64, 1 as i64, 3);
  if (ok || !lra.unsat) return 7;
  let wStrict = lra.extractFarkasWitness();
  if (wStrict == null) return 8;
  if (!wStrict.hasStrict) return 9;
  if (!verifyDeltaFarkasWitness(wStrict)) return 10;
  lra.pop();

  // After pop, x > 0 && x < 1 is SAT again!
  if (lra.check(64) != DLRA_SAT) return 11;

  // Weak multi-variable UNSAT with exact integer-cleared LraCertData:
  // x + y >= 5, x <= 2, y <= 2
  let lra2 = new DeltaLraSimplex();
  let x2 = lra2.internVar("x");
  let y2 = lra2.internVar("y");
  unsafe {
    let c = alloc(16 as usize) as i64*;
    c[0] = 1 as i64; c[1] = 1 as i64;
    if (!lra2.assertLinearInt(c, 2, DLRA_OP_GE, 5 as i64, 10)) return 12;
  }
  if (!lra2.assertBoundRat(x2, DLRA_OP_LE, 2 as i64, 1 as i64, 11)) return 13;
  if (!lra2.assertBoundRat(y2, DLRA_OP_LE, 2 as i64, 1 as i64, 12)) return 14;
  if (lra2.check(64) != DLRA_UNSAT) return 15;
  let wRow = lra2.extractFarkasWitness();
  if (wRow == null || !verifyDeltaFarkasWitness(wRow)) return 16;
  let cert = lra2.extractLraIntCert();
  if (cert == null || !verifyLraIntFarkasCert(cert)) return 17;

  // Exact rational non-integer bound: x >= 1/2, y >= 1/3, x + y <= 1/2 -> UNSAT
  let lra3 = new DeltaLraSimplex();
  let x3 = lra3.internVar("x");
  let y3 = lra3.internVar("y");
  if (!lra3.assertBoundRat(x3, DLRA_OP_GE, 1 as i64, 2 as i64, 20)) return 18;
  if (!lra3.assertBoundRat(y3, DLRA_OP_GE, 1 as i64, 3 as i64, 21)) return 19;
  unsafe {
    let cn = alloc(16 as usize) as i64*;
    let cd = alloc(16 as usize) as i64*;
    cn[0] = 1 as i64; cd[0] = 1 as i64;
    cn[1] = 1 as i64; cd[1] = 1 as i64;
    if (!lra3.assertLinearRat(cn, cd, 2, DLRA_OP_LE, 1 as i64, 2 as i64, 22)) return 20;
  }
  if (lra3.check(64) != DLRA_UNSAT) return 21;
  let wRat = lra3.extractFarkasWitness();
  if (wRat == null || !verifyDeltaFarkasWitness(wRat)) return 22;

  return 0;
}

// (d) HC4 hull-consistency contractor + NLSAT nonlinear polynomial refutation & narrowing
export function test_hc4_and_nlsat(): i32 {
  // Case 1: x*x + y*y < 0 over (-inf, +inf) -> UNSAT immediately via HC4!
  let nl1 = new NlsatContext();
  let vx1 = nl1.addVar(f64NegInf(), f64PosInf());
  let vy1 = nl1.addVar(f64NegInf(), f64PosInf());
  let sx1 = nl1.sqrNode(nl1.varNode(vx1));
  let sy1 = nl1.sqrNode(nl1.varNode(vy1));
  nl1.addConstraint(nl1.addNode(sx1, sy1), HC4_LT);
  if (nl1.solve(32, 1.0e-9) != NLSAT_UNSAT) return 1;

  // Direct HC4 test for x*x + y*y < 0
  let h = new Hc4Contractor();
  let hx = h.addVar(f64NegInf(), f64PosInf());
  let hy = h.addVar(f64NegInf(), f64PosInf());
  h.addConstraint(h.addNode(h.sqrNode(h.varNode(hx)), h.sqrNode(h.varNode(hy))), HC4_LT);
  if (h.contract(8, 1.0e-9) != HC4_EMPTY) return 2;

  // Case 2: x*x == 4 && x > 0 narrowed to [2, 2] (within outward-rounding epsilon)
  let nl2 = new NlsatContext();
  let vx2 = nl2.addVar(-10.0, 10.0);
  let nx2 = nl2.varNode(vx2);
  nl2.addConstraint(nl2.subNode(nl2.sqrNode(nx2), nl2.constNode(4.0)), HC4_EQ);
  nl2.addConstraint(nl2.varNode(vx2), HC4_GT);
  let st2 = nl2.solve(32, 1.0e-9);
  if (st2 != NLSAT_SAT) return 3;
  let lo2 = nl2.getLo(vx2);
  let hi2 = nl2.getHi(vx2);
  if (lo2 < 2.0 - 1.0e-9 || hi2 > 2.0 + 1.0e-9) return 4;
  let m2 = nl2.getModel(vx2);
  if (m2 < 2.0 - 1.0e-9 || m2 > 2.0 + 1.0e-9) return 5;

  // Case 3: Univariate quadratic cell decomposition (x^2 - 5x + 6 == 0, x^2 + 1 == 0)
  unsafe {
    let root = alloc(8 as usize) as f64*;
    if (nlsatCheckPoly2(1.0, -5.0, 6.0, HC4_EQ, f64NegInf(), f64PosInf(), root) != NLSAT_SAT) return 6;
    let rv = root[0];
    let ok2 = rv > 2.0 - 1.0e-9 && rv < 2.0 + 1.0e-9;
    let ok3 = rv > 3.0 - 1.0e-9 && rv < 3.0 + 1.0e-9;
    if (!ok2 && !ok3) return 7;
    if (nlsatCheckPoly2(1.0, 0.0, 1.0, HC4_EQ, f64NegInf(), f64PosInf(), root) != NLSAT_UNSAT) return 8;
  }
  return 0;
}

// (e) EUF explicit proof trace steps (hyp/symm/trans/cong) validating a == b, b == c => f(a) == f(c)
export function test_euf_proof_trace(): i32 {
  let ctx = new EufContext();
  let a = ctx.internIdent("a");
  let b = ctx.internIdent("b");
  let c = ctx.internIdent("c");
  let fa = ctx.internCall1("f", a);
  let fc = ctx.internCall1("f", c);

  ctx.assertEqTerms(a, b);
  ctx.assertEqTerms(b, c);
  if (!ctx.areEqual(fa, fc)) return 1;

  // Forward proof: f(a) == f(c)
  let steps = ctx.proveEquality(fa, fc);
  if (steps == null) return 2;
  if (!verifyEufProofChain(ctx, steps, fa, fc)) return 3;

  // Confirm chain contains HYP, TRANS, and CONG steps
  let sawHyp = false;
  let sawTrans = false;
  let sawCong = false;
  let cur: EufProofStep? = steps;
  while (cur != null) {
    if (cur.kind == EUF_PROOF_HYP) sawHyp = true;
    if (cur.kind == EUF_PROOF_TRANS) sawTrans = true;
    if (cur.kind == EUF_PROOF_CONG) sawCong = true;
    cur = cur.next;
  }
  if (!sawHyp || !sawTrans || !sawCong) return 4;

  // Reverse proof: c == a must exercise SYMM steps!
  let revSteps = ctx.proveEquality(c, a);
  if (revSteps == null) return 5;
  if (!verifyEufProofChain(ctx, revSteps, c, a)) return 6;
  let sawSymm = false;
  cur = revSteps;
  while (cur != null) {
    if (cur.kind == EUF_PROOF_SYMM) sawSymm = true;
    cur = cur.next;
  }
  if (!sawSymm) return 7;

  // Negative check: verifier rejects wrong goal
  if (verifyEufProofChain(ctx, steps, a, c)) return 8;
  return 0;
}
