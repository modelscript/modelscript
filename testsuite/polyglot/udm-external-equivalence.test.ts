// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @file udm-external-equivalence.test.ts
 *
 * Wave 2 Track X3: Cross-Language UDM & External Routine Equivalence Verification.
 *
 * Exercises the end-to-end digital-thread pipeline across:
 *   - `@modelscript/c` (`verifyCRoutine`, `exportCRoutineSummary`)
 *   - `@modelscript/fortran` (`verifyFortranUdmSafety`, `exportFortranContractBundle`)
 *   - `@modelscript/modelica` (`ExternalContractRegistry`, `applyExternalContractsToArena`)
 *   - `@modelscript/pscad` (`propagateUnifiedControlAndUdm`)
 *   - `@modelscript/psse` (`verifyPssePolyglotDrift`)
 *   - `@modelscript/runtime` (`verifyExternalRoutineEquivalence`, `PolyglotDriftChecker`, `RelationalSummaryRegistry`)
 */

import { exportCRoutineSummary, verifyCRoutine } from "@modelscript/c";
import { exportFortranContractBundle, verifyFortranUdmSafety } from "@modelscript/fortran";
import { applyExternalContractsToArena, ExternalContractRegistry } from "@modelscript/modelica";
import { propagateUnifiedControlAndUdm, type EmtControlBlock, type EmtCustomFortranBlock } from "@modelscript/pscad";
import { verifyPssePolyglotDrift, type PsseCase } from "@modelscript/psse";
import {
  Causality,
  DAEBuilder,
  DaeIntervalEvaluator,
  EqKind,
  PolyglotDriftChecker,
  ProofManifestGenerator,
  RelationalSummaryRegistry,
  Variability,
  VarType,
  verifyExternalRoutineEquivalence,
  type KernelSpec,
} from "@modelscript/runtime";
import assert from "node:assert/strict";
import { describe, it } from "node:test";

const C_CONTROL_KERNEL = `
double c_pi_limiter(double err) {
  double raw = 2.0 * err + 1.0;
  double out = raw;
  if (raw > 5.0) {
    out = 5.0;
  } else if (raw < 2.0) {
    out = 2.0;
  }
  return out;
}
`;

const C_LINEAR_CONTROLLER = `
double c_droop_ctrl(double err) {
  double out = 2.5 * err + 0.5;
  return out;
}
`;

const FORTRAN_UDM_KERNEL = `
SUBROUTINE F_DROOP_UDM(U_IN, Y_OUT)
  IMPLICIT NONE
  REAL*8, INTENT(IN) :: U_IN
  REAL*8, INTENT(OUT) :: Y_OUT
  REAL*8, PARAMETER :: K_DROOP = 2.0D0
  IF (TIMEZERO) THEN
    STORF(NSTORF) = 0.0D0
  END IF
  Y_OUT = 2.0D0 * U_IN
  STORF(NSTORF) = Y_OUT
  NSTORF = NSTORF + 1
END SUBROUTINE F_DROOP_UDM
`;

