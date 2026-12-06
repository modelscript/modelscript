// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  compileIfcDocument,
  detectIfcClashes,
  indexIfcDocument,
  lowerIfcToThermalDae,
  verifyIfcBuildingCodes,
} from "../src/index.js";
import { optimizeIfcEnvelopePareto, repairIfcModel, type IfcParetoObjectives } from "../src/repair/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const examplesDir = path.resolve(__dirname, "../examples");
const simpleBuildingIfc = fs.readFileSync(path.join(examplesDir, "simple-building.ifc"), "utf8");
const noncompliantClashIfc = fs.readFileSync(path.join(examplesDir, "noncompliant-clash.ifc"), "utf8");

function strictlyDominates(a: IfcParetoObjectives, b: IfcParetoObjectives): boolean {
  const noWorse =
    a.annualEnergyKwh <= b.annualEnergyKwh &&
    a.embodiedCarbonKgCo2e <= b.embodiedCarbonKgCo2e &&
    a.retrofitCostUsd <= b.retrofitCostUsd;
  if (!noWorse) return false;
  return (
    a.annualEnergyKwh < b.annualEnergyKwh ||
    a.embodiedCarbonKgCo2e < b.embodiedCarbonKgCo2e ||
    a.retrofitCostUsd < b.retrofitCostUsd
  );
}

describe("IFC Closed-Loop Autonomous Repair", () => {
  it("repairs all seeded defects on noncompliant-clash.ifc and converges to 0 clashes + full compliance", async () => {
    const result = await repairIfcModel(noncompliantClashIfc, { useZ3: false });

    assert.equal(result.before.clashCount > 0, true, "Expected clashes before repair");
    assert.deepEqual(
      new Set(result.before.failedRuleCategories),
      new Set(["egress", "fire", "envelope", "clearance"]),
      "Expected all 4 rule packs to fail before repair",
    );

    assert.equal(result.converged, true, "Expected repairIfcModel to converge");
    assert.ok(result.iterations >= 1 && result.iterations <= 4);
    assert.equal(result.after.clashCount, 0, "Expected 0 clashes after repair");
    assert.equal(result.after.passedAllRules, true, "Expected all code packs to pass after repair");

    const patchCats = new Set(result.patchesApplied.map((p) => p.category));
    assert.ok(patchCats.has("egress"), "Expected egress repair patch");
    assert.ok(patchCats.has("fire"), "Expected fire repair patch");
    assert.ok(patchCats.has("envelope"), "Expected envelope repair patch");
    assert.ok(patchCats.has("clearance"), "Expected clearance repair patch");
    assert.ok(patchCats.has("clash"), "Expected clash repair patch");

    // Independently re-parse, compile, clash-check, and verify repairedText
    const repairedIndex = indexIfcDocument(result.repairedText);
    const repairedMeshes = compileIfcDocument(repairedIndex, { applyVoids: true });
    const postClashes = detectIfcClashes(repairedMeshes, { index: repairedIndex });
    assert.equal(
      postClashes.length,
      0,
      `Expected 0 clashes on independent re-check, got ${JSON.stringify(postClashes)}`,
    );

    const postWitnesses = await verifyIfcBuildingCodes(repairedIndex, { useZ3: false });
    assert.equal(postWitnesses.length, 4);
    for (const w of postWitnesses) {
      assert.equal(w.passed, true, `Expected ${w.category} to pass after repair: ${w.message}`);
    }

    // Re-running repair on already-repaired text is a zero-patch idempotent no-op
    const idempotent = await repairIfcModel(result.repairedText, { useZ3: false });
    assert.equal(idempotent.converged, true);
    assert.equal(idempotent.iterations, 0);
    assert.equal(idempotent.patchesApplied.length, 0);
  });

  it("returns immediate convergence with 0 patches on already-compliant simple-building.ifc", async () => {
    const result = await repairIfcModel(simpleBuildingIfc, { useZ3: false });
    assert.equal(result.converged, true);
    assert.equal(result.iterations, 0);
    assert.equal(result.patchesApplied.length, 0);
    assert.equal(result.before.clashCount, 0);
    assert.equal(result.after.passedAllRules, true);
  });
});

