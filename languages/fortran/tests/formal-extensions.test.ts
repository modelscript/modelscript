// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test, { describe } from "node:test";
import {
  exportFortranContractBundle,
  exportFortranExternalContract,
  exportFortranRelationalSummary,
  verifyFortranArraysAndAliasing,
  verifyFortranSource,
  verifyFortranUdmSafety,
} from "../src/index.js";

describe("@modelscript/fortran Wave 1 Track L4 Formal Extensions", () => {
  test("verifies arbitrary-lower-bound multi-D arrays (REAL A(-5:10, 0:N)) with TVPI symbolic bounds", () => {
    const safeSrc = `
SUBROUTINE MATRIX_BOUNDS_SAFE(N, A)
  IMPLICIT NONE
  INTEGER, INTENT(IN) :: N
  REAL(8), INTENT(INOUT) :: A(-5:10, 0:N)
  INTEGER :: I, J
  DO I = -5, 10
    DO J = 0, N
      A(I, J) = REAL(I + J, 8)
    END DO
  END DO
END SUBROUTINE MATRIX_BOUNDS_SAFE
`;
    const safeRes = verifyFortranArraysAndAliasing(safeSrc, {
      inputBounds: { N: [1, 20] },
    });
    assert.equal(safeRes.isCertifiedSafe, true, `Expected safe report, got: ${JSON.stringify(safeRes.checks)}`);
    assert.ok(safeRes.tvpiConstraintsCount > 0, "Expected TVPI constraints for symbolic loop bounds");
    assert.ok(safeRes.checks.some((c) => c.verdict === "proven_safe"));

    const oobSrc = `
SUBROUTINE MATRIX_BOUNDS_OOB(N, A)
  IMPLICIT NONE
  INTEGER, INTENT(IN) :: N
  REAL(8), INTENT(INOUT) :: A(-5:10, 0:N)
  A(-6, 0) = 1.0D0
  A(11, 0) = 2.0D0
END SUBROUTINE MATRIX_BOUNDS_OOB
`;
    const oobRes = verifyFortranArraysAndAliasing(oobSrc, {
      inputBounds: { N: [1, 10] },
    });
    assert.equal(oobRes.isCertifiedSafe, false);
    const definiteOob = oobRes.checks.filter(
      (c) => c.category === "array_out_of_bounds" && c.verdict === "definite_bug",
    );
    assert.ok(
      definiteOob.length >= 2,
      `Expected >=2 definite OOB errors for -6 and 11, got: ${JSON.stringify(oobRes.checks)}`,
    );
  });

  test("verifies strided array slices (A(1:N:2), A(1:10:2)) via CongruenceDomain and detects slice aliasing", () => {
    // 1:10:2 visits {1, 3, 5, 7, 9}, so on A(1:9) CongruenceDomain tightens [1, 10] -> [1, 9] (safe!)
    // whereas 2:10:2 visits {2, 4, 6, 8, 10}, so on A(1:9) it reaches 10 (definite_bug!)
    const sliceSrc = `
SUBROUTINE STRIDED_SLICES(N, A, B)
  IMPLICIT NONE
  INTEGER, INTENT(IN) :: N
  REAL(8), INTENT(INOUT) :: A(1:9), B(1:N)
  REAL(8) :: C(1:5), D(1:4)
  C(1:5) = A(1:10:2)
  A(2:10:2) = 1.0D0
  B(1:N:2) = 2.0D0
  D(1:4) = A(1:10:2)
  CALL PAIR_OP(A(1:9:2), A(2:8:2))
  CALL PAIR_OP(A(1:9:2), A(1:9:3))
END SUBROUTINE STRIDED_SLICES
`;
    const res = verifyFortranArraysAndAliasing(sliceSrc, {
      inputBounds: { N: [1, 20] },
    });

    assert.ok(res.congruenceVarsCount >= 0);
    // A(1:10:2) tightened to [1, 9] on A(1:9) is proven_safe
    assert.ok(
      res.sliceChecks.some(
        (s) => s.arrayName === "A" && s.stride === 2 && s.tightenedRange[1] === 9 && s.verdict === "proven_safe",
      ),
      `Expected tightened safe slice [1, 9] for A(1:10:2), got: ${JSON.stringify(res.sliceChecks)}`,
    );
    // A(2:10:2) reaches 10 on A(1:9) -> definite_bug
    assert.ok(
      res.sliceChecks.some(
        (s) => s.arrayName === "A" && s.stride === 2 && s.tightenedRange[1] === 10 && s.verdict === "definite_bug",
      ),
      `Expected definite OOB for A(2:10:2) on A(1:9), got: ${JSON.stringify(res.sliceChecks)}`,
    );
    // B(1:N:2) on B(1:N) proven safe via TVPI
    assert.ok(
      res.sliceChecks.some((s) => s.arrayName === "B" && s.verdict === "proven_safe"),
      `Expected B(1:N:2) on B(1:N) proven safe, got: ${JSON.stringify(res.sliceChecks)}`,
    );
    // D(1:4) = A(1:10:2) -> 4 vs 5 trip-count mismatch
    assert.ok(
      res.checks.some((c) => c.description.includes("shape mismatch")),
      `Expected slice trip-count shape mismatch check, got: ${JSON.stringify(res.checks)}`,
    );
    // PAIR_OP(A(1:9:2), A(2:8:2)) is disjoint (odd vs even), while PAIR_OP(A(1:9:2), A(1:9:3)) overlaps at 1, 7
    const sliceAliasChecks = res.checks.filter((c) => c.category === "alias_violation");
    assert.equal(
      sliceAliasChecks.length,
      1,
      `Expected 1 overlapping slice alias check (and 0 for disjoint odd/even slices), got: ${JSON.stringify(sliceAliasChecks)}`,
    );
  });

  test("detects COMMON layout/type overlaps and EQUIVALENCE storage aliasing & COMMON boundary violations", () => {
    const src = `
SUBROUTINE UNIT_A()
  REAL*8 :: D(2)
  COMMON /MIXBLK/ D
  D(1) = 1.0D0
END SUBROUTINE UNIT_A

SUBROUTINE UNIT_B()
  INTEGER :: IARR(2)
  REAL*4 :: R
  REAL*4 :: X(4), Y(4)
  COMMON /MIXBLK/ IARR, R
  EQUIVALENCE (X(2), Y(1))
  EQUIVALENCE (IARR(1), X(1))
  CALL KERNEL(X, Y)
END SUBROUTINE UNIT_B
`;
    const res = verifyFortranArraysAndAliasing(src);
    assert.equal(res.isCertifiedSafe, false);
    // Cross-unit COMMON /MIXBLK/: 16 bytes (REAL*8*2) vs 12 bytes (INTEGER*2 + REAL*4), plus byte-overlap type mismatch
    assert.ok(
      res.commonOverlaps.some((o) => o.blockName === "MIXBLK" && o.reason.includes("total size")),
      `Expected COMMON size mismatch, got: ${JSON.stringify(res.commonOverlaps)}`,
    );
    assert.ok(
      res.commonOverlaps.some((o) => o.blockName === "MIXBLK" && o.reason.includes("byte overlap")),
      `Expected COMMON byte overlap type mismatch, got: ${JSON.stringify(res.commonOverlaps)}`,
    );
    // EQUIVALENCE overlap & COMMON extension past 12 bytes
    assert.ok(
      res.equivalenceOverlaps.some((e) => e.partialOffsetMismatch && e.varA === "X" && e.varB === "Y"),
      `Expected EQUIVALENCE partial offset overlap between X and Y, got: ${JSON.stringify(res.equivalenceOverlaps)}`,
    );
    assert.ok(
      res.equivalenceOverlaps.some((e) => e.extendsPastCommon),
      `Expected EQUIVALENCE extending past COMMON /MIXBLK/, got: ${JSON.stringify(res.equivalenceOverlaps)}`,
    );
    assert.ok(
      res.checks.some((c) => c.category === "alias_violation" && c.description.includes("EQUIVALENCE-aliased")),
      `Expected EQUIVALENCE-aliased CALL argument check, got: ${JSON.stringify(res.checks)}`,
    );
  });

  test("verifies PSS/E (CON/STATE/VAR/ICON) and PSCAD (STORF/STORI/NEXC/NCON) UDM storage bounds", () => {
    const psseSrc = `
SUBROUTINE PSSE_EXC(MC, ISLOT, MODE, VIN, VOUT)
  IMPLICIT NONE
  INTEGER, INTENT(IN) :: MC, ISLOT, MODE
  REAL*8, INTENT(IN) :: VIN
  REAL*8, INTENT(OUT) :: VOUT
  INTEGER :: J, K, L, M, I
  REAL*8 :: CON(20), STATE(10), VAR(10)
  INTEGER :: ICON(5)

  J = STRTIN(1, ISLOT)
  K = STRTIN(2, ISLOT)
  L = STRTIN(3, ISLOT)
  M = STRTIN(4, ISLOT)
  NCON = 2
  NSTATE = 1
  NVAR = 1
  NICON = 1

  IF (MODE .EQ. 1) THEN
    STATE(K) = VIN
  ELSE IF (MODE .EQ. 2) THEN
    VOUT = CON(J) * STATE(K) + CON(J + 2)
    VAR(L + 1) = VOUT
    ICON(M - 1) = 1
  END IF
  DO I = 0, 2
    STATE(K + I) = 0.0D0
  END DO
END SUBROUTINE PSSE_EXC
`;
    const psseRes = verifyFortranUdmSafety(psseSrc, {
      udmKind: "psse",
      psseCapacities: { con: 2, state: 1, var: 1, icon: 1 },
    });
    assert.equal(psseRes.framework, "psse");
    assert.equal(psseRes.isCertifiedSafe, false);
    // CON(J + 2) >= budget 2, VAR(L + 1) >= budget 1, ICON(M - 1) negative offset, STATE(K + I) loop [0, 2] >= 1
    const psseOob = psseRes.storageFindings.filter((f) => f.framework === "psse" && f.verdict === "definite_bug");
    assert.ok(psseOob.length >= 4, `Expected >=4 PSS/E OOB findings, got: ${JSON.stringify(psseOob)}`);

    const pscadSrc = `
#STORAGE REAL:2 INTEGER:1
SUBROUTINE PSCAD_CTRL(VIN, VOUT)
  IMPLICIT NONE
  REAL*8, INTENT(IN) :: VIN
  REAL*8, INTENT(OUT) :: VOUT
  IF (TIMEZERO) THEN
    STORF(NSTORF) = VIN
    STORI(NSTORI) = 1
  ELSE
    VOUT = STORF(NSTORF) + STORF(NSTORF + 1) + STORF(NSTORF + 2)
    STORI(NSTORI + 1) = 2
    NEXC(1) = 1
    NCON(1) = 1
  END IF
  NSTORF = NSTORF + 2
  NSTORI = NSTORI + 1
  NEXC = NEXC + 1
  NCON = NCON + 1
END SUBROUTINE PSCAD_CTRL
`;
    const pscadRes = verifyFortranUdmSafety(pscadSrc);
    assert.equal(pscadRes.framework, "pscad");
    assert.equal(pscadRes.pointerAdvances.nstorf, 2);
    assert.equal(pscadRes.pointerAdvances.nstori, 1);
    assert.equal(pscadRes.isCertifiedSafe, false);
    // STORF(NSTORF + 2) >= 2 and STORI(NSTORI + 1) >= 1
    assert.ok(
      pscadRes.storageFindings.some((f) => f.array === "STORF" && f.offset === 2 && f.verdict === "definite_bug"),
    );
    assert.ok(
      pscadRes.storageFindings.some((f) => f.array === "STORI" && f.offset === 1 && f.verdict === "definite_bug"),
    );
    // STORF(NSTORF + 1) read on steady path without TIMEZERO init
    assert.ok(
      pscadRes.checks.some((c) => c.category === "uninitialized_read" && c.description.includes("STORF offset 1")),
    );
  });

  test("detects hidden SAVE, initialized declarations, DATA, and COMMON re-entrancy hazards", () => {
    const nonReentrantSrc = `
SUBROUTINE NON_REENTRANT_UDM(U, Y)
  IMPLICIT NONE
  REAL*8, INTENT(IN) :: U
  REAL*8, INTENT(OUT) :: Y
  REAL*8, SAVE :: PREV_U
  REAL*8 :: ACC = 0.0D0
  REAL*8 :: GAIN
  REAL*8 :: SHARED_S
  COMMON /UDM_STATE/ SHARED_S
  DATA GAIN /2.0D0/

  ACC = ACC + U
  PREV_U = U
  SHARED_S = ACC * GAIN
  Y = SHARED_S + PREV_U
END SUBROUTINE NON_REENTRANT_UDM
`;
    const res = verifyFortranUdmSafety(nonReentrantSrc);
    assert.equal(res.isCertifiedSafe, false);
    const kinds = new Set(res.reentrancyHazards.map((h) => h.kind));
    assert.ok(kinds.has("explicit_save"), "Expected explicit_save hazard");
    assert.ok(kinds.has("implicit_save"), "Expected implicit_save hazard");
    assert.ok(kinds.has("data_statement"), "Expected data_statement hazard");
    assert.ok(kinds.has("common_block"), "Expected common_block hazard");
  });

  test("audits REAL*4 vs REAL*8 implicit precision loss via FloatErrorDomain", () => {
    const lossySrc = `
SUBROUTINE LOSSY_FILTER(VIN, VOUT)
  IMPLICIT NONE
  REAL*8, INTENT(IN) :: VIN
  REAL*8, INTENT(OUT) :: VOUT
  REAL*4 :: TMP_SP, ACC_SP
  REAL*8 :: COEFF_DP
  TMP_SP = VIN * 0.1D0
  COEFF_DP = 0.1
  ACC_SP = TMP_SP + 1.0E-7
  STORF(NSTORF) = ACC_SP
  VOUT = COEFF_DP * VIN
  NSTORF = NSTORF + 1
END SUBROUTINE LOSSY_FILTER
`;
    const res = verifyFortranUdmSafety(lossySrc, { inputBounds: { VIN: [1, 100] } });
    assert.equal(res.precisionAudit.hasPrecisionLoss, true);
    const findingKinds = new Set(res.precisionAudit.findings.map((f) => f.kind));
    assert.ok(findingKinds.has("double_to_single_narrowing"), "Expected REAL*8 -> REAL*4 narrowing finding");
    assert.ok(findingKinds.has("single_literal_in_double_context"), "Expected 0.1 single-precision literal in REAL*8");
    assert.ok(findingKinds.has("single_precision_accumulator"), "Expected REAL*4 accumulator feeding STORF");
    assert.ok(res.precisionAudit.maxAbsError > 0);
  });

  test("exports ExternalRoutineContract and RelationalFunctionSummary for Modelica, PSCAD, and PSS/E", () => {
    const cleanUdmSrc = `
#STORAGE REAL:1 INTEGER:0
SUBROUTINE CLEAN_GAIN(U_IN, Y_OUT)
  IMPLICIT NONE
  REAL*8, INTENT(IN) :: U_IN
  REAL*8, INTENT(OUT) :: Y_OUT
  REAL*8, PARAMETER :: K_GAIN = 2.0D0
  IF (TIMEZERO) THEN
    STORF(NSTORF) = 0.0D0
  END IF
  Y_OUT = 2.0D0 * U_IN
  STORF(NSTORF) = Y_OUT
  NSTORF = NSTORF + 1
END SUBROUTINE CLEAN_GAIN
`;
    const contract = exportFortranExternalContract(cleanUdmSrc, {
      inputBounds: { U_IN: [1, 10] },
    });
    assert.equal(contract.routineName, "CLEAN_GAIN");
    assert.equal(contract.sourceLanguage, "fortran");
    assert.equal(contract.isCertifiedSafe, true);
    assert.ok(contract.proofDigest && contract.proofDigest.length === 64);
    assert.equal(contract.inputs[0]?.name, "U_IN");
    assert.equal(contract.inputs[0]?.low, 1);
    assert.equal(contract.inputs[0]?.high, 10);
    assert.equal(contract.outputs[0]?.name, "Y_OUT");
    assert.equal(contract.outputs[0]?.low, 2);
    assert.equal(contract.outputs[0]?.high, 20);
    assert.ok(contract.outputs[0]?.maxFloatError !== undefined && contract.outputs[0].maxFloatError < 1e-10);
    assert.ok(contract.relationalBounds.length >= 1, "Expected relational constraints between U_IN and Y_OUT");

    const relSummary = exportFortranRelationalSummary(cleanUdmSrc, {
      inputBounds: { U_IN: [1, 10] },
    });
    assert.equal(relSummary.language, "fortran");
    assert.equal(relSummary.indexBase, 1);
    assert.ok(relSummary.relationalConstraints.length >= 1);
    assert.ok(relSummary.floatTransfers && relSummary.floatTransfers.length === 1);

    const bundle = exportFortranContractBundle(cleanUdmSrc, {
      inputBounds: { U_IN: [1, 10] },
    });
    assert.equal(bundle.contract.routineName, "CLEAN_GAIN");
    assert.equal(bundle.udmReport.isCertifiedSafe, true);
  });

  test("integrates AiCegarRefiner loop-bound refinement, arrayAliasing, and udmSafety into verifyFortranSource", () => {
    // Secondary counter K = K + 1 inside DO I = 1, 25 widens in FixpointSolver Pass 1,
    // then AiCegarRefiner proves K <= 25 (discharging A(K) safe) and exposes cegarRefinement + contract.
    const loopSafeSrc = `
SUBROUTINE LOOP_CEGAR_SAFE(Y_OUT)
  IMPLICIT NONE
  REAL(8), INTENT(OUT) :: Y_OUT
  REAL(8) :: A(1:25)
  INTEGER :: I, K
  K = 0
  DO I = 1, 25
    K = K + 1
    A(K) = REAL(K, 8)
  END DO
  Y_OUT = A(25)
END SUBROUTINE LOOP_CEGAR_SAFE
`;
    const safeReport = verifyFortranSource(loopSafeSrc);
    assert.equal(
      safeReport.isCertifiedSafe,
      true,
      `Expected CEGAR-refined safe report: ${safeReport.formattedSummary}`,
    );
    assert.equal(safeReport.definiteBugCount, 0);
    assert.equal(safeReport.potentialBugCount, 0);
    assert.ok(safeReport.cegarRefinement?.secondAiPassTriggered);
    assert.ok(safeReport.cegarRefinement && safeReport.cegarRefinement.dischargedCount >= 1);
    assert.ok(safeReport.arrayAliasing?.isCertifiedSafe);
    assert.ok(safeReport.udmSafety?.isCertifiedSafe);
    assert.ok(safeReport.routineContract?.isCertifiedSafe);
    assert.ok(safeReport.relationalSummary);

    // Reachable loop-counter out-of-bounds bug: K reaches 6..8 on A(1:5), witnessed by AiCegarRefiner
    const loopBugSrc = `
SUBROUTINE LOOP_CEGAR_BUG(Y_OUT)
  IMPLICIT NONE
  REAL(8), INTENT(OUT) :: Y_OUT
  REAL(8) :: A(1:5)
  INTEGER :: I, K
  K = 0
  DO I = 1, 8
    K = K + 1
    A(K) = REAL(K, 8)
  END DO
  Y_OUT = A(1)
END SUBROUTINE LOOP_CEGAR_BUG
`;
    const bugReport = verifyFortranSource(loopBugSrc);
    assert.equal(bugReport.isCertifiedSafe, false);
    assert.ok(
      bugReport.definiteBugCount >= 1,
      `Expected definite bug from CEGAR witness, got: ${JSON.stringify(bugReport.checks)}`,
    );
    assert.ok(bugReport.cegarRefinement && bugReport.cegarRefinement.witnessedCount >= 1);
  });
});
