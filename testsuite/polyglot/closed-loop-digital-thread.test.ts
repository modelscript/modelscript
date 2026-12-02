// SPDX-License-Identifier: AGPL-3.0-or-later

import { exportCRoutineContract, verifyCRoutine } from "@modelscript/c";
import { exportFortranExternalContract, verifyFortranUdmSafety } from "@modelscript/fortran";
import { exportPlantReachabilityEnvelope } from "@modelscript/modelica";
import { exportPscadPlantReachabilityEnvelope, type EmtNetlist } from "@modelscript/pscad";
import {
  BinOp,
  Causality,
  DAEBuilder,
  EqKind,
  ProofManifestGenerator,
  Variability,
  VarType,
  verifyClosedLoopControllerPlant,
  type DigitalThreadProofManifest,
  type NonlinearConstraint,
} from "@modelscript/runtime";
import { FormalRefinementProver, MultiDomainContractBridge, type AssumeGuaranteeContract } from "@modelscript/sysml2";
import assert from "node:assert/strict";
import { describe, it } from "node:test";

function makeFirstOrderThermalPlantArena(): DAEBuilder {
  // First-order thermal regulation plant:
  //   Real T_err(min = -3.0, max = 3.0, start = 1.0);
  //   initial equation: T_err = 1.0;
  //   equation: der(T_err) = -0.5 * T_err;
  const arena = new DAEBuilder("ThermalPlant");
  const tErrIdx = arena.addVariable("T_err", VarType.Real, Variability.Continuous, Causality.Local);
  arena.setVarAttr(tErrIdx, "min", arena.addRealLiteral(-3.0));
  arena.setVarAttr(tErrIdx, "max", arena.addRealLiteral(3.0));
  arena.setVarStartValue(tErrIdx, 1.0);

  arena.addEquation(EqKind.InitialSimple, arena.addNameExpr("T_err"), arena.addRealLiteral(1.0));
  arena.addEquation(
    EqKind.Simple,
    arena.addDerExpr(arena.addNameExpr("T_err")),
    arena.addBinaryExpr(BinOp.Mul, arena.addRealLiteral(-0.5), arena.addNameExpr("T_err")),
  );
  return arena;
}

function makeBaseIbrNetlist(): EmtNetlist {
  return {
    buses: new Map([
      ["B_GRID", { id: "B_GRID", name: "Grid", baseKv: 230, phaseCount: 3, connectedBranchIds: ["BR_LINE"] }],
      ["B_POI", { id: "B_POI", name: "POI", baseKv: 230, phaseCount: 3, connectedBranchIds: ["BR_LINE"] }],
    ]),
    branches: [
      {
        id: "BR_LINE",
        kind: "rlc",
        fromBus: "B_GRID",
        toBus: "B_POI",
        resistanceOhm: 1.2,
        inductanceH: 0.025,
        capacitanceF: 0,
      },
    ],
    transformers: [],
    transmissionLines: [],
    fmuInstances: [],
    sources: [
      {
        id: "SRC_GRID",
        name: "GridSource",
        bus: "B_GRID",
        vPeakKv: 187.8,
        frequencyHz: 60,
        phaseRad: 0,
        mvaRating: 1200,
        rSourceOhm: 2.5,
        lSourceH: 0.04,
      },
    ],
    converterBridges: [
      {
        id: "IBR_1",
        acBus: "B_POI",
        kind: "vsc_pwm",
        ratedKvLL: 230,
        ratedMva: 100,
        vDcNominalKv: 1.5,
        armInductanceH: 0.005,
        dcCapacitanceF: 0.02,
      },
    ],
    controlBlocks: [
      { id: "PLL_IBR", kind: "pll", inputs: [], params: { Kp: 12.0, Ki: 60.0 } },
      { id: "WECC_1", kind: "wecc_ibr", inputs: [], params: { Imax: 1.25, kQv: 2.0 } },
      { id: "TD1", kind: "tdelay", inputs: [], params: { T: 30e-6 } },
    ],
    nominalFrequencyHz: 60,
  };
}

