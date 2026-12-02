// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert";
import { describe, it } from "node:test";
import type {
  DigitalThreadCoVerificationReport,
  ExternalRoutineContract,
  OptimizationDispatchEnvelope,
  PlantReachabilityEnvelope,
} from "../src/formal/cross_language_contracts.js";
import {
  PolyglotHigherVerifier,
  verifyDispatchPhysicsSafety,
  verifyExternalRoutineEquivalence,
} from "../src/formal/polyglot_higher_verifier.js";
import { ProofManifestGenerator } from "../src/formal/proof_manifest.js";

describe("Wave 0 Track R4: Cross-Language Verification Contracts & Co-Verification", () => {
  describe("1. verifyDispatchPhysicsSafety (AMPL -> Modelica/PSCAD/PSS/E)", () => {
    it("certifies an AMPL dispatch strictly enclosed inside a Modelica plant reachability envelope", () => {
      const dispatch: OptimizationDispatchEnvelope = {
        sourceLanguage: "ampl",
        modelName: "IEEE39_RobustOPF",
        setpoints: {
          V_bus1: 1.0,
          P_gen1: 2.5,
          Q_gen1: 0.3,
        },
        uncertaintyBox: {
          V_bus1: { low: -0.02, high: 0.02 },
          P_gen1: { low: -0.15, high: 0.15 },
          Q_gen1: { low: -0.05, high: 0.05 },
        },
        activeLimits: [
          { name: "line_1_2_thermal", expr: "I_12 <= 3.0", slack: 0.25 },
          { name: "gen1_ramp", expr: "P_gen1 <= 3.0", slack: 0.35 },
        ],
        kktGap: 1e-8,
        isCertifiedOptimal: true,
        isRobustlyFeasible: true,
      };

      const gridEnvelope: PlantReachabilityEnvelope = {
        sourceLanguage: "modelica",
        systemName: "IEEE39_EMT_Grid",
        stateBounds: {
          V_bus1: { low: 0.95, high: 1.05 },
          P_gen1: { low: 0.5, high: 3.0 },
          Q_gen1: { low: -0.5, high: 0.8 },
        },
        safetyMargins: {
          thermalMargin: 0.18,
          voltageStabilityMargin: 0.03,
        },
        cctLowerBoundSec: 0.16,
        passivityMargin: 0.08,
        isCertifiedSafe: true,
      };

      // Verify JSON round-trip serializability of contracts
      const roundTrippedDispatch = JSON.parse(JSON.stringify(dispatch)) as OptimizationDispatchEnvelope;
      const roundTrippedGrid = JSON.parse(JSON.stringify(gridEnvelope)) as PlantReachabilityEnvelope;

      const report = verifyDispatchPhysicsSafety(roundTrippedDispatch, roundTrippedGrid, {
        maxKktGap: 1e-6,
        minCctSec: 0.12,
        minPassivityMargin: 0.05,
        requiredSafetyMargins: { thermalMargin: 0.1, voltageStabilityMargin: 0.02 },
      });

      const baseReport: DigitalThreadCoVerificationReport = report;
      assert.strictEqual(baseReport.verified, true);
      assert.strictEqual(baseReport.status, "CERTIFIED_SAFE");
      assert.strictEqual(report.violations.length, 0);
      assert.deepStrictEqual(report.violatingVariables, []);
      assert.deepStrictEqual(report.violatingMargins, []);
      assert.strictEqual(report.checkedEnclosures["V_bus1"]?.satisfied, true);
      assert.strictEqual(report.checkedEnclosures["P_gen1"]?.satisfied, true);
      assert.strictEqual(report.checkedEnclosures["Q_gen1"]?.satisfied, true);
      assert.match(report.digest, /^[0-9a-f]{64}$/);
      assert.strictEqual(report.manifest.compositeRootHash, report.digest);
      assert.strictEqual(report.manifest.isCertifiedCompliant, true);
      assert.strictEqual(ProofManifestGenerator.verifyManifest(report.manifest).isValid, true);
    });

    it("detects exact violating variables when dispatch setpoint + uncertainty box exceeds or touches stateBounds", () => {
      const dispatch: OptimizationDispatchEnvelope = {
        sourceLanguage: "ampl",
        modelName: "OPF_Overvoltage",
        setpoints: {
          V_bus1: 1.04,
          P_gen1: 2.0,
          f_sys: 60.0,
        },
        uncertaintyBox: {
          V_bus1: { low: -0.01, high: 0.02 }, // [1.03, 1.06] exceeds upper bound 1.05
          P_gen1: { low: -0.1, high: 0.1 }, // [1.9, 2.1] strictly inside [0.5, 3.0]
          f_sys: { low: -0.5, high: 0.2 }, // [59.5, 60.2] touches lower bound 59.5 (not strictly inside)
        },
        activeLimits: [],
        kktGap: 1e-7,
        isCertifiedOptimal: true,
        isRobustlyFeasible: true,
      };

      const gridEnvelope: PlantReachabilityEnvelope = {
        sourceLanguage: "pscad",
        systemName: "HVDC_InverterPlant",
        stateBounds: {
          V_bus1: { low: 0.95, high: 1.05 },
          P_gen1: { low: 0.5, high: 3.0 },
          f_sys: { low: 59.5, high: 60.5 },
        },
        safetyMargins: { converterThermal: 0.12 },
        cctLowerBoundSec: 0.15,
        passivityMargin: 0.04,
        isCertifiedSafe: true,
      };

      const report = verifyDispatchPhysicsSafety(dispatch, gridEnvelope);

      assert.strictEqual(report.verified, false);
      assert.strictEqual(report.status, "VIOLATED");
      assert.ok(report.violatingVariables.includes("V_bus1"));
      assert.ok(report.violatingVariables.includes("f_sys"));
      assert.ok(!report.violatingVariables.includes("P_gen1"));
      assert.ok(report.violations.some((v) => v.code === "STATE_BOUND_VIOLATION" && v.variable === "V_bus1"));
      assert.ok(report.violations.some((v) => v.code === "STATE_BOUND_VIOLATION" && v.variable === "f_sys"));
      assert.match(report.digest, /^[0-9a-f]{64}$/);
      assert.strictEqual(report.manifest.isCertifiedCompliant, false);
      assert.strictEqual(ProofManifestGenerator.verifyManifest(report.manifest).isValid, true);
    });

    it("detects exact violating safety margins, CCT lower bound, passivity margin, and active limit slack", () => {
      const verifier = new PolyglotHigherVerifier();
      const dispatch: OptimizationDispatchEnvelope = {
        sourceLanguage: "ampl",
        modelName: "WeakGrid_Dispatch",
        setpoints: { V_bus1: 1.0 },
        uncertaintyBox: { V_bus1: { low: -0.01, high: 0.01 } },
        activeLimits: [{ name: "bus1_thermal_limit", expr: "S_bus1 <= 1.0", slack: -0.03 }],
        kktGap: 1e-6,
        isCertifiedOptimal: true,
        isRobustlyFeasible: true,
      };

      const gridEnvelope: PlantReachabilityEnvelope = {
        sourceLanguage: "psse",
        systemName: "RegionalTransmissionNet",
        stateBounds: { V_bus1: { low: 0.95, high: 1.05 } },
        safetyMargins: {
          lineThermalMargin: -0.02,
          voltageMargin: 0.04,
        },
        cctLowerBoundSec: 0.08,
        passivityMargin: 0.01,
        isCertifiedSafe: true,
      };

      const report = verifier.verifyDispatchPhysicsSafety(dispatch, gridEnvelope, {
        minCctSec: 0.12,
        minPassivityMargin: 0.05,
      });

      assert.strictEqual(report.verified, false);
      assert.strictEqual(report.status, "VIOLATED");
      assert.deepStrictEqual(report.violatingVariables, []);
      assert.ok(report.violatingMargins.includes("lineThermalMargin"));
      assert.ok(report.violatingMargins.includes("cctLowerBoundSec"));
      assert.ok(report.violatingMargins.includes("passivityMargin"));
      assert.ok(report.violatingMargins.includes("bus1_thermal_limit"));
      assert.ok(!report.violatingMargins.includes("voltageMargin"));
      assert.strictEqual(report.manifest.isCertifiedCompliant, false);
      assert.strictEqual(ProofManifestGenerator.verifyManifest(report.manifest).isValid, true);
    });
  });

  describe("2. verifyExternalRoutineEquivalence (C/Fortran -> Modelica Kernel)", () => {
    it("derives input bounds, checks maxFloatError <= epsilon, certifies kernel equivalence, and emits ProofManifest", () => {
      const contract: ExternalRoutineContract = {
        routineName: "pi_controller_step",
        sourceLanguage: "c",
        inputs: [
          { name: "err", low: -2.0, high: 2.0, unit: "rad/s" },
          { name: "int_state", low: -1.0, high: 1.0, unit: "rad" },
        ],
        outputs: [{ name: "u_cmd", low: -10.0, high: 10.0, maxFloatError: 1e-4, unit: "N*m" }],
        relationalBounds: [{ expr: "u_cmd", relation: "<=", rhs: 10.0 }],
        assumptions: ["isfinite(err)", "isfinite(int_state)"],
        guarantees: ["fabs(u_cmd) <= 10.0"],
        isCertifiedSafe: true,
      };

      const roundTripped = JSON.parse(JSON.stringify(contract)) as ExternalRoutineContract;
      const report = verifyExternalRoutineEquivalence(
        roundTripped,
        "2.5 * err + 1.0 * int_state",
        "2.501 * err + 1.001 * int_state",
        0.01,
      );

      assert.strictEqual(report.verified, true);
      assert.strictEqual(report.status, "CERTIFIED_SAFE");
      assert.deepStrictEqual(report.derivedInputBounds, [
        { variable: "err", min: -2.0, max: 2.0 },
        { variable: "int_state", min: -1.0, max: 1.0 },
      ]);
      assert.strictEqual(report.maxDeclaredFloatError, 1e-4);
      assert.strictEqual(report.equivalenceResult?.verified, true);
      assert.strictEqual(report.violations.length, 0);
      assert.match(report.digest, /^[0-9a-f]{64}$/);
      assert.strictEqual(report.manifest.isCertifiedCompliant, true);
      assert.strictEqual(report.manifest.items.length, 2);
      assert.strictEqual(ProofManifestGenerator.verifyManifest(report.manifest).isValid, true);
    });

    it("rejects equivalence when output maxFloatError exceeds epsilon", () => {
      const contract: ExternalRoutineContract = {
        routineName: "fortran_aero_lookup",
        sourceLanguage: "fortran",
        inputs: [{ name: "alpha", low: -0.3, high: 0.3, unit: "rad" }],
        outputs: [{ name: "cl", low: -1.5, high: 1.5, maxFloatError: 0.05, unit: "1" }],
        relationalBounds: [],
        assumptions: ["abs(alpha) <= 0.3"],
        guarantees: ["abs(cl) <= 1.5"],
        isCertifiedSafe: true,
      };

      const report = verifyExternalRoutineEquivalence(contract, "5.0 * alpha", "5.0 * alpha", 0.01);

      assert.strictEqual(report.verified, false);
      assert.strictEqual(report.status, "RELATIONAL_DRIFT");
      assert.ok(report.violations.some((v) => v.code === "FLOAT_ERROR_EXCEEDS_EPSILON" && v.variable === "cl"));
      assert.strictEqual(report.manifest.isCertifiedCompliant, false);
      assert.strictEqual(ProofManifestGenerator.verifyManifest(report.manifest).isValid, true);
    });

    it("detects RELATIONAL_DRIFT and non-certified contract failures via PolyglotHigherVerifier", () => {
      const verifier = new PolyglotHigherVerifier();
      const contract: ExternalRoutineContract = {
        routineName: "c_torque_limiter",
        sourceLanguage: "c",
        inputs: [{ name: "x", low: 0, high: 10, unit: "N*m" }],
        outputs: [{ name: "y", low: 0, high: 25, maxFloatError: 1e-5, unit: "N*m" }],
        relationalBounds: [],
        assumptions: ["0 <= x && x <= 10"],
        guarantees: ["0 <= y && y <= 25"],
        isCertifiedSafe: false,
      };

      const report = verifier.verifyExternalRoutineEquivalence(contract, "2 * x + 1", "2.3 * x + 1", 0.5);

      assert.strictEqual(report.verified, false);
      assert.strictEqual(report.status, "RELATIONAL_DRIFT");
      assert.ok(report.violations.some((v) => v.code === "CONTRACT_NOT_CERTIFIED_SAFE"));
      assert.ok(report.violations.some((v) => v.code === "RELATIONAL_DRIFT" && v.counterexample !== undefined));
      assert.strictEqual(report.equivalenceResult?.status, "RELATIONAL_DRIFT");
      assert.strictEqual(report.manifest.isCertifiedCompliant, false);
      assert.strictEqual(ProofManifestGenerator.verifyManifest(report.manifest).isValid, true);
    });
  });
});
