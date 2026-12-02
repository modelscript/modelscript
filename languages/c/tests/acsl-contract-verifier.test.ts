// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test, { describe } from "node:test";
import {
  extractAcslContracts,
  parseCScript,
  verifyAcslContracts,
  verifyCRoutine,
  verifyCRoutineCFG,
} from "../src/index.js";

describe("@modelscript/c Inline ACSL Contract & Termination Verifier", () => {
  test("extracts C /*@ ... */ and //@ ... contracts with accurate target association and line numbers", () => {
    const src = `
/*@ requires x >= 0;
    ensures \\result >= 1;
*/
int inc(int x) {
  int i = x;
  //@ loop invariant i >= 0;
  //@ decreases i;
  while (i > 0) {
    i--;
  }
  return x + 1;
}
`;
    const contracts = extractAcslContracts(src, "c");
    assert.equal(contracts.length, 2);

    const fnContract = contracts[0];
    assert.ok(fnContract);
    assert.equal(fnContract.targetKind, "function");
    assert.equal(fnContract.targetName, "inc");
    assert.equal(fnContract.line, 2);
    assert.equal(fnContract.targetLine, 5);
    assert.equal(fnContract.requires.length, 1);
    assert.equal(fnContract.ensures.length, 1);

    const loopContract = contracts[1];
    assert.ok(loopContract);
    assert.equal(loopContract.targetKind, "loop");
    assert.equal(loopContract.routineName, "inc");
    assert.equal(loopContract.line, 7);
    assert.equal(loopContract.targetLine, 9);
    assert.equal(loopContract.loopInvariants.length, 1);
    assert.equal(loopContract.decreases.length, 1);
  });

  test("proves valid C requires/ensures contract (verified: true, 0 diagnostics)", () => {
    const src = `
/*@ requires x >= 0;
    ensures \\result >= 1;
*/
int inc_nonneg(int x) {
  int y = x + 1;
  return y;
}
`;
    const res = verifyAcslContracts(src, "c");
    assert.equal(res.verified, true, `Expected clean proof, got: ${JSON.stringify(res.diagnostics)}`);
    assert.equal(res.contractsChecked, 1);
    assert.equal(res.diagnostics.length, 0);
  });

  test("proves valid C branching contract with //@ line comments and verifyCRoutine({ acsl: true })", () => {
    const src = `
//@ requires x >= -10;
//@ assigns \\nothing;
//@ ensures \\result >= 1;
int abs_plus_one(int x) {
  int tmp = x;
  if (tmp < 0) {
    tmp = -tmp;
  }
  return tmp + 1;
}
`;
    const res = verifyCRoutine(src, { acsl: true });
    assert.equal(
      res.verified,
      true,
      `Expected verifyCRoutine({acsl:true}) to pass, got: ${JSON.stringify(res.diagnostics)}`,
    );
    assert.equal(res.acslResult?.contractsChecked, 1);
    assert.equal(res.diagnostics.length, 0);

    const cfgRes = verifyCRoutineCFG(src, { acsl: true });
    assert.equal(cfgRes.routineResult.verified, true);
  });

  test("reports ACSL_ENSURES_VIOLATION with concrete counterexample when postcondition is violated", () => {
    const src = `
/*@ requires x >= 0;
    ensures \\result >= 10;
*/
int bad_inc(int x) {
  return x + 1;
}
`;
    const res = verifyAcslContracts(src, "c");
    assert.equal(res.verified, false);
    const diag = res.diagnostics.find((d) => d.code === "ACSL_ENSURES_VIOLATION");
    assert.ok(diag, `Expected ACSL_ENSURES_VIOLATION, got: ${JSON.stringify(res.diagnostics)}`);
    assert.ok(diag.counterexample, "Expected concrete counterexample on ACSL_ENSURES_VIOLATION");
    assert.ok(
      diag.counterexample["x"] !== undefined,
      `Expected 'x' in counterexample, got: ${JSON.stringify(diag.counterexample)}`,
    );
    assert.ok(diag.counterexample["x"] >= 0 && diag.counterexample["x"] + 1 < 10);

    // Also verify integration through verifyCRoutine({ acsl: true })
    const routineRes = verifyCRoutine(src, { acsl: true });
    assert.equal(routineRes.verified, false);
    assert.ok(routineRes.diagnostics.some((d) => d.code === "ACSL_ENSURES_VIOLATION"));
  });

  test("reports ACSL_ASSIGNS_VIOLATION when assigns \\nothing is violated by global, pointer, or parameter mutation", () => {
    const src = `
int global_counter = 0;

/*@ assigns \\nothing; */
int mutate_all(int param, int *ptr) {
  int local_ok = param + 1;
  global_counter = local_ok;
  *ptr = 42;
  param = 99;
  return local_ok;
}
`;
    const res = verifyAcslContracts(src, "c");
    assert.equal(res.verified, false);
    const assignsDiags = res.diagnostics.filter((d) => d.code === "ACSL_ASSIGNS_VIOLATION");
    assert.equal(
      assignsDiags.length,
      3,
      `Expected 3 ACSL_ASSIGNS_VIOLATION diagnostics (global, *ptr, param), got: ${JSON.stringify(assignsDiags)}`,
    );
    assert.ok(assignsDiags.some((d) => d.message.includes("global_counter")));
    assert.ok(assignsDiags.some((d) => d.message.includes("*ptr")));
    assert.ok(assignsDiags.some((d) => d.message.includes("param")));
    assert.ok(!assignsDiags.some((d) => d.message.includes("local_ok")), "Local stack variables may be modified");
  });

  test("allows permitted assigns targets and rejects unlisted writes", () => {
    const src = `
int g1 = 0;
int g2 = 0;

/*@ assigns g1, *out; */
void partial_write(int *out) {
  g1 = 1;
  *out = 2;
  g2 = 3;
}
`;
    const res = verifyAcslContracts(src, "c");
    assert.equal(res.verified, false);
    const assignsDiags = res.diagnostics.filter((d) => d.code === "ACSL_ASSIGNS_VIOLATION");
    assert.equal(assignsDiags.length, 1);
    assert.ok(assignsDiags[0]?.message.includes("g2"));
  });

  test("proves valid loop termination with decreases i; and catches non-decreasing loop with ACSL_TERMINATION_VIOLATION", () => {
    const validLoopSrc = `
/*@ requires n >= 0; */
int countdown(int n) {
  int i = n;
  /*@ loop invariant i >= 0;
      decreases i;
  */
  while (i > 0) {
    i = i - 1;
  }
  return i;
}
`;
    const validRes = verifyAcslContracts(validLoopSrc, "c");
    assert.equal(
      validRes.verified,
      true,
      `Expected valid loop termination, got: ${JSON.stringify(validRes.diagnostics)}`,
    );

    const badLoopSrc = `
/*@ requires n >= 1; */
int diverge(int n) {
  int i = n;
  /*@ loop invariant i >= 0;
      decreases i;
  */
  while (i > 0) {
    i = i + 1;
  }
  return i;
}
`;
    const badRes = verifyAcslContracts(badLoopSrc, "c");
    assert.equal(badRes.verified, false);
    const termDiag = badRes.diagnostics.find((d) => d.code === "ACSL_TERMINATION_VIOLATION");
    assert.ok(termDiag, `Expected ACSL_TERMINATION_VIOLATION, got: ${JSON.stringify(badRes.diagnostics)}`);
  });

  test("verifies Fortran !@ contracts for valid, violated postcondition, and loop termination", () => {
    const validFortran = `
!@ requires n >= 0;
!@ assigns \\nothing;
!@ ensures \\result >= 0;
INTEGER FUNCTION CLAMP_POS(n) RESULT(res)
  INTEGER, INTENT(IN) :: n
  INTEGER :: tmp
  tmp = n
  IF (tmp < 0) THEN
    res = 0
  ELSE
    res = tmp + 1
  END IF
END FUNCTION CLAMP_POS
`;
    const validRes = verifyAcslContracts(validFortran, "fortran");
    assert.equal(validRes.contractsChecked, 1);
    assert.equal(
      validRes.verified,
      true,
      `Expected valid Fortran contract, got: ${JSON.stringify(validRes.diagnostics)}`,
    );

    const badFortran = `
!@ requires n >= 0;
!@ ensures \\result >= 5;
INTEGER FUNCTION BAD_STEP(n)
  INTEGER, INTENT(IN) :: n
  BAD_STEP = n + 1
END FUNCTION BAD_STEP
`;
    const badRes = verifyAcslContracts(badFortran, "fortran");
    assert.equal(badRes.verified, false);
    assert.ok(
      badRes.diagnostics.some((d) => d.code === "ACSL_ENSURES_VIOLATION" && d.counterexample !== undefined),
      `Expected Fortran ACSL_ENSURES_VIOLATION with counterexample, got: ${JSON.stringify(badRes.diagnostics)}`,
    );

    const badFortranLoop = `
SUBROUTINE LOOP_BAD(n)
  INTEGER, INTENT(IN) :: n
  INTEGER :: k
  k = n
  !@ decreases k
  DO WHILE (k > 0)
    k = k + 1
  END DO
END SUBROUTINE LOOP_BAD
`;
    const loopRes = verifyAcslContracts(badFortranLoop, "fortran");
    assert.equal(loopRes.verified, false);
    assert.ok(
      loopRes.diagnostics.some((d) => d.code === "ACSL_TERMINATION_VIOLATION"),
      `Expected Fortran ACSL_TERMINATION_VIOLATION, got: ${JSON.stringify(loopRes.diagnostics)}`,
    );
  });

  test("verifies post-loop ensures, for-loop decreases, coupled equalities, loop invariant violations, and AST+source mode", () => {
    const postLoopSrc = `
/*@ requires n >= 0;
    ensures \\result == 0;
*/
int zero_after_loop(int n) {
  int i = n;
  /*@ loop invariant i >= 0;
      decreases i;
  */
  while (i > 0) {
    i--;
  }
  return i;
}
`;
    const postLoopRes = verifyAcslContracts(postLoopSrc, "c");
    assert.equal(
      postLoopRes.verified,
      true,
      `Expected post-loop ensures to verify, got: ${JSON.stringify(postLoopRes.diagnostics)}`,
    );

    const forLoopSrc = `
/*@ requires n >= 0; */
int sum_to_n(int n) {
  int s = 0;
  /*@ loop invariant i >= 0 && i <= n;
      decreases n - i;
  */
  for (int i = 0; i < n; i++) {
    s += i;
  }
  return s;
}
`;
    const forRes = verifyAcslContracts(forLoopSrc, "c");
    assert.equal(
      forRes.verified,
      true,
      `Expected for-loop contract to verify, got: ${JSON.stringify(forRes.diagnostics)}`,
    );

    const brokenInvSrc = `
/*@ requires n >= 0; */
void broken_inv(int n) {
  int i = n;
  /*@ loop invariant i >= 1; */
  while (i > 0) {
    i--;
  }
}
`;
    const brokenInvRes = verifyAcslContracts(brokenInvSrc, "c");
    assert.equal(brokenInvRes.verified, false);
    assert.ok(
      brokenInvRes.diagnostics.some((d) => d.code === "ACSL_LOOP_INVARIANT_VIOLATION"),
      `Expected ACSL_LOOP_INVARIANT_VIOLATION, got: ${JSON.stringify(brokenInvRes.diagnostics)}`,
    );

    const coupledSrc = `
/*@ requires x + y == 10;
    ensures \\result == 20;
*/
int sum2(int x, int y) {
  return 2 * x + 2 * y;
}
`;
    const coupledRes = verifyAcslContracts(coupledSrc, "c");
    assert.equal(
      coupledRes.verified,
      true,
      `Expected coupled equality to verify, got: ${JSON.stringify(coupledRes.diagnostics)}`,
    );

    // AST-passed backward-compatible verifyCRoutine with options.source
    const ast = parseCScript(coupledSrc);
    const astRes = verifyCRoutine(ast, { acsl: true, source: coupledSrc });
    assert.equal(astRes.verified, true);
    assert.equal(astRes.acslResult?.contractsChecked, 1);
  });
});