function assertTamperRejected(manifest: DigitalThreadProofManifest): void {
  const validCheck = ProofManifestGenerator.verifyManifest(manifest);
  assert.strictEqual(validCheck.isValid, true, `Expected valid manifest before tampering: ${validCheck.reason}`);

  const firstItem = manifest.items[0];
  assert.ok(firstItem !== undefined, "Manifest must contain at least one item");

  const tamperedDigest = `${firstItem.sha256.startsWith("0") ? "f" : "0"}${firstItem.sha256.slice(1)}`;
  const tamperedItemManifest: DigitalThreadProofManifest = {
    ...manifest,
    items: [{ ...firstItem, sha256: tamperedDigest }, ...manifest.items.slice(1)],
  };
  const itemTamperCheck = ProofManifestGenerator.verifyManifest(tamperedItemManifest);
  assert.strictEqual(itemTamperCheck.isValid, false);
  assert.ok(itemTamperCheck.reason && itemTamperCheck.reason.length > 0);

  const tamperedTokenManifest: DigitalThreadProofManifest = {
    ...manifest,
    signatureToken: `${manifest.signatureToken.startsWith("a") ? "b" : "a"}${manifest.signatureToken.slice(1)}`,
  };
  const tokenTamperCheck = ProofManifestGenerator.verifyManifest(tamperedTokenManifest);
  assert.strictEqual(tokenTamperCheck.isValid, false);
  assert.ok(tokenTamperCheck.reason && tokenTamperCheck.reason.length > 0);
}

