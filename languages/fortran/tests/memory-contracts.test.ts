// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test, { describe } from "node:test";
import { analyzeFortranMemoryAndContracts } from "../src/formal/verifier.js";
import { validateFortran } from "../src/lsp.js";

describe("@modelscript/fortran MemoryStoreState & Contract Verification", () => {
  test("detects ALLOCATABLE use-before-allocate, use-after-deallocate, and double-deallocate", () => {
    const src = `
SUBROUTINE BAD_ALLOC(N)
  INTEGER, INTENT(IN) :: N
  REAL, ALLOCATABLE :: A(:)
  A(1) = 1.0
  ALLOCATE(A(N))
  DEALLOCATE(A)
  A(1) = 2.0
  DEALLOCATE(A)
END SUBROUTINE BAD_ALLOC
`;
    const checks = analyzeFortranMemoryAndContracts(src);
    assert.ok(checks.some((c) => c.category === "use_after_free" && c.description.includes("unallocated")));
    assert.ok(checks.some((c) => c.category === "use_after_free" && c.description.includes("deallocated")));
    assert.ok(checks.some((c) => c.category === "double_free"));
  });

  test("detects dummy-argument aliasing, implicit SAVE hazard, and unassigned INTENT(OUT)", () => {
    const src = `
SUBROUTINE HAZARDOUS(X, Y)
  REAL, INTENT(INOUT) :: X
  REAL, INTENT(OUT) :: Y
  REAL :: ACC = 0.0
  ACC = ACC + X
  CALL SWAP(X, X)
END SUBROUTINE HAZARDOUS
`;
    const checks = analyzeFortranMemoryAndContracts(src);
    assert.ok(checks.some((c) => c.category === "alias_violation"));
    assert.ok(checks.some((c) => c.description.includes("Implicit SAVE")));
    assert.ok(checks.some((c) => c.description.includes("INTENT(OUT)") && c.description.includes("'Y'")));
  });

  test("surfaces memory and contract checks as LSP diagnostics in validateFortran", () => {
    const src = `
SUBROUTINE BAD_LSP(N, X, Y)
  INTEGER, INTENT(IN) :: N
  REAL, INTENT(INOUT) :: X
  REAL, INTENT(OUT) :: Y
  REAL, ALLOCATABLE :: A(:)
  REAL :: ACC = 0.0
  A(1) = 1.0
  ALLOCATE(A(N))
  DEALLOCATE(A)
  A(1) = 2.0
  DEALLOCATE(A)
  ACC = ACC + X
  CALL SWAP(X, X)
END SUBROUTINE BAD_LSP
`;
    const diags = validateFortran(src);
    const verifierDiags = diags.filter((d) => d.source === "fortran-verifier");
    const codes = new Set(verifierDiags.map((d) => d.code));
    assert.ok(codes.has("F_VERIFY_USE_AFTER_FREE"), "Expected F_VERIFY_USE_AFTER_FREE diagnostic");
    assert.ok(codes.has("F_VERIFY_DOUBLE_FREE"), "Expected F_VERIFY_DOUBLE_FREE diagnostic");
    assert.ok(codes.has("F_VERIFY_ALIAS"), "Expected F_VERIFY_ALIAS diagnostic");
    assert.ok(codes.has("F_VERIFY_IMPLICIT_SAVE"), "Expected F_VERIFY_IMPLICIT_SAVE diagnostic");
    assert.ok(codes.has("F_VERIFY_INTENT_OUT"), "Expected F_VERIFY_INTENT_OUT diagnostic");
  });

  test("does not crash LSP validation on malformed Fortran buffers", () => {
    const malformed = "SUBROUTINE ((( ))) \n ALLOCATE(\n DEALLOCATE(\n CALL (,,\n";
    assert.doesNotThrow(() => {
      const diags = validateFortran(malformed);
      assert.ok(Array.isArray(diags));
    });
  });
});
