// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test, { describe } from "node:test";
import { verifyFortranWorkspace } from "../src/formal/workspace-verifier.js";

describe("@modelscript/fortran Multi-File Interprocedural Workspace Verifier", () => {
  test("propagates FUNCTION return intervals bottom-up across .f90 files to catch division by zero", () => {
    const helpersF90 = `
REAL FUNCTION GET_ZERO_VAL()
  GET_ZERO_VAL = 0.0
END FUNCTION GET_ZERO_VAL
`;
    const mainF90 = `
PROGRAM MAIN_PROG
  IMPLICIT NONE
  REAL :: D, RES
  D = GET_ZERO_VAL()
  RES = 10.0 / D
END PROGRAM MAIN_PROG
`;

    // Intentionally put main.f90 first to verify Tarjan bottom-up ordering
    const res = verifyFortranWorkspace([
      { uri: "main.f90", source: mainF90 },
      { uri: "helpers.f90", source: helpersF90 },
    ]);

    assert.equal(res.verified, false);
    assert.equal(res.converged, true);

    const helperIdx = res.sccOrder.findIndex((scc) => scc.includes("GET_ZERO_VAL"));
    const mainIdx = res.sccOrder.findIndex((scc) => scc.includes("MAIN_PROG"));
    assert.ok(helperIdx !== -1 && mainIdx !== -1 && helperIdx < mainIdx, "helpers must precede main");

    const mainDiags = res.diagnosticsByFile.get("main.f90") ?? [];
    assert.ok(
      mainDiags.some((d) => d.check.category === "division_by_zero" && d.check.verdict === "definite_bug"),
      `Expected definite division_by_zero in main.f90, got: ${JSON.stringify(mainDiags)}`,
    );
  });

  test("propagates SUBROUTINE output intervals and caller inputBounds across files", () => {
    const mathOpsF90 = `
SUBROUTINE COMPUTE_ROOT(V, OUT_R)
  IMPLICIT NONE
  REAL, INTENT(IN) :: V
  REAL, INTENT(OUT) :: OUT_R
  OUT_R = SQRT(V)
END SUBROUTINE COMPUTE_ROOT
`;
    const driverF90 = `
SUBROUTINE DRIVER(RES)
  IMPLICIT NONE
  REAL, INTENT(OUT) :: RES
  REAL :: NEG_X
  NEG_X = -9.0
  CALL COMPUTE_ROOT(NEG_X, RES)
END SUBROUTINE DRIVER
`;

    const res = verifyFortranWorkspace([
      { uri: "driver.f90", source: driverF90 },
      { uri: "math_ops.f90", source: mathOpsF90 },
    ]);

    assert.equal(res.verified, false);
    const mathDiags = res.diagnosticsByFile.get("math_ops.f90") ?? [];
    assert.ok(
      mathDiags.some((d) => d.check.category === "math_domain" && d.check.verdict === "definite_bug"),
      `Expected SQRT domain bug via caller->callee inputBounds propagation, got: ${JSON.stringify(mathDiags)}`,
    );
  });

  test("combines verifyFortranSource and analyzeFortranMemoryAndContracts across files", () => {
    const safeKernelF90 = `
SUBROUTINE SAFE_SCALE(X, Y)
  IMPLICIT NONE
  REAL, INTENT(IN) :: X
  REAL, INTENT(OUT) :: Y
  Y = X * 2.0
END SUBROUTINE SAFE_SCALE
`;
    const badContractsF90 = `
SUBROUTINE CONTRACT_BUGS(A, B)
  IMPLICIT NONE
  REAL, INTENT(INOUT) :: A
  REAL, INTENT(OUT) :: B
  REAL, ALLOCATABLE :: BUF(:)
  BUF(1) = 1.0
  CALL SAFE_SCALE(A, A)
END SUBROUTINE CONTRACT_BUGS
`;

    const res = verifyFortranWorkspace([
      { uri: "bad_contracts.f90", source: badContractsF90 },
      { uri: "safe_kernel.f90", source: safeKernelF90 },
    ]);

    assert.equal(res.verified, false);
    assert.equal((res.diagnosticsByFile.get("safe_kernel.f90") ?? []).length, 0);

    const badDiags = res.diagnosticsByFile.get("bad_contracts.f90") ?? [];
    const categories = new Set(badDiags.map((d) => d.check.category));
    assert.ok(categories.has("use_after_free"), "Expected ALLOCATABLE use-before-allocate check");
    assert.ok(categories.has("alias_violation"), "Expected CALL aliasing check");
    assert.ok(categories.has("uninitialized_read"), "Expected unassigned INTENT(OUT) check");
  });
});