describe("Wave 2 Track X1: Closed-Loop Polyglot Digital Thread Verification", () => {
  it("Test 1: SysML v2 + Modelica Plant + Verified C Controller -> Safe Closed Loop & Signed Manifest", async () => {
    // 1. Verify C proportional feedback controller routine with IEEE-754 float64 precision tracking
    const cControllerSrc = `
      double thermal_pi_ctrl(double T_err) {
        double kp = 0.5;
        double u = -kp * T_err;
        return u;
      }
    `;

    const cVerifyRes = verifyCRoutine(cControllerSrc, {
      inputIntervals: { T_err: { min: -3.0, max: 3.0 } },
      checkFloatPrecision: true,
      floatPrecision: "float64",
      floatErrorTolerance: 1e-9,
    });
    assert.strictEqual(
      cVerifyRes.verified,
      true,
      `Expected clean C verification: ${JSON.stringify(cVerifyRes.diagnostics)}`,
    );
    assert.strictEqual(cVerifyRes.diagnostics.length, 0);
    assert.strictEqual(cVerifyRes.floatErrors?.defaultPrecision, "float64");

    const cContract = exportCRoutineContract(cControllerSrc, {
      routineName: "thermal_pi_ctrl",
      returnVar: "u",
      inputIntervals: { T_err: { min: -3.0, max: 3.0 } },
      checkFloatPrecision: true,
      floatPrecision: "float64",
      floatErrorTolerance: 1e-9,
    });
    assert.strictEqual(cContract.sourceLanguage, "c");
    assert.strictEqual(cContract.routineName, "thermal_pi_ctrl");
    assert.strictEqual(cContract.isCertifiedSafe, true);
    assert.match(cContract.proofDigest ?? "", /^[0-9a-f]{64}$/);

    const uOut = cContract.outputs.find((o) => o.name === "u");
    assert.ok(uOut !== undefined, `Expected bounded output 'u' in ${JSON.stringify(cContract.outputs)}`);
    assert.ok(Number.isFinite(uOut.low) && Number.isFinite(uOut.high));
    assert.ok(
      uOut.low >= -1.5 - 1e-9 && uOut.high <= 1.5 + 1e-9,
      `Expected u in [-1.5, 1.5], got [${uOut.low}, ${uOut.high}]`,
    );
    assert.ok(
      uOut.maxFloatError !== undefined && Number.isFinite(uOut.maxFloatError) && uOut.maxFloatError < 1e-9,
      `Expected bounded float64 maxFloatError, got ${uOut.maxFloatError}`,
    );

    // 2. Extract PlantReachabilityEnvelope from Modelica first-order thermal plant DAEBuilder arena
    const plantArena = makeFirstOrderThermalPlantArena();
    const plantEnvelope = await exportPlantReachabilityEnvelope(plantArena, "ThermalPlant", {
      timeHorizon: 0.5,
    });
    assert.strictEqual(plantEnvelope.sourceLanguage, "modelica");
    assert.strictEqual(plantEnvelope.systemName, "ThermalPlant");
    assert.strictEqual(plantEnvelope.isCertifiedSafe, true);
    assert.match(plantEnvelope.proofDigest ?? "", /^[0-9a-f]{64}$/);

    const tErrBound = plantEnvelope.stateBounds["T_err"];
    assert.ok(tErrBound !== undefined, `Expected T_err stateBounds in ${JSON.stringify(plantEnvelope.stateBounds)}`);
    assert.ok(tErrBound.low >= -3.0 && tErrBound.high <= 3.0);
    assert.ok((plantEnvelope.safetyMargins["T_err"] ?? -1) > 0);

    // 3. Feed both contracts into SysML v2 FormalRefinementProver & MultiDomainContractBridge
    const sysmlRequirement: AssumeGuaranteeContract = {
      name: "ThermalRegulationSafetyReq",
      assumptions: [],
      guarantees: ["T_err >= -3", "T_err <= 3", "u >= -2", "u <= 2"],
    };

    const tErrInput = cContract.inputs.find((inp) => inp.name === "T_err");
    assert.ok(tErrInput !== undefined, "Expected T_err input bound in C contract");

    const refinementRes = FormalRefinementProver.proveHierarchicalRefinement({
      parentRequirement: {
        id: "SYS_THERM_01",
        name: sysmlRequirement.name,
        require: sysmlRequirement.guarantees,
      },
      childGuarantees: [
        {
          id: "MOD_PLANT",
          name: plantEnvelope.systemName,
          guarantee: [`T_err >= ${tErrBound.low}`, `T_err <= ${tErrBound.high}`],
        },
        {
          id: "C_CTRL",
          name: cContract.routineName,
          assume: [`T_err >= ${tErrInput.low}`, `T_err <= ${tErrInput.high}`],
          guarantee: [`u >= ${uOut.low - (uOut.maxFloatError ?? 0)}`, `u <= ${uOut.high + (uOut.maxFloatError ?? 0)}`],
        },
      ],
    });
    assert.strictEqual(refinementRes.status, "PROVED", refinementRes.summary);
    assert.strictEqual(refinementRes.isRefined, true);
    assert.strictEqual(refinementRes.isVacuous, false);

    const compositionRes = MultiDomainContractBridge.verifyMultiDomainComposition(sysmlRequirement, [
      plantEnvelope,
      cContract,
    ]);
    assert.strictEqual(compositionRes.isCertifiedSafe, true, compositionRes.summary);
    assert.strictEqual(compositionRes.domainViolations.length, 0);
    assert.ok(compositionRes.domainsEvaluated.includes("sysml"));
    assert.ok(compositionRes.domainsEvaluated.includes("modelica"));
    assert.ok(compositionRes.domainsEvaluated.includes("c"));
    assert.strictEqual(compositionRes.manifest.isCertifiedCompliant, true);
    assertTamperRejected(compositionRes.manifest);

    // 4. Discharge closed-loop safety via ChcLowering + SpacerEngine and verify SHA-256 manifest
    const errMargin = uOut.maxFloatError ?? 0;
    const closedLoopRes = verifyClosedLoopControllerPlant({
      name: "SysML_Modelica_C_ThermalClosedLoop",
      controller: {
        name: cContract.routineName,
        inputs: ["T_err"],
        outputs: ["u"],
        assumptions: [
          { expr: { kind: "var", name: "u" }, rel: ">=", rhs: uOut.low - errMargin },
          { expr: { kind: "var", name: "u" }, rel: "<=", rhs: uOut.high + errMargin },
        ],
        transition: [],
      },
      plant: {
        name: plantEnvelope.systemName,
        inputs: ["u"],
        states: ["T_err"],
        init: [{ expr: { kind: "var", name: "T_err" }, rel: "==", rhs: 1.0 }],
        transition: [
          {
            // Discretized first-order thermal plant: T_err' = 0.8 * T_err + 0.2 * u
            expr: {
              kind: "sub",
              left: { kind: "var", name: "T_err_prime" },
              right: {
                kind: "add",
                left: { kind: "mul", left: { kind: "const", value: 0.8 }, right: { kind: "var", name: "T_err" } },
                right: { kind: "mul", left: { kind: "const", value: 0.2 }, right: { kind: "var", name: "u" } },
              },
            },
            rel: "==",
            rhs: 0,
          },
        ],
      },
      safetyInvariant: [
        { expr: { kind: "var", name: "T_err" }, rel: ">=", rhs: -3.0 },
        { expr: { kind: "var", name: "T_err" }, rel: "<=", rhs: 3.0 },
      ] satisfies NonlinearConstraint[],
      maxDepth: 12,
    });

    assert.strictEqual(closedLoopRes.verified, true, closedLoopRes.summary);
    assert.strictEqual(closedLoopRes.status, "SAFE");
    assert.ok(closedLoopRes.invariant && closedLoopRes.invariant.length > 0);
    assert.strictEqual(closedLoopRes.counterexample, undefined);
    assert.match(closedLoopRes.digest, /^[0-9a-f]{64}$/);
    assert.strictEqual(closedLoopRes.manifest.compositeRootHash, closedLoopRes.digest);
    assert.strictEqual(closedLoopRes.manifest.isCertifiedCompliant, true);
    assert.strictEqual(closedLoopRes.manifest.items[0]?.verificationStatus, "CERTIFIED_SAFE");
    assertTamperRejected(closedLoopRes.manifest);
  });

  it("Test 2: SysML v2 + PSCAD Plant + Verified Fortran Controller -> Safe & Unsafe/Falsified Cases", () => {
    // 1. Extract PSCAD IBR plant reachability envelope (passivity + IEEE 2800 dq ride-through)
    const pscadNetlist = makeBaseIbrNetlist();
    const pscadEnvelope = exportPscadPlantReachabilityEnvelope("IBR_GRID_PLANT", pscadNetlist, {
      passivity: { scrInterval: [4.0, 10.0], xrInterval: [4.0, 10.0], controlDelaySec: 30e-6 },
      rideThrough: { phaseJumpDeg: 15, lvrtVoltagePu: 0.25, hvrtVoltagePu: 1.2, horizonSec: 0.04 },
    });
    assert.strictEqual(pscadEnvelope.sourceLanguage, "pscad");
    assert.strictEqual(pscadEnvelope.isCertifiedSafe, true);
    assert.ok(pscadEnvelope.stateBounds["delta_rad"] !== undefined);
    assert.ok((pscadEnvelope.passivityMargin ?? 0) > 0);
    assert.ok((pscadEnvelope.cctLowerBoundSec ?? 0) > 0);
    assert.match(pscadEnvelope.proofDigest ?? "", /^[0-9a-f]{64}$/);

    const sysmlIbrRequirement: AssumeGuaranteeContract = {
      name: "Ieee2800IbrClosedLoopReq",
      assumptions: [],
      guarantees: ["delta_rad >= -1.4", "delta_rad <= 1.4", "cmd_iq >= -1.25", "cmd_iq <= 1.25"],
    };

    // 2. Safe Fortran UDM controller (bounded gain K = 0.5D0 within converter saturation +/-1.25 pu)
    const safeFortranSrc = `
#STORAGE REAL:1 INTEGER:0
SUBROUTINE IBR_SAFE_CTRL(delta_rad, cmd_iq)
  IMPLICIT NONE
  REAL*8, INTENT(IN) :: delta_rad
  REAL*8, INTENT(OUT) :: cmd_iq
  IF (TIMEZERO) THEN
    STORF(NSTORF) = 0.0D0
  END IF
  cmd_iq = 0.5D0 * delta_rad
  STORF(NSTORF) = cmd_iq
  NSTORF = NSTORF + 1
END SUBROUTINE IBR_SAFE_CTRL
`;

    const safeUdmReport = verifyFortranUdmSafety(safeFortranSrc, {
      inputBounds: { delta_rad: [-1.0, 1.0] },
    });
    assert.strictEqual(safeUdmReport.isCertifiedSafe, true);
    assert.strictEqual(safeUdmReport.reentrancyHazards.length, 0);

    const safeFortranContract = exportFortranExternalContract(safeFortranSrc, {
      inputBounds: { delta_rad: [-1.0, 1.0] },
    });
    assert.strictEqual(safeFortranContract.sourceLanguage, "fortran");
    assert.strictEqual(safeFortranContract.routineName, "IBR_SAFE_CTRL");
    assert.strictEqual(safeFortranContract.isCertifiedSafe, true);
    const safeOut = safeFortranContract.outputs[0];
    assert.ok(safeOut !== undefined && safeOut.name === "cmd_iq");
    assert.strictEqual(safeOut.low, -0.5);
    assert.strictEqual(safeOut.high, 0.5);
    assert.ok((safeOut.maxFloatError ?? 1) < 1e-10);

    const deltaPlantBound = pscadEnvelope.stateBounds["delta_rad"]!;
    const deltaFortranIn = safeFortranContract.inputs.find((inp) => inp.name === "delta_rad")!;
    const safeRefinement = FormalRefinementProver.proveHierarchicalRefinement({
      parentRequirement: {
        id: "SYS_IBR_01",
        name: sysmlIbrRequirement.name,
        require: sysmlIbrRequirement.guarantees,
      },
      childGuarantees: [
        {
          id: "PSCAD_IBR",
          name: pscadEnvelope.systemName,
          guarantee: [`delta_rad >= ${deltaPlantBound.low}`, `delta_rad <= ${deltaPlantBound.high}`],
        },
        {
          id: "FORTRAN_CTRL",
          name: safeFortranContract.routineName,
          assume: [`delta_rad >= ${deltaFortranIn.low}`, `delta_rad <= ${deltaFortranIn.high}`],
          guarantee: [
            `cmd_iq >= ${safeOut.low - (safeOut.maxFloatError ?? 0)}`,
            `cmd_iq <= ${safeOut.high + (safeOut.maxFloatError ?? 0)}`,
          ],
        },
      ],
    });
    assert.strictEqual(safeRefinement.status, "PROVED", safeRefinement.summary);
    assert.strictEqual(safeRefinement.isRefined, true);

    const safeComposition = MultiDomainContractBridge.verifyMultiDomainComposition(sysmlIbrRequirement, [
      pscadEnvelope,
      safeFortranContract,
    ]);
    assert.strictEqual(safeComposition.isCertifiedSafe, true, safeComposition.summary);
    assert.strictEqual(safeComposition.domainViolations.length, 0);
    assert.ok(safeComposition.domainsEvaluated.includes("sysml"));
    assert.ok(safeComposition.domainsEvaluated.includes("pscad"));
    assert.ok(safeComposition.domainsEvaluated.includes("fortran"));
    assertTamperRejected(safeComposition.manifest);

    const safeFloatErr = safeOut.maxFloatError ?? 0;
    const safeClosedLoop = verifyClosedLoopControllerPlant({
      name: "SysML_PSCAD_Fortran_SafeClosedLoop",
      controller: {
        name: safeFortranContract.routineName,
        inputs: ["delta_rad"],
        outputs: ["cmd_iq"],
        assumptions: [
          { expr: { kind: "var", name: "cmd_iq" }, rel: ">=", rhs: safeOut.low - safeFloatErr },
          { expr: { kind: "var", name: "cmd_iq" }, rel: "<=", rhs: safeOut.high + safeFloatErr },
        ],
        transition: [],
      },
      plant: {
        name: pscadEnvelope.systemName,
        inputs: ["cmd_iq"],
        states: ["delta_rad"],
        init: [{ expr: { kind: "var", name: "delta_rad" }, rel: "==", rhs: 0 }],
        transition: [
          {
            // Discretized dq-frame phase-angle loop: delta_rad' = 0.8 * delta_rad + 0.2 * cmd_iq
            expr: {
              kind: "sub",
              left: { kind: "var", name: "delta_rad_prime" },
              right: {
                kind: "add",
                left: { kind: "mul", left: { kind: "const", value: 0.8 }, right: { kind: "var", name: "delta_rad" } },
                right: { kind: "mul", left: { kind: "const", value: 0.2 }, right: { kind: "var", name: "cmd_iq" } },
              },
            },
            rel: "==",
            rhs: 0,
          },
        ],
      },
      safetyInvariant: [
        { expr: { kind: "var", name: "delta_rad" }, rel: ">=", rhs: -1.4 },
        { expr: { kind: "var", name: "delta_rad" }, rel: "<=", rhs: 1.4 },
      ],
      maxDepth: 12,
    });

    assert.strictEqual(safeClosedLoop.verified, true, safeClosedLoop.summary);
    assert.strictEqual(safeClosedLoop.status, "SAFE");
    assert.ok(safeClosedLoop.invariant && safeClosedLoop.invariant.length > 0);
    assert.strictEqual(safeClosedLoop.counterexample, undefined);
    assert.strictEqual(safeClosedLoop.manifest.isCertifiedCompliant, true);
    assert.strictEqual(safeClosedLoop.manifest.items[0]?.verificationStatus, "CERTIFIED_SAFE");
    assertTamperRejected(safeClosedLoop.manifest);

    // 3. Gain/saturation-violating unsafe Fortran controller (K = 25.0D0 -> exceeds Imax = 1.25 pu even within PSCAD delta_rad envelope)
    const unsafeFortranSrc = `
#STORAGE REAL:1 INTEGER:0
SUBROUTINE IBR_UNSAFE_CTRL(delta_rad, cmd_iq)
  IMPLICIT NONE
  REAL*8, INTENT(IN) :: delta_rad
  REAL*8, INTENT(OUT) :: cmd_iq
  IF (TIMEZERO) THEN
    STORF(NSTORF) = 0.0D0
  END IF
  cmd_iq = 25.0D0 * delta_rad
  STORF(NSTORF) = cmd_iq
  NSTORF = NSTORF + 1
END SUBROUTINE IBR_UNSAFE_CTRL
`;

    const unsafeFortranContract = exportFortranExternalContract(unsafeFortranSrc, {
      inputBounds: { delta_rad: [-1.0, 1.0] },
    });
    const unsafeOut = unsafeFortranContract.outputs[0];
    assert.ok(unsafeOut !== undefined && unsafeOut.name === "cmd_iq");
    assert.strictEqual(unsafeOut.low, -25.0);
    assert.strictEqual(unsafeOut.high, 25.0);

    // SysML v2 multi-domain composition detects saturation violation (|25 * delta_rad| > 1.25) and emits FALSIFIED manifest
    const unsafeComposition = MultiDomainContractBridge.verifyMultiDomainComposition(sysmlIbrRequirement, [
      pscadEnvelope,
      unsafeFortranContract,
    ]);
    assert.strictEqual(unsafeComposition.isCertifiedSafe, false);
    assert.ok(unsafeComposition.domainViolations.length >= 1);
    assert.strictEqual(unsafeComposition.manifest.isCertifiedCompliant, false);
    assert.ok(unsafeComposition.manifest.items.some((item) => item.verificationStatus === "FALSIFIED"));
    assertTamperRejected(unsafeComposition.manifest);

    // Closed-loop CHC/Spacer check under saturated overdrive u = unsafeOut.high (25.0) falsifies delta_rad <= 1.4
    const unsafeClosedLoop = verifyClosedLoopControllerPlant({
      name: "SysML_PSCAD_Fortran_UnsafeClosedLoop",
      controller: {
        name: unsafeFortranContract.routineName,
        outputs: ["cmd_iq"],
        transition: [{ expr: { kind: "var", name: "cmd_iq" }, rel: "==", rhs: unsafeOut.high }],
      },
      plant: {
        name: pscadEnvelope.systemName,
        inputs: ["cmd_iq"],
        states: ["delta_rad"],
        init: [
          { expr: { kind: "var", name: "delta_rad" }, rel: "==", rhs: 0 },
          { expr: { kind: "var", name: "cmd_iq" }, rel: "==", rhs: unsafeOut.high },
        ],
        transition: [
          {
            // Discretized dq-frame phase-angle loop driven by over-gain command: delta_rad' = 0.8 * delta_rad + 0.4 * cmd_iq
            // Step 0: delta_rad = 0, cmd_iq = 25.0 -> Step 1: delta_rad = 10.0 > 1.4 (FALSIFIED)
            expr: {
              kind: "sub",
              left: { kind: "var", name: "delta_rad_prime" },
              right: {
                kind: "add",
                left: { kind: "mul", left: { kind: "const", value: 0.8 }, right: { kind: "var", name: "delta_rad" } },
                right: { kind: "mul", left: { kind: "const", value: 0.4 }, right: { kind: "var", name: "cmd_iq" } },
              },
            },
            rel: "==",
            rhs: 0,
          },
        ],
      },
      safetyInvariant: [
        { expr: { kind: "var", name: "delta_rad" }, rel: ">=", rhs: -1.4 },
        { expr: { kind: "var", name: "delta_rad" }, rel: "<=", rhs: 1.4 },
      ],
      maxDepth: 8,
    });

    assert.strictEqual(
      unsafeClosedLoop.verified,
      false,
      `Expected UNSAFE, got ${unsafeClosedLoop.status}: ${unsafeClosedLoop.summary}`,
    );
    assert.strictEqual(unsafeClosedLoop.status, "UNSAFE");
    assert.ok(unsafeClosedLoop.counterexample && unsafeClosedLoop.counterexample.length >= 1);
    assert.match(unsafeClosedLoop.digest, /^[0-9a-f]{64}$/);
    assert.strictEqual(unsafeClosedLoop.manifest.isCertifiedCompliant, false);
    assert.strictEqual(unsafeClosedLoop.manifest.items[0]?.verificationStatus, "FALSIFIED");
    assertTamperRejected(unsafeClosedLoop.manifest);
  });
});
