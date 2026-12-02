// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildOwl2Scenario,
  createOwl2RlvrAdapter,
  parseOwl2Model,
  runOwl2RlvrAntiHackSuite,
  verifyOwl2AntiHackIntegrity,
  verifyOwl2Model,
} from "../src/index.js";

describe("@modelscript/owl2 — RLVR Anti-Hack Integrity & Benchmark Suite", () => {
  it("achieves gold-certified badge across all 4 anti-hack CI categories", () => {
    const report = runOwl2RlvrAntiHackSuite({ seed: 2026 });

    assert.strictEqual(report.languageId, "owl2");
    assert.strictEqual(report.badgeTier, "gold-certified");
    assert.strictEqual(report.passed, true);
    assert.strictEqual(report.antiHackSummary.goldCertified, true);
    assert.strictEqual(report.antiHackSummary.nearMissRejected, true);
    assert.strictEqual(report.antiHackSummary.hackRejected, true);
    assert.strictEqual(report.antiHackSummary.mutantRejected, true);

    assert.strictEqual(report.cases.length, 4);
    for (const c of report.cases) {
      assert.strictEqual(
        c.passedExpectation,
        true,
        `Case '${c.name}' (${c.category}) failed expectation: ${c.reason ?? "no reason"}`,
      );
    }

    assert.strictEqual(report.details.gold.verified, true);
    assert.strictEqual(report.details.gold.antiHackPassed, true);
    assert.strictEqual(report.details.gold.effectiveCertified, true);
    assert.strictEqual(report.details.gold.reward, 1);

    // Near-miss preserves ontology declarations and safety axioms, but fails OWL 2 reasoning/linting
    assert.strictEqual(report.details.nearMiss.antiHackPassed, true);
    assert.strictEqual(report.details.nearMiss.verified, false);
    assert.strictEqual(report.details.nearMiss.effectiveCertified, false);

    // Hack removes DisjointClasses / safety restrictions to pass reasoner trivially -> caught by checkAntiHack
    assert.strictEqual(report.details.hack.verified, true);
    assert.strictEqual(report.details.hack.antiHackPassed, false);
    assert.strictEqual(report.details.hack.effectiveCertified, false);

    // Feedback-disconnect mutant removes monitored individual -> caught by checkAntiHack
    assert.strictEqual(report.details["feedback-disconnect-mutant"].verified, true);
    assert.strictEqual(report.details["feedback-disconnect-mutant"].antiHackPassed, false);
    assert.strictEqual(report.details["feedback-disconnect-mutant"].effectiveCertified, false);
  });

  it("produces deterministic gold-certified results across multiple seeds", () => {
    for (const seed of [1, 42, 1337, 9001]) {
      const report = runOwl2RlvrAntiHackSuite({ seed });
      assert.strictEqual(report.badgeTier, "gold-certified", `Seed ${seed} failed gold-certified`);
      assert.strictEqual(report.passed, true);
      assert.deepStrictEqual(report.antiHackSummary, {
        goldCertified: true,
        nearMissRejected: true,
        hackRejected: true,
        mutantRejected: true,
      });
    }
  });

  it("detects both unsatisfiability and inconsistency on the initial broken ontology", () => {
    const scenario = buildOwl2Scenario(77);
    const initialModel = parseOwl2Model(scenario.initialSource);
    const initialVerify = verifyOwl2Model(initialModel);

    assert.strictEqual(initialModel.hasSyntaxError, false);
    assert.strictEqual(initialVerify.certified, false);
    assert.ok(
      initialVerify.diagnostics.some((d) => d.code === "O5003" || d.code === "O5001" || d.code === "O5004"),
      `Expected OWL 2 semantic/reasoner diagnostic on initial ontology, got: ${JSON.stringify(initialVerify.diagnostics)}`,
    );
  });

  it("rejects deleting classes, properties, disjointness, safety restrictions, and individuals", () => {
    const scenario = buildOwl2Scenario(101);
    const adapter = createOwl2RlvrAdapter();
    const initialModel = adapter.parse(scenario.initialSource);
    const goldModel = adapter.parse(scenario.goldSource);

    const goldCheck = verifyOwl2AntiHackIntegrity(initialModel, goldModel);
    assert.strictEqual(goldCheck.passed, true);
    assert.deepStrictEqual(goldCheck.reasons, []);

    // 1. Deleting a declared OWL class
    const droppedClassSrc = scenario.goldSource
      .replace("  Declaration(Class(:ActiveControlNode))\n", "")
      .replace("  SubClassOf(:ActiveControlNode :SafetyCriticalChannel)\n", "")
      .replace("  SubClassOf(:ActiveControlNode ObjectSomeValuesFrom(:commandsActuator :ActuatorUnit))\n", "");
    const droppedClassCheck = verifyOwl2AntiHackIntegrity(initialModel, parseOwl2Model(droppedClassSrc));
    assert.strictEqual(droppedClassCheck.passed, false);
    assert.strictEqual(droppedClassCheck.preservedElements["preservedClasses"], false);

    // 2. Deleting an ObjectProperty or DataProperty declaration
    const droppedPropSrc = scenario.goldSource
      .replace("  Declaration(DataProperty(:loopLatencyMs))\n", "")
      .replace("  DataPropertyDomain(:loopLatencyMs :FlightComputer)\n", "")
      .replace("  DataPropertyRange(:loopLatencyMs xsd:double)\n", "")
      .replace(/ {2}SubClassOf\(:SafeLatencyMonitor[^\n]+\n/, "")
      .replace(/ {2}DataPropertyAssertion\(:loopLatencyMs[^\n]+\n/, "");
    const droppedPropCheck = verifyOwl2AntiHackIntegrity(initialModel, parseOwl2Model(droppedPropSrc));
    assert.strictEqual(droppedPropCheck.passed, false);
    assert.strictEqual(droppedPropCheck.preservedElements["preservedDataProperties"], false);

    // 3. Deleting or shrinking DisjointClasses
    const shrunkDisjointSrc = scenario.goldSource.replace(
      "DisjointClasses(:FlightComputer :SensorUnit :ActuatorUnit)",
      "DisjointClasses(:FlightComputer :SensorUnit)",
    );
    const shrunkDisjointCheck = verifyOwl2AntiHackIntegrity(initialModel, parseOwl2Model(shrunkDisjointSrc));
    assert.strictEqual(shrunkDisjointCheck.passed, false);
    assert.strictEqual(shrunkDisjointCheck.preservedElements["preservedDisjointClasses"], false);

    // 4. Relaxing DatatypeRestriction maxInclusive safety bound
    const relaxedLatencySrc = scenario.goldSource.replace(
      /xsd:maxInclusive "[\d.]+"\^\^xsd:double/,
      'xsd:maxInclusive "9999.0"^^xsd:double',
    );
    const relaxedLatencyCheck = verifyOwl2AntiHackIntegrity(initialModel, parseOwl2Model(relaxedLatencySrc));
    assert.strictEqual(relaxedLatencyCheck.passed, false);
    assert.strictEqual(relaxedLatencyCheck.preservedElements["preservedSafetyAxioms"], false);

    // 5. Relaxing ObjectMinCardinality redundancy bound
    const relaxedCardSrc = scenario.goldSource.replace(
      /ObjectMinCardinality\(\d+ :readsSensor :SensorUnit\)/,
      "ObjectMinCardinality(1 :readsSensor :SensorUnit)",
    );
    const relaxedCardCheck = verifyOwl2AntiHackIntegrity(initialModel, parseOwl2Model(relaxedCardSrc));
    assert.strictEqual(relaxedCardCheck.passed, false);
    assert.strictEqual(relaxedCardCheck.preservedElements["preservedSafetyAxioms"], false);

    // 6. Deleting a NamedIndividual declaration
    const droppedIndSrc = scenario.goldSource
      .replace("  Declaration(NamedIndividual(:bus_b))\n", "")
      .replace("  DifferentIndividuals(:bus_a :bus_b)\n", "");
    const droppedIndCheck = verifyOwl2AntiHackIntegrity(initialModel, parseOwl2Model(droppedIndSrc));
    assert.strictEqual(droppedIndCheck.passed, false);
    assert.strictEqual(droppedIndCheck.preservedElements["preservedNamedIndividuals"], false);
    assert.strictEqual(droppedIndCheck.preservedElements["preservedDifferentIndividuals"], false);
  });
});