describe("Wave 2 Track X3: Cross-Language UDM & External Routine Equivalence", () => {
  it("Test 1: C & Fortran Routine Contracts -> Modelica & PSCAD White-Boxing", () => {
    // 1a. Analyze C control/limiter kernel with floatPrecision: "float64" and export contract + summary
    const cVerify = verifyCRoutine(C_CONTROL_KERNEL, {
      inputIntervals: { err: { min: 0.0, max: 4.0 } },
      floatPrecision: "float64",
      floatErrorTolerance: 1e-6,
      checkFloatPrecision: true,
      checkFloatNanInf: true,
    });
    assert.equal(
      cVerify.verified,
      true,
      `Expected C limiter kernel to verify safe: ${JSON.stringify(cVerify.diagnostics)}`,
    );

    const cLimiterExport = exportCRoutineSummary(C_CONTROL_KERNEL, {
      routineName: "c_pi_limiter",
      inputIntervals: { err: { min: 0.0, max: 4.0 } },
      floatPrecision: "float64",
      floatErrorTolerance: 1e-6,
      checkFloatPrecision: true,
      checkFloatNanInf: true,
      verificationResult: cVerify,
    });

    assert.equal(cLimiterExport.contract.routineName, "c_pi_limiter");
    assert.equal(cLimiterExport.contract.sourceLanguage, "c");
    assert.equal(cLimiterExport.contract.isCertifiedSafe, true);
    assert.match(cLimiterExport.proofDigest, /^[0-9a-f]{64}$/);
    assert.ok(Number.isFinite(cLimiterExport.maxFloatError) && cLimiterExport.maxFloatError < 1e-9);
    const cOutBound = cLimiterExport.contract.outputs[0];
    assert.ok(cOutBound, "Expected output bound on C limiter contract");
    assert.ok(
      Number.isFinite(cOutBound.low) && Number.isFinite(cOutBound.high),
      `Expected finite C output bounds, got [${cOutBound.low}, ${cOutBound.high}]`,
    );
    assert.ok(
      Math.abs(cOutBound.low - 2.0) < 1e-9 && Math.abs(cOutBound.high - 5.0) < 1e-9,
      `Expected clamped C output bounds [2, 5], got [${cOutBound.low}, ${cOutBound.high}]`,
    );

    // Also analyze linear C control kernel with floatPrecision: "float64"
    const cLinearVerify = verifyCRoutine(C_LINEAR_CONTROLLER, {
      inputIntervals: { err: { min: 0.0, max: 10.0 } },
      floatPrecision: "float64",
      floatErrorTolerance: 1e-6,
      checkFloatPrecision: true,
      checkFloatNanInf: true,
    });
    assert.equal(cLinearVerify.verified, true);
    const cLinearExport = exportCRoutineSummary(C_LINEAR_CONTROLLER, {
      routineName: "c_droop_ctrl",
      inputIntervals: { err: { min: 0.0, max: 10.0 } },
      floatPrecision: "float64",
      floatErrorTolerance: 1e-6,
      verificationResult: cLinearVerify,
    });
    assert.equal(cLinearExport.contract.isCertifiedSafe, true);
    assert.equal(cLinearExport.relationalSummary.language, "c");
    assert.ok(cLinearExport.contract.outputs[0] && Math.abs(cLinearExport.contract.outputs[0].high - 25.5) < 1e-9);

    // 1b. Analyze Fortran UDM kernel via verifyFortranUdmSafety + exportFortranContractBundle
    const fUdmReport = verifyFortranUdmSafety(FORTRAN_UDM_KERNEL, {
      inputBounds: { U_IN: [0.1, 0.5] },
      pscadCapacities: { storf: 4 },
    });
    assert.equal(fUdmReport.isCertifiedSafe, true);
    assert.equal(fUdmReport.framework, "pscad");
    assert.equal(fUdmReport.reentrancyHazards.length, 0);

    const fBundle = exportFortranContractBundle(FORTRAN_UDM_KERNEL, {
      inputBounds: { U_IN: [0.1, 0.5] },
      pscadCapacities: { storf: 4 },
    });
    assert.equal(fBundle.contract.routineName, "F_DROOP_UDM");
    assert.equal(fBundle.contract.sourceLanguage, "fortran");
    assert.equal(fBundle.contract.isCertifiedSafe, true);
    assert.match(fBundle.contract.proofDigest ?? "", /^[0-9a-f]{64}$/);
    assert.equal(fBundle.relationalSummary.language, "fortran");
    assert.equal(fBundle.relationalSummary.indexBase, 1);
    assert.ok(fBundle.contract.relationalBounds.length >= 1, "Expected relational constraints from Fortran UDM");
    assert.equal(fBundle.contract.outputs[0]?.name, "Y_OUT");
    assert.ok(Math.abs((fBundle.contract.outputs[0]?.low ?? NaN) - 0.2) < 1e-9);
    assert.ok(Math.abs((fBundle.contract.outputs[0]?.high ?? NaN) - 1.0) < 1e-9);

    // 1c. Register both contracts in Modelica's ExternalContractRegistry & RelationalSummaryRegistry
    const registry = new ExternalContractRegistry();
    assert.ok(registry.summaries instanceof RelationalSummaryRegistry);
    registry.registerContract(cLimiterExport.contract, "c_pi_limiter");
    registry.registerContract(fBundle.contract, "f_droop_udm");

    assert.ok(registry.getRelationalSummary("c_pi_limiter"));
    assert.ok(registry.getRelationalSummary("f_droop_udm"));

    // Build Modelica DAEBuilder arena with unannotated external "C" and external "FORTRAN 77" functions
    const buildCallerArena = (): { arena: DAEBuilder; cRhs: number; fRhs: number } => {
      const fnC = new DAEBuilder("c_pi_limiter");
      fnC.externalDecl = 'external "C" out = c_pi_limiter(err);';
      fnC.addVariable("err", VarType.Real, Variability.Continuous, Causality.Input);
      fnC.addVariable("out", VarType.Real, Variability.Continuous, Causality.Output);

      const fnF = new DAEBuilder("f_droop_udm");
      fnF.externalDecl = 'external "FORTRAN 77" F_DROOP_UDM(U_IN, Y_OUT);';
      fnF.addVariable("U_IN", VarType.Real, Variability.Continuous, Causality.Input);
      fnF.addVariable("Y_OUT", VarType.Real, Variability.Continuous, Causality.Output);

      const arena = new DAEBuilder("HybridExternalPlant");
      arena.addFunction("c_pi_limiter", fnC);
      arena.addFunction("f_droop_udm", fnF);

      const errVar = arena.addVariable("err", VarType.Real, Variability.Continuous, Causality.Local);
      arena.setVarAttr(errVar, "min", arena.addRealLiteral(0.5));
      arena.setVarAttr(errVar, "max", arena.addRealLiteral(2.5));

      const uVar = arena.addVariable("u_in", VarType.Real, Variability.Continuous, Causality.Local);
      arena.setVarAttr(uVar, "min", arena.addRealLiteral(0.2));
      arena.setVarAttr(uVar, "max", arena.addRealLiteral(0.4));

      arena.addVariable("y_c", VarType.Real, Variability.Continuous, Causality.Local);
      arena.addVariable("y_f", VarType.Real, Variability.Continuous, Causality.Local);

      const cRhs = arena.addCallExpr("c_pi_limiter", [arena.addNameExpr("err")]);
      const fRhs = arena.addCallExpr("f_droop_udm", [arena.addNameExpr("u_in")]);
      arena.addEquation(EqKind.Simple, arena.addNameExpr("y_c"), cRhs);
      arena.addEquation(EqKind.Simple, arena.addNameExpr("y_f"), fRhs);
      return { arena, cRhs, fRhs };
    };

    const { arena: uncontractedArena, cRhs, fRhs } = buildCallerArena();
    const uncontractedEval = new DaeIntervalEvaluator(uncontractedArena, { checkAttributes: true });
    assert.equal(
      uncontractedEval.evaluateExpr(cRhs).interval.isTop(),
      true,
      "Uncontracted C call should collapse to TOP",
    );
    assert.equal(
      uncontractedEval.evaluateExpr(fRhs).interval.isTop(),
      true,
      "Uncontracted Fortran call should collapse to TOP",
    );

    const { arena: contractedArena } = buildCallerArena();
    const modelicaResult = applyExternalContractsToArena(contractedArena, "HybridExternalPlant", null, null, registry);

    assert.equal(modelicaResult.resolvedContracts.length, 2);
    assert.equal(
      modelicaResult.diagnostics.length,
      0,
      `Unexpected diagnostics: ${JSON.stringify(modelicaResult.diagnostics)}`,
    );

    const yCInterval = modelicaResult.propagatedCallOutputs.get("y_c");
    const yFInterval = modelicaResult.propagatedCallOutputs.get("y_f");
    assert.ok(yCInterval && !yCInterval.isTop() && !yCInterval.isBottom(), "Expected tightened C output interval");
    assert.ok(
      yFInterval && !yFInterval.isTop() && !yFInterval.isBottom(),
      "Expected tightened Fortran output interval",
    );
    assert.ok(yCInterval.low >= 2.0 - 1e-9 && yCInterval.high <= 5.0 + 1e-9);
    // Fortran relational summary Y_OUT = 2*U_IN tightens caller u_in in [0.2, 0.4] -> y_f in [0.4, 0.8]
    assert.ok(
      yFInterval.low >= 0.4 - 1e-6 && yFInterval.high <= 0.8 + 1e-6,
      `Expected relational narrowing [0.4, 0.8] for y_f, got [${yFInterval.low}, ${yFInterval.high}]`,
    );

    // 1d. Feed C & Fortran contracts into PSCAD's propagateUnifiedControlAndUdm
    const blocks: EmtControlBlock[] = [
      { id: "CSMF_GAIN", kind: "gain", inputs: ["Y_OUT"], params: { G: 0.5 } },
      { id: "CSMF_SUM", kind: "sum", inputs: ["CSMF_GAIN", "__return__"], params: { s1: 1.0, s2: 0.25 } },
      { id: "CSMF_LIM", kind: "limit", inputs: ["CSMF_SUM"], params: { min: 0.0, max: 2.0 } },
    ];
    const udms: EmtCustomFortranBlock[] = [
      {
        id: "UDM_F_DROOP",
        name: "F_DROOP_UDM",
        scriptLang: "fortran",
        referencedPorts: ["U_IN"],
        assignedPorts: ["Y_OUT"],
        numRealStates: 1,
        numIntStates: 0,
        inputs: [{ portName: "U_IN", sourceId: "U_MEAS" }],
        outputs: [{ portName: "Y_OUT", targetId: "Y_OUT" }],
        scriptSource: `
          REAL*8 U_IN, Y_OUT
          Y_OUT = 2.0 * U_IN
        `,
      },
    ];

    const pscadUnified = propagateUnifiedControlAndUdm({
      blocks,
      udms,
      contracts: [fBundle.contract, cLimiterExport.contract],
      initialBounds: { U_MEAS: [0.1, 0.5] },
    });

    assert.equal(pscadUnified.isFeasible, true);
    assert.equal(
      pscadUnified.diagnostics.length,
      0,
      `Unexpected PSCAD diagnostics: ${JSON.stringify(pscadUnified.diagnostics)}`,
    );
    assert.ok(
      pscadUnified.udmContracts.every((c) => c.isCertifiedSafe),
      "All unified UDM contracts should remain certified safe",
    );

    const pscadYOut = pscadUnified.variableBounds.get("Y_OUT");
    const pscadCRet = pscadUnified.variableBounds.get("__return__");
    const pscadGain = pscadUnified.variableBounds.get("CSMF_GAIN");
    const pscadSum = pscadUnified.variableBounds.get("CSMF_SUM");
    const pscadLim = pscadUnified.variableBounds.get("CSMF_LIM");
    assert.ok(pscadYOut && Number.isFinite(pscadYOut.low) && Number.isFinite(pscadYOut.high));
    assert.ok(pscadCRet && Number.isFinite(pscadCRet.low) && Number.isFinite(pscadCRet.high));
    assert.ok(pscadGain && Number.isFinite(pscadGain.low) && Number.isFinite(pscadGain.high));
    assert.ok(pscadSum && Number.isFinite(pscadSum.low) && Number.isFinite(pscadSum.high));
    assert.ok(pscadLim && Number.isFinite(pscadLim.low) && Number.isFinite(pscadLim.high));
    assert.ok(Math.abs(pscadYOut.low - 0.2) < 1e-6 && Math.abs(pscadYOut.high - 1.0) < 1e-6);
    assert.ok(Math.abs(pscadCRet.low - 2.0) < 1e-6 && Math.abs(pscadCRet.high - 5.0) < 1e-6);
    assert.ok(Math.abs(pscadGain.low - 0.1) < 1e-6 && Math.abs(pscadGain.high - 0.5) < 1e-6);
    // CSMF_SUM = [0.1, 0.5] + 0.25 * [2, 5] = [0.6, 1.75] (propagated without TOP collapse)
    assert.ok(Math.abs(pscadSum.low - 0.6) < 1e-6 && Math.abs(pscadSum.high - 1.75) < 1e-6);
    assert.ok(Math.abs(pscadLim.low - 0.6) < 1e-6 && Math.abs(pscadLim.high - 1.75) < 1e-6);

    // Check cross-language parameter consistency using PolyglotDriftChecker & PSS/E drift checker
    const driftFree = PolyglotDriftChecker.checkDrift(
      [
        { lang: "fortran", uri: "udm.f", component: "droop_ctrl", param: "k", value: 2.0 },
        { lang: "modelica", uri: "plant.mo", component: "droop_ctrl", param: "k", value: 2.0 },
        { lang: "pscad", uri: "emt.pscx", component: "droop_ctrl", param: "k", value: 2.0 },
      ],
      { tolerance: 1e-4 },
    );
    assert.equal(driftFree.length, 0);

    const mockPsseCase: PsseCase = {
      header: { ic: 0, sbase: 100, rev: 34, xfrrat: 0, nxfrat: 0, basfrq: 60 },
      title1: "X3 Polyglot Case",
      title2: "",
      buses: new Map(),
      loads: [],
      fixedShunts: [],
      generators: [
        {
          i: 1,
          id: "1",
          pg: 50,
          qg: 0,
          qt: 30,
          qb: -30,
          vs: 1.0,
          ireg: 0,
          mbase: 100,
          zr: 0,
          zx: 1,
          rt: 0,
          xt: 0,
          gtap: 1,
          stat: 1,
          rmpct: 100,
          pt: 100,
          pb: 0,
        },
      ],
      branches: [],
      transformers: [],
      areas: [],
      twoTerminalDc: [],
      vscDc: [],
      switchedShunts: [],
    };
    const psseDriftDiags = verifyPssePolyglotDrift(
      mockPsseCase,
      [{ lang: "modelica", uri: "plant.mo", component: "gen_1_1", param: "mbase", value: 100 }],
      0.01,
    );
    assert.equal(psseDriftDiags.length, 0);
  });

  it("Test 2: Model-to-Code |ref(x) - impl(x)| <= epsilon Equivalence & Drift Rejection", () => {
    // Analyze C piecewise limiter & Fortran linear UDM kernels
    const cVerify = verifyCRoutine(C_CONTROL_KERNEL, {
      inputIntervals: { err: { min: 0.0, max: 4.0 } },
      floatPrecision: "float64",
      floatErrorTolerance: 1e-6,
      checkFloatPrecision: true,
      checkFloatNanInf: true,
    });
    assert.equal(cVerify.verified, true);
    const cLimiterExport = exportCRoutineSummary(C_CONTROL_KERNEL, {
      routineName: "c_pi_limiter",
      inputIntervals: { err: { min: 0.0, max: 4.0 } },
      floatPrecision: "float64",
      floatErrorTolerance: 1e-6,
      verificationResult: cVerify,
    });

    const fBundle = exportFortranContractBundle(FORTRAN_UDM_KERNEL, {
      inputBounds: { U_IN: [0.1, 0.5] },
      pscadCapacities: { storf: 4 },
    });

    // Piecewise Modelica/PSCAD reference KernelSpec matching c_pi_limiter(err) on err in [0, 4]
    const modelicaLimiterRef: KernelSpec = [
      {
        guard: [{ expr: { kind: "var", name: "err" }, rel: ">", rhs: 2.0 }],
        expr: "5.0",
      },
      {
        guard: [{ expr: { kind: "var", name: "err" }, rel: "<", rhs: 0.5 }],
        expr: "2.0",
      },
      {
        guard: [
          { expr: { kind: "var", name: "err" }, rel: ">=", rhs: 0.5 },
          { expr: { kind: "var", name: "err" }, rel: "<=", rhs: 2.0 },
        ],
        expr: "2.0 * err + 1.0",
      },
    ];

    // Slightly perturbed C implementation matching within epsilon = 0.01
    const cLimiterImpl: KernelSpec = [
      {
        guard: [{ expr: { kind: "var", name: "err" }, rel: ">", rhs: 2.0 }],
        expr: "5.0",
      },
      {
        guard: [{ expr: { kind: "var", name: "err" }, rel: "<", rhs: 0.5 }],
        expr: "2.0",
      },
      {
        guard: [
          { expr: { kind: "var", name: "err" }, rel: ">=", rhs: 0.5 },
          { expr: { kind: "var", name: "err" }, rel: "<=", rhs: 2.0 },
        ],
        expr: "2.001 * err + 1.001",
      },
    ];

    // 2a. Passing equivalence check for C limiter kernel (verifies SHA-256 DigitalThreadProofManifest)
    const passCReport = verifyExternalRoutineEquivalence(
      cLimiterExport.contract,
      modelicaLimiterRef,
      cLimiterImpl,
      0.01,
    );
    assert.equal(passCReport.verified, true, `Expected C equivalence pass, got: ${passCReport.summary}`);
    assert.equal(passCReport.status, "CERTIFIED_SAFE");
    assert.equal(passCReport.kind, "external_routine_equivalence");
    assert.equal(passCReport.violations.length, 0);
    assert.equal(passCReport.equivalenceResult?.verified, true);
    assert.match(passCReport.digest, /^[0-9a-f]{64}$/);
    assert.equal(passCReport.manifest.isCertifiedCompliant, true);
    assert.equal(ProofManifestGenerator.verifyManifest(passCReport.manifest).isValid, true);
    assert.ok(passCReport.manifest.items.every((it) => /^[0-9a-f]{64}$/.test(it.sha256)));

    // 2b. Passing equivalence check for Fortran UDM kernel against PSCAD reference spec
    const passFortranReport = verifyExternalRoutineEquivalence(fBundle.contract, "2.0 * U_IN", "2.001 * U_IN", 0.01);
    assert.equal(
      passFortranReport.verified,
      true,
      `Expected Fortran equivalence pass, got: ${passFortranReport.summary}`,
    );
    assert.equal(passFortranReport.status, "CERTIFIED_SAFE");
    assert.equal(passFortranReport.manifest.isCertifiedCompliant, true);
    assert.equal(ProofManifestGenerator.verifyManifest(passFortranReport.manifest).isValid, true);

    // 2c. Failing case #1: RELATIONAL_DRIFT counterexample when implementation gain drifts
    const driftedFortranReport = verifyExternalRoutineEquivalence(fBundle.contract, "2.0 * U_IN", "2.4 * U_IN", 0.05);
    assert.equal(driftedFortranReport.verified, false);
    assert.equal(driftedFortranReport.status, "RELATIONAL_DRIFT");
    assert.equal(driftedFortranReport.equivalenceResult?.status, "RELATIONAL_DRIFT");
    const driftViolation = driftedFortranReport.violations.find((v) => v.code === "RELATIONAL_DRIFT");
    assert.ok(
      driftViolation,
      `Expected RELATIONAL_DRIFT violation: ${JSON.stringify(driftedFortranReport.violations)}`,
    );
    assert.ok(
      driftViolation.counterexample && typeof driftViolation.counterexample["U_IN"] === "number",
      `Expected concrete U_IN counterexample: ${JSON.stringify(driftViolation)}`,
    );
    assert.equal(driftedFortranReport.manifest.isCertifiedCompliant, false);
    assert.equal(ProofManifestGenerator.verifyManifest(driftedFortranReport.manifest).isValid, true);

    // 2d. Failing case #2: maxFloatError > epsilon rejection using single-precision float32 C analysis
    const float32LimiterExport = exportCRoutineSummary(C_LINEAR_CONTROLLER, {
      routineName: "c_droop_ctrl_f32",
      inputIntervals: { err: { min: 0.0, max: 10.0 } },
      floatPrecision: "float32",
      floatErrorTolerance: 1.0,
    });
    assert.ok(
      float32LimiterExport.maxFloatError > 1e-8,
      `Expected float32 rounding error > 1e-8, got ${float32LimiterExport.maxFloatError}`,
    );

    const floatRejectedReport = verifyExternalRoutineEquivalence(
      float32LimiterExport.contract,
      "2.5 * err + 0.5",
      "2.5 * err + 0.5",
      1e-9,
    );
    assert.equal(floatRejectedReport.verified, false);
    assert.equal(floatRejectedReport.status, "RELATIONAL_DRIFT");
    assert.ok(
      floatRejectedReport.violations.some((v) => v.code === "FLOAT_ERROR_EXCEEDS_EPSILON"),
      `Expected FLOAT_ERROR_EXCEEDS_EPSILON violation: ${JSON.stringify(floatRejectedReport.violations)}`,
    );
    assert.equal(floatRejectedReport.manifest.isCertifiedCompliant, false);
    assert.equal(ProofManifestGenerator.verifyManifest(floatRejectedReport.manifest).isValid, true);
  });
});