describe("IFC Multi-Objective Envelope Pareto Optimizer", () => {
  it("computes non-dominated 3-objective Pareto front and valid recommendedText on simple-building.ifc", async () => {
    const result = await optimizeIfcEnvelopePareto(simpleBuildingIfc, { useZ3: false });

    assert.equal(result.gatingMode, "full");
    assert.ok(result.candidates.length >= 16, "Expected multi-candidate design sweep");
    assert.ok(result.paretoFront.length >= 2, "Expected non-trivial Pareto front with >= 2 designs");

    const feasibleCandidates = result.candidates.filter((c) => c.feasible);
    assert.ok(feasibleCandidates.length >= result.paretoFront.length);

    // Verify Pareto dominance invariant: no member of paretoFront is strictly dominated
    for (const member of result.paretoFront) {
      assert.equal(member.feasible, true);
      assert.equal(member.envelopePassed, true);
      assert.equal(member.egressPassed, true);
      assert.equal(member.firePassed, true);

      for (const other of feasibleCandidates) {
        assert.equal(
          strictlyDominates(other.objectives, member.objectives),
          false,
          `Pareto member ${member.id} was strictly dominated by ${other.id}`,
        );
      }
    }

    // Verify recommended candidate belongs to paretoFront and recommendedText is compliant
    assert.ok(
      result.paretoFront.some((c) => c.id === result.recommended.id),
      "Expected recommended candidate to lie on paretoFront",
    );
    assert.ok(result.recommended.utopiaDistance !== undefined);

    const recIndex = indexIfcDocument(result.recommendedText);
    const recWitnesses = await verifyIfcBuildingCodes(recIndex, {
      rules: ["envelope", "egress", "fire"],
      useZ3: false,
    });
    for (const w of recWitnesses) {
      assert.equal(w.passed, true, `Expected recommendedText ${w.category} to pass: ${w.message}`);
    }

    const dae = lowerIfcToThermalDae(recIndex);
    assert.equal(dae.zones.length, 3);
    assert.ok(dae.totalDesignHeatFluxW > 0);
  });

  it("computes valid envelope Pareto front on noncompliant-clash.ifc and full feasible front after repair", async () => {
    const rawResult = await optimizeIfcEnvelopePareto(noncompliantClashIfc, { useZ3: false });
    assert.equal(rawResult.gatingMode, "envelope-fallback");
    assert.ok(rawResult.paretoFront.length >= 1);

    const envPool = rawResult.candidates.filter((c) => c.envelopePassed);
    assert.ok(envPool.length >= rawResult.paretoFront.length);
    for (const member of rawResult.paretoFront) {
      assert.equal(member.envelopePassed, true);
      for (const other of envPool) {
        assert.equal(
          strictlyDominates(other.objectives, member.objectives),
          false,
          `Pareto member ${member.id} dominated by ${other.id}`,
        );
      }
    }

    const rawRecIndex = indexIfcDocument(rawResult.recommendedText);
    const rawEnvWitness = (await verifyIfcBuildingCodes(rawRecIndex, { rules: ["envelope"], useZ3: false }))[0]!;
    assert.equal(
      rawEnvWitness.passed,
      true,
      `Expected recommendedText on noncompliant-clash.ifc to pass envelope code: ${rawEnvWitness.message}`,
    );

    // Combined workflow: repair first, then optimize envelope on repaired model
    const repaired = await repairIfcModel(noncompliantClashIfc, { useZ3: false });
    const postRepairPareto = await optimizeIfcEnvelopePareto(repaired.repairedText, {
      useZ3: false,
    });
    assert.equal(postRepairPareto.gatingMode, "full");
    assert.ok(postRepairPareto.paretoFront.length >= 2);
    assert.equal(postRepairPareto.recommended.feasible, true);

    const finalIndex = indexIfcDocument(postRepairPareto.recommendedText);
    const finalWitnesses = await verifyIfcBuildingCodes(finalIndex, {
      rules: ["envelope", "egress", "fire"],
      useZ3: false,
    });
    for (const w of finalWitnesses) {
      assert.equal(w.passed, true, `Expected ${w.category} to pass on repaired+optimized model`);
    }
  });
});
