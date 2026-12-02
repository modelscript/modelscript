// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert";
import { describe, it } from "node:test";
import {
  formatSIExponents,
  parseUnitDimension,
  PolyglotHigherVerifier,
  verifyClosedLoopControllerPlant,
  verifyDimensionalConsistency,
  verifyKernelEquivalence,
} from "../src/formal/polyglot_higher_verifier.js";
import { ProofManifestGenerator } from "../src/formal/proof_manifest.js";

describe("Track 4: Cross-Language Dimensional, Relational & Closed-Loop Co-Verification", () => {
  describe("1. Dimensional Consistency Verification", () => {
    it("should reject m + s with DIM_MISMATCH and SI exponent formatting, while verifying m / s == velocity", () => {
      // Mismatch case: m + s
      const badRes = verifyDimensionalConsistency(
        {
          distance: "m",
          duration: "s",
          velocity: "m/s",
        },
        [{ target: "velocity", expr: "distance + duration", line: 12 }],
      );

      assert.strictEqual(badRes.verified, false);
      assert.strictEqual(badRes.mismatches.length, 1);
      const diag = badRes.mismatches[0];
      assert.ok(diag);
      assert.strictEqual(diag.code, "DIM_MISMATCH");
      assert.strictEqual(diag.line, 12);
      assert.ok(diag.message.includes("L=1"));
      assert.ok(diag.message.includes("T=1"));

      // Valid case: m / s == velocity
      const goodRes = verifyDimensionalConsistency(
        {
          distance: "m",
          duration: "s",
          velocity: "m/s",
        },
        [{ target: "velocity", expr: "distance / duration", line: 14 }],
      );

      assert.strictEqual(goodRes.verified, true);
      assert.strictEqual(goodRes.mismatches.length, 0);
      assert.deepStrictEqual(goodRes.inferredUnits["velocity"], [1, 0, -1, 0, 0, 0, 0]);
    });

    it("should support compound SI unit strings, powers, unary negation, and LHS unit propagation", () => {
      const accelDim = parseUnitDimension("m/s^2");
      assert.deepStrictEqual(accelDim, [1, 0, -2, 0, 0, 0, 0]);
      assert.deepStrictEqual(parseUnitDimension("kg*m/s^2"), [1, 1, -2, 0, 0, 0, 0]);
      assert.deepStrictEqual(parseUnitDimension("N*m"), [2, 1, -2, 0, 0, 0, 0]);
      assert.deepStrictEqual(parseUnitDimension("1"), [0, 0, 0, 0, 0, 0, 0]);
      assert.strictEqual(formatSIExponents([1, 0, 0, 0, 0, 0, 0]), "[L=1, M=0, T=0, I=0, Θ=0, N=0, J=0]");

      const res = verifyDimensionalConsistency(
        {
          mass: "kg",
          v: "m/s",
          g: "m/s^2",
          h: "m",
          torque: "N*m",
          gain: "1",
        },
        [
          // Kinetic energy inferred & propagated to E_k
          { target: "E_k", expr: "0.5 * mass * v^2", line: 1 },
          // Potential energy with unary negation compared to propagated E_k
          { target: "E_tot", expr: "E_k - (-mass * g * h)", line: 2 },
          // Torque has dimension N*m == J (same as energy)
          { target: "torque", expr: "E_tot * gain", line: 3 },
        ],
      );

      assert.strictEqual(res.verified, true);
      assert.strictEqual(res.mismatches.length, 0);
      assert.deepStrictEqual(res.inferredUnits["E_k"], [2, 1, -2, 0, 0, 0, 0]);
      assert.deepStrictEqual(res.inferredUnits["E_tot"], [2, 1, -2, 0, 0, 0, 0]);
    });

    it("should detect LHS assignment dimensional mismatch on the exact line", () => {
      const res = verifyDimensionalConsistency(
        {
          force: "kg*m/s^2",
          mass: "kg",
          vel: "m/s",
        },
        [
          // Force != mass * velocity (momentum)
          { target: "force", expr: "mass * vel", line: 7 },
        ],
      );

      assert.strictEqual(res.verified, false);
      assert.strictEqual(res.mismatches.length, 1);
      assert.strictEqual(res.mismatches[0]?.code, "DIM_MISMATCH");
      assert.strictEqual(res.mismatches[0]?.line, 7);
      assert.strictEqual(res.mismatches[0]?.operator, "=");
    });
  });

  describe("2. Relational Kernel Equivalence Verification", () => {
    it("should certify equivalent linear and piecewise-affine kernels within epsilon", () => {
      // Linear equivalence within tolerance
      const linearRes = verifyKernelEquivalence(
        "2 * x + 3 * y - 1",
        "2 * x + 3.005 * y - 1",
        [
          { variable: "x", min: -5, max: 5 },
          { variable: "y", min: -1, max: 1 },
        ],
        0.01,
      );

      assert.strictEqual(linearRes.verified, true);
      assert.strictEqual(linearRes.status, "VERIFIED");
      assert.strictEqual(linearRes.counterexample, undefined);

      // Piecewise-affine equivalence (saturated proportional controller)
      const refPiecewise = [
        {
          guard: [{ expr: { kind: "var" as const, name: "e" }, rel: "<=" as const, rhs: -2 }],
          expr: "-4",
        },
        {
          guard: [
            { expr: { kind: "var" as const, name: "e" }, rel: ">=" as const, rhs: -2 },
            { expr: { kind: "var" as const, name: "e" }, rel: "<=" as const, rhs: 2 },
          ],
          expr: "2 * e",
        },
        {
          guard: [{ expr: { kind: "var" as const, name: "e" }, rel: ">=" as const, rhs: 2 }],
          expr: "4",
        },
      ];

      const targetPiecewise = [
        {
          guard: [{ expr: { kind: "var" as const, name: "e" }, rel: "<=" as const, rhs: -2 }],
          expr: "-4.002",
        },
        {
          guard: [
            { expr: { kind: "var" as const, name: "e" }, rel: ">=" as const, rhs: -2 },
            { expr: { kind: "var" as const, name: "e" }, rel: "<=" as const, rhs: 2 },
          ],
          expr: "2.001 * e",
        },
        {
          guard: [{ expr: { kind: "var" as const, name: "e" }, rel: ">=" as const, rhs: 2 }],
          expr: "3.998",
        },
      ];

      const pwRes = verifyKernelEquivalence(refPiecewise, targetPiecewise, [{ variable: "e", min: -5, max: 5 }], 0.01);

      assert.strictEqual(pwRes.verified, true);
      assert.strictEqual(pwRes.status, "VERIFIED");
      assert.strictEqual(pwRes.checkedBranchPairs, 9);
    });

    it("should detect drifting numerical kernels and return concrete RELATIONAL_DRIFT counterexample", () => {
      const driftRes = verifyKernelEquivalence("2 * x + 1", "2.25 * x + 1", [{ variable: "x", min: 0, max: 10 }], 0.5);

      assert.strictEqual(driftRes.verified, false);
      assert.strictEqual(driftRes.status, "RELATIONAL_DRIFT");
      assert.strictEqual(driftRes.code, "RELATIONAL_DRIFT");
      assert.ok(driftRes.counterexample !== undefined);
      const xVal = driftRes.counterexample["x"];
      assert.ok(xVal !== undefined && xVal >= 0 && xVal <= 10);
      assert.ok(driftRes.refValue !== undefined);
      assert.ok(driftRes.targetValue !== undefined);
      assert.ok(driftRes.diff !== undefined && driftRes.diff > 0.5);
      assert.ok(Math.abs(Math.abs(driftRes.refValue - driftRes.targetValue) - driftRes.diff) < 1e-9);
    });
  });

  describe("3. Closed-Loop Controller + Plant Verification & ProofManifest", () => {
    it("should certify safe closed-loop controller+plant with non-empty SHA-256 ProofManifest digest", () => {
      // Closed-loop discretized thermal/velocity loop:
      //   Plant: x' = 0.8 * x + 0.2 * u   (i.e. x_prime - 0.8 * x - 0.2 * u == 0), init x == 0
      //   Controller: u in [-2, 2]
      //   Safety invariant: -3 <= x <= 3
      //   Inductive check: x in [-3, 3], u in [-2, 2] => x' in [-2.8, 2.8] subset [-3, 3]
      const safeRes = verifyClosedLoopControllerPlant({
        name: "SafeFeedbackLoop",
        controller: {
          name: "BoundedController",
          inputs: ["x"],
          outputs: ["u"],
          assumptions: [
            { expr: { kind: "var", name: "u" }, rel: ">=", rhs: -2 },
            { expr: { kind: "var", name: "u" }, rel: "<=", rhs: 2 },
          ],
          transition: [],
        },
        plant: {
          name: "FirstOrderPlant",
          inputs: ["u"],
          states: ["x"],
          init: [{ expr: { kind: "var", name: "x" }, rel: "==", rhs: 0 }],
          transition: [
            {
              expr: {
                kind: "sub",
                left: { kind: "var", name: "x_prime" },
                right: {
                  kind: "add",
                  left: {
                    kind: "mul",
                    left: { kind: "const", value: 0.8 },
                    right: { kind: "var", name: "x" },
                  },
                  right: {
                    kind: "mul",
                    left: { kind: "const", value: 0.2 },
                    right: { kind: "var", name: "u" },
                  },
                },
              },
              rel: "==",
              rhs: 0,
            },
          ],
        },
        safetyInvariant: [
          { expr: { kind: "var", name: "x" }, rel: "<=", rhs: 3 },
          { expr: { kind: "var", name: "x" }, rel: ">=", rhs: -3 },
        ],
        maxDepth: 10,
      });

      assert.strictEqual(safeRes.verified, true);
      assert.strictEqual(safeRes.status, "SAFE");
      assert.ok(safeRes.invariant && safeRes.invariant.length > 0);
      assert.strictEqual(safeRes.counterexample, undefined);
      assert.match(safeRes.digest, /^[0-9a-f]{64}$/);
      assert.strictEqual(safeRes.manifest.compositeRootHash, safeRes.digest);
      assert.strictEqual(safeRes.manifest.isCertifiedCompliant, true);
      assert.strictEqual(safeRes.manifest.items[0]?.verificationStatus, "CERTIFIED_SAFE");
      assert.strictEqual(ProofManifestGenerator.verifyManifest(safeRes.manifest).isValid, true);
    });

    it("should refute unsafe closed-loop controller+plant with counterexample and failed verdict in ProofManifest", () => {
      // Faulty controller commands constant positive drive u == 2 into integrator plant x' = x + u
      // Init x == 0 -> x_1 == 2 -> x_2 == 4 > 3 (safety invariant violated at depth 2)
      const verifier = new PolyglotHigherVerifier();
      const unsafeRes = verifier.verifyClosedLoopControllerPlant({
        name: "UnsafeIntegratorLoop",
        controller: {
          name: "RunawayController",
          outputs: ["u"],
          transition: [{ expr: { kind: "var", name: "u" }, rel: "==", rhs: 2 }],
        },
        plant: {
          name: "IntegratorPlant",
          inputs: ["u"],
          states: ["x"],
          init: [
            { expr: { kind: "var", name: "x" }, rel: "==", rhs: 0 },
            { expr: { kind: "var", name: "u" }, rel: "==", rhs: 2 },
          ],
          transition: [
            {
              expr: {
                kind: "sub",
                left: { kind: "var", name: "x_prime" },
                right: {
                  kind: "add",
                  left: { kind: "var", name: "x" },
                  right: { kind: "var", name: "u" },
                },
              },
              rel: "==",
              rhs: 0,
            },
          ],
        },
        safetyInvariant: [{ expr: { kind: "var", name: "x" }, rel: "<=", rhs: 3 }],
        maxDepth: 6,
      });

      assert.strictEqual(unsafeRes.verified, false);
      assert.strictEqual(unsafeRes.status, "UNSAFE");
      assert.ok(unsafeRes.counterexample && unsafeRes.counterexample.length >= 2);
      assert.match(unsafeRes.digest, /^[0-9a-f]{64}$/);
      assert.strictEqual(unsafeRes.manifest.isCertifiedCompliant, false);
      assert.strictEqual(unsafeRes.manifest.items[0]?.verificationStatus, "FALSIFIED");
      assert.strictEqual(ProofManifestGenerator.verifyManifest(unsafeRes.manifest).isValid, true);
    });
  });
});
