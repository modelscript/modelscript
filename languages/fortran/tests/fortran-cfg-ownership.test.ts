// SPDX-License-Identifier: AGPL-3.0-or-later

import { CFGEdgeKind } from "@modelscript/runtime";
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import {
  analyzeFortranOwnershipAndBorrows,
  lowerFortranRoutineToCfg,
  verifyFortranCFGAndOwnership,
} from "../src/formal/fortran-cfg-lowerer.js";
import { validateFortran } from "../src/lsp.js";

describe("@modelscript/fortran CFG Lowering, Typestate & OwnershipBorrowAnalyzer", () => {
  test("lowers DO loops, IF/ELSE, ALLOCATE/DEALLOCATE, MOVE_ALLOC, POINTER => TARGET, and OPEN/CLOSE into GenericCFG", () => {
    const src = `
SUBROUTINE KERNEL(N, OUT_ARR)
  INTEGER, INTENT(IN) :: N
  REAL, ALLOCATABLE, INTENT(OUT) :: OUT_ARR(:)
  REAL, ALLOCATABLE :: WORK(:)
  REAL, TARGET :: VAL
  REAL, POINTER :: P
  INTEGER :: I, MASKED, SHIFTED

  OPEN(UNIT=10, FILE='log.txt', ACTION='WRITE')
  ALLOCATE(WORK(N))
  IF (N > 0) THEN
    DO I = 1, N
      WORK(I) = 1.0
    END DO
  ELSE
    WORK(1) = 0.0
  END IF
  MASKED = IAND(I, 7)
  SHIFTED = ISHFT(N, 2)
  P => VAL
  CALL MOVE_ALLOC(WORK, OUT_ARR)
  WRITE(10, *) MASKED
  CLOSE(10)
END SUBROUTINE KERNEL
`;

    const lowered = lowerFortranRoutineToCfg(src);
    const ops = new Set(Array.from(lowered.cfg.blocks.values()).flatMap((b) => b.instructions.map((inst) => inst.op)));

    assert.ok(ops.has("f_open"));
    assert.ok(ops.has("f_close"));
    assert.ok(ops.has("f_io"));
    assert.ok(ops.has("f_allocate"));
    assert.ok(ops.has("f_move_alloc"));
    assert.ok(ops.has("f_pointer_assign"));

    const loops = lowered.cfg.detectNaturalLoops();
    assert.ok(loops.length >= 1, "Expected natural loop from Fortran DO statement");
    assert.ok(lowered.cfg.edges.some((e) => e.kind === CFGEdgeKind.TrueBranch));
    assert.ok(lowered.cfg.edges.some((e) => e.kind === CFGEdgeKind.FalseBranch));

    const res = verifyFortranCFGAndOwnership(src, "KERNEL", { inputBounds: { N: [1, 10] } });
    assert.equal(
      res.ownership.violations.length,
      0,
      `Unexpected violations: ${JSON.stringify(res.ownership.violations)}`,
    );
    assert.equal(
      res.typestateViolations.length,
      0,
      `Unexpected typestate violations: ${JSON.stringify(res.typestateViolations)}`,
    );

    const exitId = Array.from(lowered.cfg.exitBlockIds)[0];
    assert.ok(exitId !== undefined);
    const exitState = res.summary.blockExitStates.get(exitId);
    assert.ok(exitState);
    assert.equal(exitState.knownBits.get("MASKED").toNumericalInterval(false).high, 7);
    assert.equal(exitState.knownBits.get("SHIFTED").isAlignedTo(4), true);
  });

  test("detects MOVE_ALLOC ownership transfer and use-after-move (OWNERSHIP_USE_AFTER_MOVE)", () => {
    const src = `
SUBROUTINE BAD_MOVE(N)
  INTEGER, INTENT(IN) :: N
  REAL, ALLOCATABLE :: A(:), B(:)
  ALLOCATE(A(N))
  CALL MOVE_ALLOC(A, B)
  A(1) = 3.14
  DEALLOCATE(B)
END SUBROUTINE BAD_MOVE
`;
    const ownership = analyzeFortranOwnershipAndBorrows(src);
    assert.ok(
      ownership.violations.some((v) => v.code === "OWNERSHIP_USE_AFTER_MOVE" && v.variable === "A"),
      `Expected OWNERSHIP_USE_AFTER_MOVE on 'A', got: ${JSON.stringify(ownership.violations)}`,
    );
  });

  test("detects INTENT(INOUT) argument aliasing (OWNERSHIP_MUT_ALIAS) while allowing INTENT(IN) sharing", () => {
    const src = `
MODULE ALIAS_MOD
CONTAINS
  SUBROUTINE MUT_SWAP(A, B)
    REAL, INTENT(INOUT) :: A, B
    REAL :: TMP
    TMP = A
    A = B
    B = TMP
  END SUBROUTINE MUT_SWAP

  SUBROUTINE READ_BOTH(A, B)
    REAL, INTENT(IN) :: A, B
    REAL :: S
    S = A + B
  END SUBROUTINE READ_BOTH

  SUBROUTINE CALLER(X)
    REAL, INTENT(INOUT), TARGET :: X
    REAL, POINTER :: P
    CALL READ_BOTH(X, X)
    CALL MUT_SWAP(X, X)
    P => X
    CALL MUT_SWAP(P, X)
  END SUBROUTINE CALLER
END MODULE ALIAS_MOD
`;
    const ownership = analyzeFortranOwnershipAndBorrows(src, "CALLER");
    const aliasViolations = ownership.violations.filter((v) => v.code === "OWNERSHIP_MUT_ALIAS");
    assert.equal(
      aliasViolations.length,
      2,
      `Expected 2 OWNERSHIP_MUT_ALIAS violations (direct X,X and pointer-alias P,X) and none for READ_BOTH, got: ${JSON.stringify(ownership.violations)}`,
    );
  });

  test("detects POINTER => local_target escape (OWNERSHIP_DANGLING_BORROW)", () => {
    const src = `
FUNCTION MAKE_DANGLING() RESULT(RES)
  REAL, POINTER :: RES
  REAL, TARGET :: LOCAL_VAL
  LOCAL_VAL = 5.0
  RES => LOCAL_VAL
  RETURN
END FUNCTION MAKE_DANGLING
`;
    const res = verifyFortranCFGAndOwnership(src);
    assert.ok(
      res.ownership.violations.some((v) => v.code === "OWNERSHIP_DANGLING_BORROW"),
      `Expected OWNERSHIP_DANGLING_BORROW, got: ${JSON.stringify(res.ownership.violations)}`,
    );
    assert.ok(
      res.summary.checks.some((c) => c.category === "stack_escape"),
      `Expected stack_escape check in FixpointSolver summary, got: ${JSON.stringify(res.summary.checks)}`,
    );
  });

  test("detects un-deallocated local ALLOCATABLEs (OWNERSHIP_LEAK) and unclosed/invalid OPEN units", () => {
    const src = `
SUBROUTINE LEAK_AND_IO(N)
  INTEGER, INTENT(IN) :: N
  REAL, ALLOCATABLE :: LEAKED(:)
  REAL :: X
  ALLOCATE(LEAKED(N))
  OPEN(UNIT=20, FILE='out.dat', ACTION='WRITE')
  READ(20, *) X
END SUBROUTINE LEAK_AND_IO
`;
    const res = verifyFortranCFGAndOwnership(src, undefined, { inputBounds: { N: [1, 8] } });
    assert.ok(
      res.ownership.violations.some((v) => v.code === "OWNERSHIP_LEAK" && v.variable === "LEAKED"),
      `Expected OWNERSHIP_LEAK on 'LEAKED', got: ${JSON.stringify(res.ownership.violations)}`,
    );
    assert.ok(
      res.typestateViolations.some((v) => v.message.includes("write-only") && v.resourceId === "unit:20"),
      `Expected FILE_PROTOCOL write-only read violation on unit:20, got: ${JSON.stringify(res.typestateViolations)}`,
    );
    assert.ok(
      res.typestateViolations.some((v) => v.message.includes("Leaked FILE *") && v.resourceId === "unit:20"),
      `Expected unclosed FILE_PROTOCOL leak on unit:20, got: ${JSON.stringify(res.typestateViolations)}`,
    );
    assert.ok(
      res.typestateViolations.some((v) => v.protocol === "HEAP_LEAK_PROTOCOL" && v.resourceId === "alloc:LEAKED"),
      `Expected HEAP_LEAK_PROTOCOL leak on alloc:LEAKED, got: ${JSON.stringify(res.typestateViolations)}`,
    );
  });

  test("validateFortran surfaces OWNERSHIP_USE_AFTER_MOVE (MOVE_ALLOC) and FILE_PROTOCOL unclosed OPEN unit violations in live LSP validation", () => {
    const src = `
SUBROUTINE LIVE_LSP_OWNERSHIP_AND_IO(N)
  IMPLICIT NONE
  INTEGER, INTENT(IN) :: N
  REAL, ALLOCATABLE :: SRC(:), DST(:)
  ALLOCATE(SRC(N))
  CALL MOVE_ALLOC(SRC, DST)
  SRC(1) = 42.0
  DEALLOCATE(DST)
  OPEN(UNIT=30, FILE='results.dat', ACTION='WRITE')
END SUBROUTINE LIVE_LSP_OWNERSHIP_AND_IO
`;
    const diags = validateFortran(src);
    const ownershipDiags = diags.filter((d) => d.source === "fortran-ownership");
    const typestateDiags = diags.filter((d) => d.source === "fortran-typestate");

    assert.ok(
      ownershipDiags.some((d) => d.code === "OWNERSHIP_USE_AFTER_MOVE" && d.message.includes("SRC")),
      `Expected OWNERSHIP_USE_AFTER_MOVE diagnostic for 'SRC', got: ${JSON.stringify(ownershipDiags)}`,
    );
    assert.ok(
      typestateDiags.some(
        (d) => d.code === "FILE_PROTOCOL" && d.message.includes("unit:30") && d.message.includes("Leaked FILE *"),
      ),
      `Expected FILE_PROTOCOL unclosed OPEN diagnostic for unit:30, got: ${JSON.stringify(typestateDiags)}`,
    );
    assert.equal(
      typestateDiags.filter((d) => d.code === "FILE_PROTOCOL" && d.message.includes("unit:30")).length,
      1,
      `Expected deduplicated FILE_PROTOCOL diagnostic for unit:30, got: ${JSON.stringify(typestateDiags)}`,
    );

    const noOwnership = validateFortran(src, null, { ownership: false });
    assert.equal(noOwnership.filter((d) => d.source === "fortran-ownership").length, 0);
    assert.ok(noOwnership.some((d) => d.source === "fortran-typestate" && d.code === "FILE_PROTOCOL"));

    const noTypestate = validateFortran(src, null, { typestate: false });
    assert.equal(noTypestate.filter((d) => d.source === "fortran-typestate").length, 0);
    assert.ok(noTypestate.some((d) => d.source === "fortran-ownership" && d.code === "OWNERSHIP_USE_AFTER_MOVE"));
  });
});
