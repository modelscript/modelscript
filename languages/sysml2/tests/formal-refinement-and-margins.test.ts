// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  type ExternalRoutineContract,
  type OptimizationDispatchEnvelope,
  type PlantReachabilityEnvelope,
} from "@modelscript/formal";
import { ProofManifestGenerator } from "@modelscript/runtime";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  checkFormulasSatisfiability,
  evaluateTradeStudyMargins,
  extractMucAndVacuity,
  lowerBoundedQuantifiers,
  MultiDomainContractBridge,
  proveHierarchicalRefinement,
  verifyParametricMargins,
  verifySysML2AnalysisMargins,
  type AssumeGuaranteeContract,
} from "../src/index.js";

describe("Wave 1 Track L2 — Formal Refinement, Quantifiers, Parametric Margins & Multi-Domain Digital Thread", () => {
  describe("1. Hierarchical Requirement Refinement (DPLL(T), NLSAT & SpacerEngine)", () => {
    it("proves hierarchical refinement when child guarantees and connections entail parent requirements", () => {
      const result = proveHierarchicalRefinement({
        parentRequirement: {
          id: "SYS_PWR_01",
          name: "SystemPowerAndThermalSafety",
          assume: ["ambientTemp >= 20", "ambientTemp <= 40"],
          require: ["totalPower <= 500", "busVoltage >= 22", "thermalHeadroom >= 10"],
        },
        childGuarantees: [
          {
            id: "PSU_01",
            name: "PowerSupplyUnit",
            assume: ["ambientTemp >= 20", "ambientTemp <= 40"],
            guarantee: ["psuVoltage >= 24", "psuVoltage <= 28", "psuPower <= 300"],
          },
          {
            id: "AVIONICS_01",
            name: "AvionicsLoad",
            guarantee: ["avionicsPower <= 150", "junctionTemp <= 75"],
          },
        ],
        connections: [
          "totalPower == psuPower + avionicsPower",
          "busVoltage == psuVoltage - 1.5",
          "thermalHeadroom == 90 - junctionTemp",
        ],
      });

      assert.strictEqual(result.status, "PROVED");
      assert.strictEqual(result.isRefined, true);
      assert.strictEqual(result.isVacuous, false);
      assert.strictEqual(result.checkedObligations, 3);
      assert.strictEqual(result.provedObligations.length, 3);
      assert.strictEqual(result.counterexample, undefined);
    });

    it("produces a concrete counterexample witness when child guarantees fail to entail parent requirement", () => {
      const result = proveHierarchicalRefinement({
        parentRequirement: {
          id: "SYS_MASS_01",
          name: "PayloadMassLimit",
          require: ["totalMass <= 100"],
        },
        childGuarantees: [
          {
            id: "STR_01",
            name: "Structure",
            guarantee: ["structMass >= 40", "structMass <= 65"],
          },
          {
            id: "BAT_01",
            name: "Battery",
            guarantee: ["batMass >= 30", "batMass <= 50"],
          },
        ],
        connections: ["totalMass == structMass + batMass"],
      });

      assert.strictEqual(result.status, "COUNTEREXAMPLE");
      assert.strictEqual(result.isRefined, false);
      assert.ok(result.counterexample !== undefined);
      assert.strictEqual(result.counterexample.violatedRequirement, "totalMass <= 100");
      const w = result.counterexample.witness;
      assert.ok((w["structMass"] ?? 0) >= 40 - 1e-4 && (w["structMass"] ?? 0) <= 65 + 1e-4);
      assert.ok((w["batMass"] ?? 0) >= 30 - 1e-4 && (w["batMass"] ?? 0) <= 50 + 1e-4);
      assert.ok(
        (w["totalMass"] ?? 0) > 100 - 1e-4,
        `Expected totalMass > 100 in counterexample, got ${w["totalMass"]}`,
      );
    });

    it("handles nonlinear polynomial refinement via NLSAT / DPLL(T)", () => {
      // Child guarantees circle radius <= 1: x^2 + y^2 <= 1; Parent requires |x + y| <= 2 (in fact x + y <= 1.5 > sqrt(2))
      const proved = proveHierarchicalRefinement({
        parentRequirement: {
          id: "NL_SAFE",
          name: "PolynomialEnvelope",
          require: ["x^2 + y^2 <= 4"],
        },
        childGuarantees: [
          {
            id: "C_X",
            name: "XBound",
            guarantee: ["x >= -1", "x <= 1"],
          },
          {
            id: "C_Y",
            name: "YBound",
            guarantee: ["y >= -1", "y <= 1"],
          },
        ],
      });

      assert.strictEqual(proved.status, "PROVED");
      assert.strictEqual(proved.isRefined, true);
    });

    it("proves and falsifies inductive stateful requirement refinement via SpacerEngine", () => {
      const safeResult = proveHierarchicalRefinement({
        parentRequirement: {
          id: "INV_SAFE",
          name: "StateInvariant",
          require: ["soc >= 10", "soc <= 100"],
        },
        childGuarantees: [
          {
            id: "BMS",
            name: "BatteryManager",
            guarantee: ["soc_next <= 95", "soc_next >= 20"],
          },
        ],
        inductiveModel: {
          stateVars: ["soc"],
          initConstraints: ["soc >= 50", "soc <= 80"],
          transitionConstraints: ["soc_next >= 20", "soc_next <= 95"],
        },
      });

      assert.strictEqual(safeResult.status, "PROVED");
      assert.strictEqual(safeResult.solverUsed, "spacer");
      assert.strictEqual(safeResult.isRefined, true);

      const unsafeResult = proveHierarchicalRefinement({
        parentRequirement: {
          id: "INV_UNSAFE",
          name: "StrictStateBound",
          require: ["charge <= 80"],
        },
        childGuarantees: [],
        inductiveModel: {
          stateVars: ["charge"],
          initConstraints: ["charge == 70"],
          transitionConstraints: ["charge_next == charge + 10"],
        },
      });

      assert.strictEqual(unsafeResult.status, "COUNTEREXAMPLE");
      assert.strictEqual(unsafeResult.solverUsed, "spacer");
      assert.strictEqual(unsafeResult.isRefined, false);
      assert.ok((unsafeResult.inductiveTrace?.length ?? 0) >= 2);
    });
  });

  describe("2. Minimal Unsatisfiable Core (MUC) Extraction & Vacuity Detection", () => {
    it("extracts an irreducible MUC from conflicting requirements while excluding consistent bystanders", () => {
      const mucRes = extractMucAndVacuity([
        { id: "R1_MassMin", require: "mass >= 50" },
        { id: "R2_MassMax", require: "mass <= 40" }, // conflicts with R1
        { id: "R3_PowerOk", require: "power >= 10 and power <= 100" }, // consistent
        { id: "R4_TempOk", require: "temp <= 85" }, // consistent
        { id: "R5_VoltageOk", require: "voltage >= 12 and voltage <= 24" }, // consistent
      ]);

      assert.strictEqual(mucRes.isConsistent, false);
      assert.strictEqual(mucRes.status, "INCONSISTENT");
      assert.deepStrictEqual(mucRes.minimalUnsatCore.sort(), ["R1_MassMin", "R2_MassMax"]);
    });

    it("extracts multi-constraint transitive MUC across coupled equations", () => {
      const mucRes = extractMucAndVacuity([
        { id: "R_A", require: "a >= 10" },
        { id: "R_B", require: "b >= 15" },
        { id: "R_Sum", require: "total == a + b" },
        { id: "R_Cap", require: "total <= 20" },
        { id: "R_Unrelated", require: "humidity >= 0 and humidity <= 100" },
      ]);

      assert.strictEqual(mucRes.isConsistent, false);
      assert.deepStrictEqual(mucRes.minimalUnsatCore.sort(), ["R_A", "R_B", "R_Cap", "R_Sum"].sort());
      assert.ok(!mucRes.minimalUnsatCore.includes("R_Unrelated"));
    });

    it("detects vacuous unsatisfiable assume preconditions and redundant requirements", () => {
      const res = extractMucAndVacuity([
        {
          id: "R_VacuousAssume",
          assume: "mode >= 5 and mode <= 2",
          require: "thrust >= 1000",
        },
        {
          id: "R_Strong",
          require: "speed >= 10 and speed <= 50",
        },
        {
          id: "R_Redundant",
          require: "speed <= 60", // strictly entailed by R_Strong
        },
      ]);

      assert.strictEqual(res.isConsistent, true);
      const vacAssume = res.vacuousRequirements.find((v) => v.id === "R_VacuousAssume");
      assert.ok(vacAssume !== undefined);
      assert.strictEqual(vacAssume.reason, "unsatisfiable_assumption");

      const redundant = res.redundantRequirements.find((r) => r.id === "R_Redundant");
      assert.ok(redundant !== undefined);
      assert.ok(redundant.entailedBy.includes("R_Strong"));
    });
  });

  describe("3. Bounded Quantifier Lowering (forall / exists over [lo..hi])", () => {
    it("lowers forall and exists expressions into conjunctions and disjunctions", () => {
      const forallLowered = lowerBoundedQuantifiers("forall(i in 1..3 : cell[i].voltage >= 3.2)");
      assert.strictEqual(forallLowered.quantifierKind, "forall");
      assert.strictEqual(forallLowered.instanceCount, 3);
      assert.strictEqual(forallLowered.expandedInstances.length, 3);
      assert.ok(forallLowered.loweredExpression.includes("cell_1.voltage >= 3.2"));
      assert.ok(forallLowered.loweredExpression.includes("cell_3.voltage >= 3.2"));
      assert.ok(forallLowered.loweredExpression.includes(" and "));

      const existsLowered = lowerBoundedQuantifiers("exists(k in 0..2 : node[k] == 1)");
      assert.strictEqual(existsLowered.quantifierKind, "exists");
      assert.strictEqual(existsLowered.instanceCount, 3);
      assert.ok(existsLowered.loweredExpression.includes("node_0 == 1"));
      assert.ok(existsLowered.loweredExpression.includes("node_2 == 1"));
      assert.ok(existsLowered.loweredExpression.includes(" or "));

      const emptyForall = lowerBoundedQuantifiers("forall(i in 5..2 : x[i] > 0)");
      assert.strictEqual(emptyForall.loweredExpression, "true");
    });

    it("verifies quantified refinement and detects quantified counterexamples via DPLL(T)/NLSAT", () => {
      const proved = proveHierarchicalRefinement({
        parentRequirement: {
          id: "PACK_CELL_SAFETY",
          name: "AllCellsSafe",
          require: ["forall(i in 1..3 : cell[i].v >= 3.0 and cell[i].v <= 4.2)"],
        },
        childGuarantees: [
          {
            id: "CELL_MONITOR",
            name: "CellMonitor",
            guarantee: ["forall(k in 1..3 : cell[k].v >= 3.3 and cell[k].v <= 4.1)"],
          },
        ],
      });

      assert.strictEqual(proved.status, "PROVED");
      assert.strictEqual(proved.isRefined, true);

      // Quantified exists check: at least one redundant channel >= 50
      const existsSat = checkFormulasSatisfiability([
        "ch_1 <= 10",
        "ch_2 >= 60 and ch_2 <= 80",
        "ch_3 <= 20",
        "exists(i in 1..3 : ch[i] >= 50)",
      ]);
      assert.strictEqual(existsSat.status, "SAT");

      const existsUnsat = checkFormulasSatisfiability([
        "ch_1 <= 10",
        "ch_2 <= 30",
        "ch_3 <= 20",
        "exists(i in 1..3 : ch[i] >= 50)",
      ]);
      assert.strictEqual(existsUnsat.status, "UNSAT");
    });
  });

  describe("4. Parametric Worst-Case Margin Verification (P-Box, ConstrainedZonotope, HC4)", () => {
    it("computes tight worst-case mass, power, thermal, and latency margins using ConstrainedZonotope + HC4 + PBox", () => {
      const report = verifyParametricMargins({
        analysisName: "UAVAvionicsBudget",
        parameters: [
          { name: "m_frame", lo: 4.0, hi: 4.5 },
          { name: "m_battery", lo: 2.0, hi: 3.5 },
          { name: "m_payload", lo: 1.5, hi: 3.0 },
          { name: "i_bus", lo: 8.0, hi: 10.0 },
          { name: "v_bus", lo: 24.0, hi: 26.0 },
          { name: "t_amb", lo: 20.0, hi: 35.0 },
          { name: "r_th", lo: 0.12, hi: 0.15 },
          { name: "t_sense", distribution: { kind: "uniform", lo: 1.0, hi: 2.5, numBins: 8 } },
          { name: "t_ctrl", distribution: { kind: "uniform", lo: 2.0, hi: 4.0, numBins: 8 } },
        ],
        // Coupled allocation: battery + payload share a strict 5.0 kg bay constraint!
        // Without ConstrainedZonotope, independent intervals would give max(m_battery + m_payload) = 6.5 kg.
        // With ConstrainedZonotope, max(m_battery + m_payload) = 5.0 kg exactly!
        coupledConstraints: ["m_battery + m_payload <= 5.0"],
        metrics: [
          {
            name: "totalMass",
            category: "mass",
            expression: "m_frame + m_battery + m_payload",
            operator: "<=",
            limit: 10.0,
            unit: "kg",
          },
          {
            name: "peakPower",
            category: "power",
            expression: "v_bus * i_bus",
            operator: "<=",
            limit: 270.0,
            unit: "W",
          },
          {
            name: "junctionTemp",
            category: "thermal",
            expression: "t_amb + v_bus * i_bus * r_th",
            operator: "<=",
            limit: 80.0,
            unit: "degC",
          },
          {
            name: "e2eLatency",
            category: "latency",
            expression: "t_sense + t_ctrl",
            operator: "<=",
            limit: 7.0,
            unit: "ms",
            maxViolationProbability: 0.01,
          },
        ],
      });

      assert.strictEqual(report.isFeasible, true);
      assert.strictEqual(report.allMarginsSatisfied, true);

      const massRes = report.metricResults.find((m) => m.name === "totalMass")!;
      // Exact coupled maximum is 4.5 + 5.0 = 9.5 kg -> margin = 0.5 kg (would fail if wrapped to 11.0 kg!)
      assert.ok(massRes.zonotopeInterval !== undefined);
      assert.ok(
        Math.abs(massRes.zonotopeInterval[1] - 9.5) < 1e-6,
        `Expected zonotope upper 9.5, got ${massRes.zonotopeInterval[1]}`,
      );
      assert.ok(massRes.worstCaseMargin >= 0.49 && massRes.worstCaseMargin <= 0.51);
      assert.strictEqual(massRes.satisfied, true);

      const powerRes = report.metricResults.find((m) => m.name === "peakPower")!;
      assert.ok(powerRes.worstCaseValue >= 260 - 1e-6 && powerRes.worstCaseValue <= 260 + 1e-4);
      assert.strictEqual(powerRes.satisfied, true);

      const thermalRes = report.metricResults.find((m) => m.name === "junctionTemp")!;
      // 35 + 260 * 0.15 = 74 <= 80
      assert.ok(thermalRes.worstCaseValue <= 74.05);
      assert.strictEqual(thermalRes.satisfied, true);

      const latencyRes = report.metricResults.find((m) => m.name === "e2eLatency")!;
      assert.strictEqual(latencyRes.satisfied, true);
      assert.strictEqual(latencyRes.probabilisticVerdict?.kind, "proven");
      assert.strictEqual(latencyRes.probViolationBounds[1], 0);
    });

    it("evaluates trade study alternatives and extracts analysis specs from SysML v2 source", () => {
      const tradeReport = evaluateTradeStudyMargins("PropulsionTrade", [
        {
          alternativeId: "Alt_HeavyMotor",
          analysisName: "HeavyMotorAnalysis",
          parameters: [
            { name: "m_motor", lo: 6.0, hi: 6.8 },
            { name: "m_esc", lo: 1.5, hi: 2.0 },
          ],
          metrics: [
            {
              name: "propMass",
              category: "mass",
              expression: "m_motor + m_esc",
              operator: "<=",
              limit: 8.5, // fails since worst-case = 8.8
            },
          ],
        },
        {
          alternativeId: "Alt_LightMotor",
          analysisName: "LightMotorAnalysis",
          parameters: [
            { name: "m_motor", lo: 4.5, hi: 5.0 },
            { name: "m_esc", lo: 1.2, hi: 1.6 },
          ],
          metrics: [
            {
              name: "propMass",
              category: "mass",
              expression: "m_motor + m_esc",
              operator: "<=",
              limit: 8.5, // passes with worst-case = 6.6, margin = 1.9
            },
          ],
        },
      ]);

      assert.strictEqual(tradeReport.recommendedAlternativeId, "Alt_LightMotor");
      assert.deepStrictEqual(tradeReport.certifiedSafeAlternatives, ["Alt_LightMotor"]);
      assert.strictEqual(tradeReport.evaluations[0]!.alternativeId, "Alt_LightMotor");
      assert.strictEqual(tradeReport.evaluations[0]!.rank, 1);

      const sysmlSrc = `
        package MarginDemo {
          analysis def ThermalMassAnalysis {
            attribute m_core = 3.0..3.5;
            attribute m_shell = 1.0..1.5;
            attribute totalMass = m_core + m_shell;
            require constraint { totalMass <= 5.5 }
          }
        }
      `;
      const reports = verifySysML2AnalysisMargins(sysmlSrc);
      assert.strictEqual(reports.length, 1);
      assert.strictEqual(reports[0]!.analysisName, "ThermalMassAnalysis");
      assert.strictEqual(reports[0]!.allMarginsSatisfied, true);
      assert.ok(Math.abs(reports[0]!.minWorstCaseMargin - 0.5) < 1e-6);
    });
  });

  describe("5. Extended Multi-Domain Contract Bridge & DigitalThreadProofManifest", () => {
    it("composes SysML, Modelica, CAD/FEA, PSS/E, PSCAD, AMPL, C, and Fortran contracts and emits a valid SHA-256 manifest", () => {
      const sysmlReq: AssumeGuaranteeContract = {
        name: "MicrogridDigitalThreadReq",
        assumptions: ["ambientTemp >= -10", "ambientTemp <= 45", "loadDemandMW >= 40", "loadDemandMW <= 60"],
        guarantees: [
          "busVoltagePu >= 0.95",
          "busVoltagePu <= 1.05",
          "cctLowerBoundSec >= 0.12",
          "passivityMargin >= 0.05",
          "dispatchPowerMW >= 45",
          "controlTorqueNm <= 500",
          "bracketStressPa <= 180000000",
        ],
      };

      const amplDispatch: OptimizationDispatchEnvelope = {
        sourceLanguage: "ampl",
        modelName: "MicrogridED",
        setpoints: { dispatchPowerMW: 52 },
        uncertaintyBox: { loadDemandMW: { low: 40, high: 60 } },
        activeLimits: [{ name: "genCap", expr: "dispatchPowerMW <= 80", slack: 28 }],
        kktGap: 1e-7,
        isCertifiedOptimal: true,
        isRobustlyFeasible: true,
      };

      const psseEnvelope: PlantReachabilityEnvelope = {
        sourceLanguage: "psse",
        systemName: "GridBus14",
        stateBounds: { busVoltagePu: { low: 0.97, high: 1.03 } },
        safetyMargins: { thermalMargin: 0.2 },
        cctLowerBoundSec: 0.18,
        isCertifiedSafe: true,
      };

      const pscadEnvelope: PlantReachabilityEnvelope = {
        sourceLanguage: "pscad",
        systemName: "InverterEMT",
        stateBounds: { harmonicThd: { low: 0.01, high: 0.03 } },
        safetyMargins: { phaseMarginDeg: 42 },
        passivityMargin: 0.12,
        isCertifiedSafe: true,
      };

      const cRoutine: ExternalRoutineContract = {
        routineName: "pid_torque_limiter",
        sourceLanguage: "c",
        inputs: [{ name: "ambientTemp", low: -10, high: 45 }],
        outputs: [{ name: "controlTorqueNm", low: 100, high: 450, maxFloatError: 0.5 }],
        relationalBounds: [],
        assumptions: [],
        guarantees: [],
        isCertifiedSafe: true,
      };

      const fortranRoutine: ExternalRoutineContract = {
        routineName: "rk4_thermal_step",
        sourceLanguage: "fortran",
        inputs: [{ name: "ambientTemp", low: -10, high: 45 }],
        outputs: [{ name: "shaftForceN", low: 200, high: 1100, maxFloatError: 1e-3 }],
        relationalBounds: [],
        assumptions: [],
        guarantees: [],
        isCertifiedSafe: true,
      };

      const modelicaContract = MultiDomainContractBridge.fromModelicaPort({
        subsystemName: "Drivetrain",
        portName: "shaft",
        variableName: "force",
        peakLoadMagnitude: 1200,
        operatingTempRange: [-10, 45],
        tempVar: "ambientTemp",
      });

      const feaContract = MultiDomainContractBridge.fromFeaBoundary({
        componentName: "MountBracket",
        appliedForceVar: "Drivetrain.shaft.force",
        maxAllowableForce: 1500,
        yieldStressPa: 250e6,
        safetyFactor: 1.5,
        stressVar: "bracketStressPa",
      });

      const result = MultiDomainContractBridge.verifyMultiDomainComposition(
        sysmlReq,
        [amplDispatch, psseEnvelope, pscadEnvelope, cRoutine, fortranRoutine, modelicaContract, feaContract],
        { gitCommitSha: "test-sha-l2" },
      );

      assert.strictEqual(result.isCertifiedSafe, true);
      assert.strictEqual(result.domainViolations.length, 0);
      for (const dom of ["sysml", "ampl", "psse", "pscad", "c", "fortran", "modelica", "cad_fea"] as const) {
        assert.ok(result.domainsEvaluated.includes(dom), `Expected domain '${dom}' in domainsEvaluated`);
      }

      assert.strictEqual(result.manifest.signatureAlgorithm, "sha256");
      assert.strictEqual(result.manifest.isCertifiedCompliant, true);
      assert.strictEqual(result.digest, result.manifest.compositeRootHash);

      const verifyRes = ProofManifestGenerator.verifyManifest(result.manifest);
      assert.strictEqual(verifyRes.isValid, true);

      // Tampering with manifest item must fail verification
      const tampered = structuredClone(result.manifest);
      tampered.items[0]!.sha256 = "0".repeat(64);
      assert.strictEqual(ProofManifestGenerator.verifyManifest(tampered).isValid, false);
    });

    it("detects violations when float error or uncertified extended-domain envelopes breach system requirements", () => {
      const sysmlReq: AssumeGuaranteeContract = {
        name: "StrictTorqueAndGridReq",
        assumptions: ["ambientTemp >= 0", "ambientTemp <= 40"],
        guarantees: ["controlTorqueNm <= 450", "busVoltagePu <= 1.05"],
      };

      const cRoutineBadFloat: ExternalRoutineContract = {
        routineName: "unsafe_controller",
        sourceLanguage: "c",
        inputs: [{ name: "ambientTemp", low: 0, high: 40 }],
        // 449 + 5 = 454 > 450!
        outputs: [{ name: "controlTorqueNm", low: 100, high: 449, maxFloatError: 5.0 }],
        relationalBounds: [],
        assumptions: [],
        guarantees: [],
        isCertifiedSafe: true,
      };

      const psseUncertified: PlantReachabilityEnvelope = {
        sourceLanguage: "psse",
        systemName: "GridBus9",
        stateBounds: { busVoltagePu: { low: 0.96, high: 1.08 } },
        safetyMargins: { voltageMargin: -0.03 },
        isCertifiedSafe: false,
      };

      const res = MultiDomainContractBridge.verifyMultiDomainComposition(sysmlReq, [cRoutineBadFloat, psseUncertified]);

      assert.strictEqual(res.isCertifiedSafe, false);
      assert.ok(res.domainViolations.some((v) => v.domain === "psse"));
      assert.ok(res.domainViolations.some((v) => v.domain === "sysml"));
      assert.strictEqual(res.manifest.isCertifiedCompliant, false);
      assert.strictEqual(ProofManifestGenerator.verifyManifest(res.manifest).isValid, true);
    });
  });
});
