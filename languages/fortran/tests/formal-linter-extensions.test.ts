// SPDX-License-Identifier: AGPL-3.0-or-later

import { computeSourceFingerprint, getSharedVerificationProofCache } from "@modelscript/formal";
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import {
  extractFortranBindCRoutines,
  lintFortranSource,
  lintFortranWorkspace,
  validateFortran,
  verifyFortranCFGAndOwnership,
  verifyFortranLoopParallelSafety,
  verifyFortranShape,
  verifyFortranSource,
  type FormalFortranAnalysisFacts,
} from "../src/index.js";

describe("@modelscript/fortran Formal Linter & Verifier Extensions", () => {
  test("OPTIONAL_ARG_PROTOCOL catches unchecked use and absent-branch use while allowing PRESENT(x)-guarded use", () => {
    const uncheckedSrc = `
SUBROUTINE OPT_UNCHECKED(X, Y)
  IMPLICIT NONE
  REAL, INTENT(IN), OPTIONAL :: X
  REAL, INTENT(OUT) :: Y
  Y = X + 1.0
END SUBROUTINE OPT_UNCHECKED
`;
    const uncheckedRes = verifyFortranCFGAndOwnership(uncheckedSrc);
    assert.ok(
      uncheckedRes.typestateViolations.some(
        (v) => v.protocol === "OPTIONAL_ARG_PROTOCOL" && v.rule === "OPTIONAL_UNCHECKED_USE" && v.resourceId === "X",
      ),
      `Expected OPTIONAL_UNCHECKED_USE for X, got: ${JSON.stringify(uncheckedRes.typestateViolations)}`,
    );

    const uncheckedLsp = validateFortran(uncheckedSrc);
    assert.ok(
      uncheckedLsp.some((d) => d.code === "F_VERIFY_OPTIONAL_UNCHECKED" && d.source === "fortran-typestate"),
      `Expected F_VERIFY_OPTIONAL_UNCHECKED in LSP, got: ${JSON.stringify(uncheckedLsp)}`,
    );

    const absentSrc = `
SUBROUTINE OPT_ABSENT(X, Y)
  IMPLICIT NONE
  REAL, INTENT(IN), OPTIONAL :: X
  REAL, INTENT(OUT) :: Y
  IF (PRESENT(X)) THEN
    Y = X * 2.0
  ELSE
    Y = X + 3.0
  END IF
END SUBROUTINE OPT_ABSENT
`;
    const absentRes = verifyFortranCFGAndOwnership(absentSrc);
    assert.ok(
      absentRes.typestateViolations.some(
        (v) => v.protocol === "OPTIONAL_ARG_PROTOCOL" && v.rule === "OPTIONAL_ABSENT_USE" && v.resourceId === "X",
      ),
      `Expected OPTIONAL_ABSENT_USE in ELSE branch, got: ${JSON.stringify(absentRes.typestateViolations)}`,
    );
    const absentLsp = validateFortran(absentSrc);
    assert.ok(
      absentLsp.some((d) => d.code === "F_VERIFY_OPTIONAL_ABSENT" && d.source === "fortran-typestate"),
      `Expected F_VERIFY_OPTIONAL_ABSENT in LSP, got: ${JSON.stringify(absentLsp)}`,
    );

    const guardedSrc = `
SUBROUTINE OPT_SAFE(X, Y)
  IMPLICIT NONE
  REAL, INTENT(IN), OPTIONAL :: X
  REAL, INTENT(OUT) :: Y
  IF (PRESENT(X)) THEN
    Y = X * 2.0
  ELSE
    Y = 0.0
  END IF
END SUBROUTINE OPT_SAFE
`;
    const guardedRes = verifyFortranCFGAndOwnership(guardedSrc);
    assert.equal(
      guardedRes.typestateViolations.filter((v) => v.protocol === "OPTIONAL_ARG_PROTOCOL").length,
      0,
      `Expected zero OPTIONAL_ARG_PROTOCOL violations when guarded, got: ${JSON.stringify(guardedRes.typestateViolations)}`,
    );
  });

  test("ALLOCATABLE_PROTOCOL catches unallocated access and double deallocate while handling ALLOCATED(a) & MOVE_ALLOC", () => {
    const unallocSrc = `
SUBROUTINE ALLOC_BUG(N)
  IMPLICIT NONE
  INTEGER, INTENT(IN) :: N
  REAL, ALLOCATABLE :: A(:)
  A(1) = 1.0
  DEALLOCATE(A)
END SUBROUTINE ALLOC_BUG
`;
    const unallocRes = verifyFortranCFGAndOwnership(unallocSrc);
    assert.ok(
      unallocRes.typestateViolations.some(
        (v) =>
          v.protocol === "ALLOCATABLE_PROTOCOL" && v.rule === "ALLOCATABLE_UNALLOCATED_ACCESS" && v.resourceId === "A",
      ),
      `Expected ALLOCATABLE_UNALLOCATED_ACCESS for A, got: ${JSON.stringify(unallocRes.typestateViolations)}`,
    );

    const doubleDeallocSrc = `
SUBROUTINE DOUBLE_DEALLOC(N)
  IMPLICIT NONE
  INTEGER, INTENT(IN) :: N
  REAL, ALLOCATABLE :: A(:)
  ALLOCATE(A(N))
  A(1) = 2.0
  DEALLOCATE(A)
  DEALLOCATE(A)
END SUBROUTINE DOUBLE_DEALLOC
`;
    const dblRes = verifyFortranCFGAndOwnership(doubleDeallocSrc);
    assert.ok(
      dblRes.typestateViolations.some(
        (v) =>
          v.protocol === "ALLOCATABLE_PROTOCOL" && v.rule === "ALLOCATABLE_DOUBLE_DEALLOCATE" && v.resourceId === "A",
      ),
      `Expected ALLOCATABLE_DOUBLE_DEALLOCATE for A, got: ${JSON.stringify(dblRes.typestateViolations)}`,
    );

    const dblLsp = validateFortran(doubleDeallocSrc);
    assert.ok(
      dblLsp.some((d) => d.code === "F_VERIFY_ALLOCATABLE_DOUBLE_DEALLOCATE" && d.source === "fortran-typestate"),
      `Expected F_VERIFY_ALLOCATABLE_DOUBLE_DEALLOCATE in LSP, got: ${JSON.stringify(dblLsp)}`,
    );

    const safeAllocSrc = `
SUBROUTINE SAFE_ALLOC(N)
  IMPLICIT NONE
  INTEGER, INTENT(IN) :: N
  REAL, ALLOCATABLE :: A(:), B(:)
  IF (.NOT. ALLOCATED(A)) THEN
    ALLOCATE(A(N))
  END IF
  IF (ALLOCATED(A)) THEN
    A(1) = 1.0
  END IF
  CALL MOVE_ALLOC(A, B)
  B(1) = 2.0
  IF (ALLOCATED(B)) THEN
    DEALLOCATE(B)
  END IF
END SUBROUTINE SAFE_ALLOC
`;
    const safeRes = verifyFortranCFGAndOwnership(safeAllocSrc);
    assert.equal(
      safeRes.typestateViolations.filter((v) => v.protocol === "ALLOCATABLE_PROTOCOL").length,
      0,
      `Expected zero ALLOCATABLE_PROTOCOL violations on guarded lifecycle, got: ${JSON.stringify(safeRes.typestateViolations)}`,
    );
  });

  test("verifyFortranLoopParallelSafety detects loop-carried races in DO CONCURRENT and !$OMP PARALLEL DO and proves strided/disjoint/REDUCTION loops safe", () => {
    const doConcurrentRace = `
SUBROUTINE CONCURRENT_RACE(N, A)
  IMPLICIT NONE
  INTEGER, INTENT(IN) :: N
  REAL, INTENT(INOUT) :: A(100)
  INTEGER :: I
  DO CONCURRENT (I = 1:99)
    A(I + 1) = A(I) * 2.0
  END DO
END SUBROUTINE CONCURRENT_RACE
`;
    const raceReport = verifyFortranLoopParallelSafety(doConcurrentRace);
    assert.ok(raceReport.parallelLoopsAnalyzed >= 1);
    assert.equal(raceReport.isCertifiedSafe, false);
    assert.ok(
      raceReport.diagnostics.some(
        (d) =>
          d.code === "F_VERIFY_LOOP_RACE" &&
          d.arrayName === "A" &&
          d.loopKind === "do_concurrent" &&
          d.witness !== undefined &&
          d.witness.i !== d.witness.j,
      ),
      `Expected F_VERIFY_LOOP_RACE with distinct (i, j) witness, got: ${JSON.stringify(raceReport.diagnostics)}`,
    );

    const lspRace = validateFortran(doConcurrentRace);
    const raceDiag = lspRace.find((d) => d.code === "F_VERIFY_LOOP_RACE");
    assert.ok(raceDiag, `Expected F_VERIFY_LOOP_RACE in LSP, got: ${JSON.stringify(lspRace)}`);
    assert.ok(
      raceDiag.relatedInformation && raceDiag.relatedInformation.length > 0,
      "Expected relatedInformation on F_VERIFY_LOOP_RACE LSP diagnostic",
    );

    const ompRace = `
SUBROUTINE OMP_RACE(B)
  IMPLICIT NONE
  REAL, INTENT(INOUT) :: B(100)
  INTEGER :: I
  !$OMP PARALLEL DO
  DO I = 2, 100
    B(I) = B(I - 1) + 1.0
  END DO
  !$OMP END PARALLEL DO
END SUBROUTINE OMP_RACE
`;
    const ompReport = verifyFortranLoopParallelSafety(ompRace);
    assert.equal(ompReport.isCertifiedSafe, false);
    assert.ok(
      ompReport.diagnostics.some((d) => d.code === "F_VERIFY_LOOP_RACE" && d.loopKind === "omp_parallel_do"),
      `Expected OMP F_VERIFY_LOOP_RACE, got: ${JSON.stringify(ompReport.diagnostics)}`,
    );

    const disjointStrided = `
SUBROUTINE DISJOINT_AND_REDUCTION(A, TOTAL)
  IMPLICIT NONE
  REAL, INTENT(INOUT) :: A(200)
  REAL, INTENT(OUT) :: TOTAL
  REAL :: TMP
  INTEGER :: I
  DO CONCURRENT (I = 1:99)
    A(2*I) = A(2*I - 1) + 1.0
  END DO
  TOTAL = 0.0
  !$OMP PARALLEL DO PRIVATE(TMP) REDUCTION(+:TOTAL)
  DO I = 1, 100
    TMP = A(I) * 0.5
    A(I) = A(I) + 1.0
    TOTAL = TOTAL + TMP
  END DO
  !$OMP END PARALLEL DO
END SUBROUTINE DISJOINT_AND_REDUCTION
`;
    const safeReport = verifyFortranLoopParallelSafety(disjointStrided);
    assert.equal(
      safeReport.diagnostics.length,
      0,
      `Expected strided disjoint & PRIVATE/REDUCTION loops to be race-free, got: ${JSON.stringify(safeReport.diagnostics)}`,
    );
    assert.equal(safeReport.isCertifiedSafe, true);
  });

  test("KnownBitsDomain flags tautological/unsatisfiable IAND bitmask comparisons", () => {
    const src = `
SUBROUTINE BITMASK_CHECK(FLAGS, OUTV)
  IMPLICIT NONE
  INTEGER, INTENT(IN) :: FLAGS
  INTEGER, INTENT(OUT) :: OUTV
  OUTV = 0
  IF (IAND(FLAGS, 4) == 8) THEN
    OUTV = 1
  END IF
  IF (IAND(FLAGS, 12) == 4) THEN
    OUTV = OUTV + 2
  END IF
END SUBROUTINE BITMASK_CHECK
`;
    const cfgRes = verifyFortranCFGAndOwnership(src);
    assert.equal(
      cfgRes.bitmaskChecks.length,
      1,
      `Expected exactly 1 tautological bitmask finding, got: ${JSON.stringify(cfgRes.bitmaskChecks)}`,
    );
    assert.equal(cfgRes.bitmaskChecks[0]!.code, "F_VERIFY_TAUTOLOGICAL_BITMASK");

    const lspDiags = validateFortran(src);
    assert.ok(
      lspDiags.some((d) => d.code === "F_VERIFY_TAUTOLOGICAL_BITMASK"),
      `Expected F_VERIFY_TAUTOLOGICAL_BITMASK in validateFortran, got: ${JSON.stringify(lspDiags)}`,
    );
  });

  test("FloatErrorDomain detects REAL*4 accumulation drift and NaN propagation", () => {
    const float32DriftSrc = `
SUBROUTINE ACCUM_F32(STEP_VAL, SUM_OUT)
  IMPLICIT NONE
  REAL(4), INTENT(IN) :: STEP_VAL
  REAL(4), INTENT(OUT) :: SUM_OUT
  REAL(4) :: ACC
  INTEGER :: K
  ACC = 100000.0
  DO K = 1, 500
    ACC = ACC + 0.0001
  END DO
  SUM_OUT = ACC + STEP_VAL - ACC
END SUBROUTINE ACCUM_F32
`;
    const driftReport = verifyFortranSource(float32DriftSrc, {
      inputBounds: { STEP_VAL: [0.0001, 0.0005] },
      precisionLossRelThreshold: 1e-4,
    });
    assert.ok(
      driftReport.floatErrorFindings?.some((f) => f.code === "F_VERIFY_FLOAT_PRECISION"),
      `Expected F_VERIFY_FLOAT_PRECISION on REAL(4) drift/cancellation, got: ${JSON.stringify(driftReport.floatErrorFindings)}`,
    );

    const nanSrc = `
SUBROUTINE NAN_PROP(X, Y)
  IMPLICIT NONE
  REAL(8), INTENT(IN) :: X
  REAL(8), INTENT(OUT) :: Y
  REAL(8) :: R
  R = SQRT(-1.0D0)
  Y = R + X
END SUBROUTINE NAN_PROP
`;
    const nanReport = verifyFortranSource(nanSrc);
    assert.ok(
      nanReport.floatErrorFindings?.some((f) => f.code === "F_VERIFY_NAN_INF" && f.canBeNaN),
      `Expected F_VERIFY_NAN_INF with canBeNaN, got: ${JSON.stringify(nanReport.floatErrorFindings)}`,
    );
    const nanLsp = validateFortran(nanSrc);
    assert.ok(
      nanLsp.some((d) => d.code === "F_VERIFY_NAN_INF"),
      `Expected F_VERIFY_NAN_INF in LSP diagnostics, got: ${JSON.stringify(nanLsp)}`,
    );
  });

  test("Symbolic ALLOCATE(a(n)) proves 1..n loop safe while catching a(i+1) and a(0) out of bounds", () => {
    const safeAllocLoop = `
SUBROUTINE ALLOC_SAFE(N)
  IMPLICIT NONE
  INTEGER, INTENT(IN) :: N
  REAL, ALLOCATABLE :: A(:)
  INTEGER :: I
  ALLOCATE(A(N))
  DO I = 1, N
    A(I) = REAL(I)
  END DO
  DEALLOCATE(A)
END SUBROUTINE ALLOC_SAFE
`;
    const safeReport = verifyFortranSource(safeAllocLoop, { inputBounds: { N: [1, 100] } });
    assert.equal(safeReport.definiteBugCount, 0, `Unexpected definite bugs: ${JSON.stringify(safeReport.checks)}`);
    assert.equal(safeReport.potentialBugCount, 0, `Unexpected potential bugs: ${JSON.stringify(safeReport.checks)}`);
    assert.equal(safeReport.isCertifiedSafe, true);
    assert.ok(
      safeReport.checks.some((c) => c.category === "array_out_of_bounds" && c.verdict === "proven_safe"),
      "Expected array_out_of_bounds check to be proven_safe",
    );

    const oobAllocLoop = `
SUBROUTINE ALLOC_OOB(N)
  IMPLICIT NONE
  INTEGER, INTENT(IN) :: N
  REAL, ALLOCATABLE :: A(:)
  INTEGER :: I
  ALLOCATE(A(N))
  DO I = 1, N
    A(I + 1) = 1.0
  END DO
  A(0) = 0.0
  DEALLOCATE(A)
END SUBROUTINE ALLOC_OOB
`;
    const oobReport = verifyFortranSource(oobAllocLoop, { inputBounds: { N: [1, 100] } });
    assert.equal(oobReport.isCertifiedSafe, false);
    assert.ok(
      oobReport.checks.filter(
        (c) => c.category === "array_out_of_bounds" && (c.verdict === "definite_bug" || c.verdict === "potential_bug"),
      ).length >= 2,
      `Expected >= 2 OOB bugs for A(I+1) and A(0), got: ${JSON.stringify(oobReport.checks)}`,
    );
  });

  test("!@ unit(...) annotations detect dimensional mismatches and accept dimensionally consistent equations", () => {
    const mismatchSrc = `
SUBROUTINE KINEMATICS_BAD(V, T, X)
  IMPLICIT NONE
  !@ unit(v) = m/s
  !@ unit(t) = s
  !@ unit(x) = m
  REAL(8), INTENT(IN) :: V, T
  REAL(8), INTENT(OUT) :: X
  X = V * T + T
END SUBROUTINE KINEMATICS_BAD
`;
    const badReport = verifyFortranSource(mismatchSrc);
    assert.ok(
      badReport.unitFindings?.some((f) => f.code === "F_VERIFY_UNIT_MISMATCH"),
      `Expected F_VERIFY_UNIT_MISMATCH, got: ${JSON.stringify(badReport.unitFindings)}`,
    );
    const badLsp = validateFortran(mismatchSrc);
    assert.ok(
      badLsp.some((d) => d.code === "F_VERIFY_UNIT_MISMATCH"),
      `Expected F_VERIFY_UNIT_MISMATCH in LSP, got: ${JSON.stringify(badLsp)}`,
    );

    const cleanSrc = `
SUBROUTINE KINEMATICS_OK(V, T, X)
  IMPLICIT NONE
  !@ unit(v) = m/s
  !@ unit(t) = s
  !@ unit(x) = m
  REAL(8), INTENT(IN) :: V, T
  REAL(8), INTENT(OUT) :: X
  X = V * T
END SUBROUTINE KINEMATICS_OK
`;
    const okReport = verifyFortranSource(cleanSrc);
    assert.equal(okReport.unitFindings?.length ?? 0, 0);
  });

  test("AI-guided false-positive suppression eliminates M4071/M4091 on converged CFG paths and emits M4074 & symbolic M4094", () => {
    const branchInitSrc = `
SUBROUTINE BRANCH_INIT_AND_OUT(C, RES, Y)
  IMPLICIT NONE
  REAL(8), INTENT(IN) :: C
  REAL(8), INTENT(OUT) :: RES
  REAL(8), INTENT(OUT) :: Y
  REAL(8) :: TMP
  IF (C > 0.0D0) THEN
    TMP = 1.0D0
    RES = 10.0D0
  ELSE
    TMP = 2.0D0
    RES = 20.0D0
  END IF
  Y = TMP
END SUBROUTINE BRANCH_INIT_AND_OUT
`;
    // Without formalFacts, lexical M4071 or M4091 suppression test via formalFacts
    const cfg = verifyFortranCFGAndOwnership(branchInitSrc);
    assert.ok(cfg.definitelyInitialized.has("TMP"));
    assert.ok(cfg.definitelyAssignedOut.has("RES"));

    const facts: FormalFortranAnalysisFacts = {
      definitelyInitialized: new Set(["TMP"]),
      definitelyAssignedOut: new Set(["RES"]),
      unreachableLines: new Set([10]),
      symbolicArrayShapes: new Map([
        ["A", ["1:N"]],
        ["B", ["1:N+1"]],
      ]),
    };

    const suppressed = lintFortranSource(branchInitSrc, { formalFacts: facts });
    assert.equal(
      suppressed.filter((d) => d.id === "M4071" || d.id === "M4091").length,
      0,
      `Expected M4071 and M4091 to be suppressed with formalFacts, got: ${JSON.stringify(suppressed)}`,
    );

    const lspSuppressed = validateFortran(branchInitSrc);
    assert.equal(
      lspSuppressed.filter((d) => d.code === "M4071" || d.code === "M4091").length,
      0,
      `Expected validateFortran to pass converged formalFacts and suppress M4071/M4091, got: ${JSON.stringify(lspSuppressed)}`,
    );

    // Dead branch + symbolic shape mismatch
    const deadAndShapeSrc = `
SUBROUTINE DEAD_AND_SHAPE(N)
  IMPLICIT NONE
  INTEGER, INTENT(IN) :: N
  REAL(8), ALLOCATABLE :: A(:), B(:)
  INTEGER :: K, I
  ALLOCATE(A(N), B(N + 1))
  K = 5
  IF (K < 0) THEN
    K = 99
  END IF
  DO I = 10, 1
    K = K + I
  END DO
  A = B
  DEALLOCATE(A, B)
END SUBROUTINE DEAD_AND_SHAPE
`;
    const cfgDead = verifyFortranCFGAndOwnership(deadAndShapeSrc);
    assert.ok(
      cfgDead.unreachableLines.has(10) && cfgDead.unreachableLines.has(13),
      `Expected unreachableLines to capture lines 10 and 13, got: ${JSON.stringify([...cfgDead.unreachableLines])}`,
    );

    const lspDeadAndShape = validateFortran(deadAndShapeSrc);
    assert.ok(
      lspDeadAndShape.some((d) => d.code === "M4074"),
      `Expected M4074 for unreachable branch / zero-trip loop, got: ${JSON.stringify(lspDeadAndShape)}`,
    );
    assert.ok(
      lspDeadAndShape.some((d) => d.code === "M4094"),
      `Expected M4094 for symbolic ALLOCATE A(N) vs B(N+1) mismatch, got: ${JSON.stringify(lspDeadAndShape)}`,
    );
  });

  test("validateFortran attaches CEGAR counterexample/invariant relatedInformation on loop alarms", () => {
    const bugLoopSrc = `
SUBROUTINE LOOP_BUG(N, Y)
  IMPLICIT NONE
  INTEGER, INTENT(IN) :: N
  INTEGER, INTENT(OUT) :: Y
  INTEGER :: I, X
  X = 5
  DO I = 1, 10
    X = X - 1
  END DO
  Y = 100 / X
END SUBROUTINE LOOP_BUG
`;
    const diags = validateFortran(bugLoopSrc);
    const formalBug = diags.find(
      (d) => d.source === "fortran-verifier" && d.relatedInformation && d.relatedInformation.length > 0,
    );
    assert.ok(
      formalBug,
      `Expected LSP diagnostic with CEGAR/witness relatedInformation, got: ${JSON.stringify(diags)}`,
    );
  });

  test("lintFortranWorkspace supports { formalVerification: true } for cross-file diagnostics while preserving rootUri signature", () => {
    const workspace = {
      "file:///math_mod.f90": `
FUNCTION SAFE_DENOM(X) RESULT(R)
  IMPLICIT NONE
  REAL(8), INTENT(IN) :: X
  REAL(8) :: R
  R = X - X
END FUNCTION SAFE_DENOM
`,
      "file:///main.f90": `
SUBROUTINE CALLER(A, Y)
  IMPLICIT NONE
  REAL(8), INTENT(IN) :: A
  REAL(8), INTENT(OUT) :: Y
  REAL(8) :: D, SAFE_DENOM
  EXTERNAL :: SAFE_DENOM
  D = SAFE_DENOM(A)
  Y = 10.0D0 / D
END SUBROUTINE CALLER
`,
    };

    const legacyDiags = lintFortranWorkspace(workspace, "file:///main.f90");
    assert.equal(legacyDiags.filter((d) => d.code === "M4085").length, 0);

    const formalDiags = lintFortranWorkspace(workspace, { formalVerification: true });
    assert.ok(
      formalDiags.some((d) => d.code === "M4085" && d.uri === "file:///main.f90"),
      `Expected cross-file M4085 diagnostic on file:///main.f90, got: ${JSON.stringify(formalDiags)}`,
    );
  });

  test("ShapeDomain (verifyFortranShape & validateFortran): detects null deref, cycle, leak, and proves ASSOCIATED(p) traversal safe", () => {
    const nullDerefSrc = `
MODULE LIST_MOD
  IMPLICIT NONE
  TYPE :: NODE
    INTEGER :: VAL
    TYPE(NODE), POINTER :: NEXT => NULL()
  END TYPE NODE
CONTAINS
  SUBROUTINE UNGUARDED_DEREF(P)
    TYPE(NODE), POINTER :: P
    P%VAL = 10
  END SUBROUTINE UNGUARDED_DEREF
END MODULE LIST_MOD
`;
    const nullRes = verifyFortranShape(nullDerefSrc);
    assert.equal(nullRes.verified, false);
    assert.ok(
      nullRes.diagnostics.some((d) => d.code === "F_VERIFY_SHAPE_NULL_DEREF"),
      `Expected F_VERIFY_SHAPE_NULL_DEREF, got: ${JSON.stringify(nullRes.diagnostics)}`,
    );

    const lspNull = validateFortran(nullDerefSrc);
    assert.ok(
      lspNull.some((d) => d.code === "F_VERIFY_SHAPE_NULL_DEREF" && d.source === "fortran-shape"),
      `Expected F_VERIFY_SHAPE_NULL_DEREF in validateFortran, got: ${JSON.stringify(lspNull)}`,
    );
    const lspShapeOff = validateFortran(nullDerefSrc, null, { shape: false });
    assert.equal(lspShapeOff.filter((d) => d.source === "fortran-shape").length, 0);

    const cycleSrc = `
MODULE CYCLE_MOD
  IMPLICIT NONE
  TYPE :: NODE
    INTEGER :: VAL
    TYPE(NODE), POINTER :: NEXT => NULL()
  END TYPE NODE
CONTAINS
  SUBROUTINE MAKE_CYCLE()
    TYPE(NODE), POINTER :: P
    ALLOCATE(P)
    P%NEXT => P
    DEALLOCATE(P)
  END SUBROUTINE MAKE_CYCLE
END MODULE CYCLE_MOD
`;
    const cycleRes = verifyFortranShape(cycleSrc);
    assert.ok(
      cycleRes.diagnostics.some((d) => d.code === "F_VERIFY_SHAPE_CYCLE"),
      `Expected F_VERIFY_SHAPE_CYCLE, got: ${JSON.stringify(cycleRes.diagnostics)}`,
    );

    const leakSrc = `
MODULE LEAK_MOD
  IMPLICIT NONE
  TYPE :: NODE
    INTEGER :: VAL
    TYPE(NODE), POINTER :: NEXT => NULL()
  END TYPE NODE
CONTAINS
  SUBROUTINE OVERWRITE_AND_SCOPE_LEAK()
    TYPE(NODE), POINTER :: A, B
    ALLOCATE(A)
    NULLIFY(A)
    ALLOCATE(B)
    B%VAL = 1
  END SUBROUTINE OVERWRITE_AND_SCOPE_LEAK
END MODULE LEAK_MOD
`;
    const leakRes = verifyFortranShape(leakSrc);
    assert.ok(
      leakRes.diagnostics.filter((d) => d.code === "F_VERIFY_SHAPE_LEAK").length >= 2,
      `Expected >= 2 F_VERIFY_SHAPE_LEAK diagnostics, got: ${JSON.stringify(leakRes.diagnostics)}`,
    );

    const cleanSrc = `
MODULE CLEAN_LIST_MOD
  IMPLICIT NONE
  TYPE :: NODE
    INTEGER :: VAL
    TYPE(NODE), POINTER :: NEXT => NULL()
  END TYPE NODE
CONTAINS
  SUBROUTINE TRAVERSE_SAFE(HEAD, OUT_P)
    TYPE(NODE), POINTER :: HEAD
    TYPE(NODE), POINTER, INTENT(OUT) :: OUT_P
    TYPE(NODE), POINTER :: CUR, NEW_N
    CUR => HEAD
    DO WHILE (ASSOCIATED(CUR))
      CUR%VAL = CUR%VAL + 1
      CUR => CUR%NEXT
    END DO
    ALLOCATE(NEW_N)
    IF (ASSOCIATED(NEW_N)) THEN
      NEW_N%VAL = 42
    END IF
    OUT_P => NEW_N
  END SUBROUTINE TRAVERSE_SAFE
END MODULE CLEAN_LIST_MOD
`;
    const cleanRes = verifyFortranShape(cleanSrc);
    assert.equal(
      cleanRes.diagnostics.length,
      0,
      `Expected 0 shape diagnostics on ASSOCIATED-guarded traversal & escaped OUT_P, got: ${JSON.stringify(cleanRes.diagnostics)}`,
    );
    assert.equal(cleanRes.verified, true);
  });

  test("verifyFortranLoopParallelSafety handles multi-dimensional DO CONCURRENT and nested !$OMP PARALLEL DO via analyzeMultiDimAffineDependence", () => {
    const conc2DRace = `
SUBROUTINE CONCURRENT_2D_RACE(A)
  IMPLICIT NONE
  REAL, INTENT(INOUT) :: A(10, 8)
  INTEGER :: I, J
  DO CONCURRENT (I = 1:10, J = 1:8)
    A(I, J) = A(I - 1, J) + 1.0
  END DO
END SUBROUTINE CONCURRENT_2D_RACE
`;
    const concRaceReport = verifyFortranLoopParallelSafety(conc2DRace);
    assert.equal(concRaceReport.isCertifiedSafe, false);
    assert.ok(
      concRaceReport.diagnostics.some(
        (d) =>
          d.code === "F_VERIFY_LOOP_RACE" &&
          d.arrayName === "A" &&
          d.loopKind === "do_concurrent" &&
          d.witness !== undefined &&
          d.witness.i !== d.witness.j,
      ),
      `Expected 2D DO CONCURRENT race with witness, got: ${JSON.stringify(concRaceReport.diagnostics)}`,
    );

    const ompNestedRace = `
SUBROUTINE OMP_NESTED_RACE(B)
  IMPLICIT NONE
  REAL, INTENT(INOUT) :: B(10, 8)
  INTEGER :: I, J
  !$OMP PARALLEL DO
  DO I = 2, 10
    DO J = 1, 8
      B(I, J) = B(I - 1, J) * 0.5
    END DO
  END DO
  !$OMP END PARALLEL DO
END SUBROUTINE OMP_NESTED_RACE
`;
    const ompRaceReport = verifyFortranLoopParallelSafety(ompNestedRace);
    assert.equal(ompRaceReport.isCertifiedSafe, false);
    assert.ok(
      ompRaceReport.diagnostics.some(
        (d) => d.code === "F_VERIFY_LOOP_RACE" && d.loopKind === "omp_parallel_do" && d.witness !== undefined,
      ),
      `Expected nested OMP F_VERIFY_LOOP_RACE, got: ${JSON.stringify(ompRaceReport.diagnostics)}`,
    );

    const safe2DLoops = `
SUBROUTINE SAFE_2D_LOOPS(A, B, C)
  IMPLICIT NONE
  REAL, INTENT(INOUT) :: A(20, 8), B(10, 8), C(10, 8)
  INTEGER :: I, J
  DO CONCURRENT (I = 1:10, J = 1:8)
    A(2 * I, J) = A(2 * I + 1, J) + 1.0
    B(I, J) = B(I, J) * 2.0
  END DO
  !$OMP PARALLEL DO
  DO I = 1, 10
    DO J = 2, 8
      C(I, J) = C(I, J - 1) + 1.0
    END DO
  END DO
  !$OMP END PARALLEL DO
END SUBROUTINE SAFE_2D_LOOPS
`;
    const safeReport = verifyFortranLoopParallelSafety(safe2DLoops);
    assert.equal(
      safeReport.diagnostics.length,
      0,
      `Expected 2D strided/disjoint, 2D loop-independent, and row-private inner DO loops to be race-free, got: ${JSON.stringify(safeReport.diagnostics)}`,
    );
    assert.equal(safeReport.isCertifiedSafe, true);
  });

  test("extractFortranBindCRoutines extracts BIND(C) & BIND(C, NAME=...) subroutines and functions with VALUE, ISO_C_BINDING types, and rank", () => {
    const bindCSrc = `
MODULE FFI_MOD
  USE ISO_C_BINDING
  IMPLICIT NONE

  INTERFACE
    FUNCTION c_callback(ctx, n) RESULT(rc) BIND(C, NAME="ext_C_Callback")
      IMPORT :: C_PTR, C_INT
      TYPE(C_PTR), VALUE :: ctx
      INTEGER(C_INT), VALUE :: n
      INTEGER(C_INT) :: rc
    END FUNCTION c_callback
  END INTERFACE

CONTAINS

  SUBROUTINE daxpy_2d(m, n, alpha, mat, msg, flag) BIND(C, NAME="c_daxpy_2d")
    INTEGER(C_INT), VALUE :: m, n
    REAL(C_DOUBLE), VALUE :: alpha
    REAL(C_DOUBLE), DIMENSION(:,:) :: mat
    CHARACTER(LEN=1, KIND=C_CHAR) :: msg(*)
    LOGICAL(C_BOOL), INTENT(OUT) :: flag
    flag = .TRUE._C_BOOL
  END SUBROUTINE daxpy_2d

  REAL(C_FLOAT) FUNCTION DefaultNamedFn(x, arr) BIND(C)
    REAL(C_FLOAT), VALUE :: x
    REAL(C_FLOAT) :: arr(4, 4)
    DefaultNamedFn = x + arr(1, 1)
  END FUNCTION DefaultNamedFn

END MODULE FFI_MOD
`;
    const specs = extractFortranBindCRoutines(bindCSrc, "file:///ffi_mod.f90");
    assert.equal(specs.length, 3, `Expected 3 BIND(C) routines, got: ${JSON.stringify(specs)}`);

    const cb = specs.find((s) => s.fortranName === "c_callback");
    assert.ok(cb);
    assert.equal(cb.bindCName, "ext_C_Callback");
    assert.equal(cb.isFunction, true);
    assert.equal(cb.returnType, "INTEGER(C_INT)");
    assert.equal(cb.uri, "file:///ffi_mod.f90");
    assert.deepEqual(cb.params, [
      { name: "ctx", fortranType: "TYPE(C_PTR)", isValue: true },
      { name: "n", fortranType: "INTEGER(C_INT)", isValue: true },
    ]);

    const daxpy = specs.find((s) => s.fortranName === "daxpy_2d");
    assert.ok(daxpy);
    assert.equal(daxpy.bindCName, "c_daxpy_2d");
    assert.equal(daxpy.isFunction, false);
    assert.equal(daxpy.params.length, 6);
    assert.equal(daxpy.params[0]!.isValue, true);
    assert.equal(daxpy.params[0]!.fortranType, "INTEGER(C_INT)");
    assert.equal(daxpy.params[2]!.fortranType, "REAL(C_DOUBLE)");
    assert.equal(daxpy.params[2]!.isValue, true);
    assert.equal(daxpy.params[3]!.rank, 2);
    assert.equal(daxpy.params[4]!.charLen, 1);
    assert.equal(daxpy.params[4]!.rank, 1);
    assert.equal(daxpy.params[5]!.fortranType, "LOGICAL(C_BOOL)");

    const defFn = specs.find((s) => s.fortranName === "DefaultNamedFn");
    assert.ok(defFn);
    assert.equal(defFn.bindCName, "defaultnamedfn");
    assert.equal(defFn.isFunction, true);
    assert.equal(defFn.returnType, "REAL(C_FLOAT)");
    assert.equal(defFn.params[0]!.isValue, true);
    assert.equal(defFn.params[1]!.rank, 2);
  });

  test("lintFortranWorkspace({ tier: 'formal' }) runs cross-file formal checks + AI suppression, and verifyFortranSource caches proofs", () => {
    const workspace = {
      "file:///math_mod.f90": `
FUNCTION ZERO_DENOM(X) RESULT(R)
  IMPLICIT NONE
  REAL(8), INTENT(IN) :: X
  REAL(8) :: R
  R = X - X
END FUNCTION ZERO_DENOM
`,
      "file:///main.f90": `
SUBROUTINE CALLER_AND_BRANCH(C, A, RES, Y)
  IMPLICIT NONE
  REAL(8), INTENT(IN) :: C, A
  REAL(8), INTENT(OUT) :: RES, Y
  REAL(8) :: TMP, D, ZERO_DENOM
  EXTERNAL :: ZERO_DENOM
  IF (C > 0.0D0) THEN
    TMP = 1.0D0
    RES = 10.0D0
  ELSE
    TMP = 2.0D0
    RES = 20.0D0
  END IF
  D = ZERO_DENOM(A)
  Y = TMP / D
END SUBROUTINE CALLER_AND_BRANCH
`,
    };

    const formalTierDiags = lintFortranWorkspace(workspace, { tier: "formal" });
    assert.ok(
      formalTierDiags.some((d) => d.code === "M4085" && d.uri === "file:///main.f90"),
      `Expected cross-file M4085 under tier:'formal', got: ${JSON.stringify(formalTierDiags)}`,
    );
    assert.equal(
      formalTierDiags.filter((d) => d.uri === "file:///main.f90" && (d.code === "M4071" || d.code === "M4091")).length,
      0,
      `Expected M4071/M4091 to be suppressed under tier:'formal', got: ${JSON.stringify(formalTierDiags)}`,
    );

    const cacheSrc = `
SUBROUTINE CACHE_LOOP_TEST(N, Y)
  IMPLICIT NONE
  INTEGER, INTENT(IN) :: N
  INTEGER, INTENT(OUT) :: Y
  INTEGER :: I, X
  X = 5
  DO I = 1, 10
    X = X - 1
  END DO
  Y = 100 / X
END SUBROUTINE CACHE_LOOP_TEST
`;
    const cache = getSharedVerificationProofCache();
    cache.clear();
    const fp = computeSourceFingerprint(cacheSrc);
    assert.ok(fp.length > 0);

    const beforeStats = cache.stats();
    const first = verifyFortranSource(cacheSrc);
    const afterFirst = cache.stats();
    assert.equal(first.cacheHit, false);
    assert.equal(afterFirst.misses, beforeStats.misses + 1);

    const second = verifyFortranSource(cacheSrc);
    const afterSecond = cache.stats();
    assert.equal(second.cacheHit, true);
    assert.equal(afterSecond.hits, afterFirst.hits + 1);
    assert.equal(second.definiteBugCount, first.definiteBugCount);
    assert.equal(second.potentialBugCount, first.potentialBugCount);

    const uncached = verifyFortranSource(cacheSrc, { useProofCache: false });
    assert.equal(uncached.cacheHit, undefined);
    assert.equal(cache.stats().hits, afterSecond.hits);
  });
});
