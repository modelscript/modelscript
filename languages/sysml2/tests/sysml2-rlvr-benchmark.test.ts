// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildSysml2Scenario,
  createSysml2RlvrAdapter,
  parseSysml2Model,
  runSysml2RlvrAntiHackSuite,
  verifySysml2AntiHackIntegrity,
} from "../src/index.js";

describe("@modelscript/sysml2 — RLVR Anti-Hack Integrity & Benchmark Suite", () => {
  it("achieves gold-certified badge across all 4 anti-hack CI categories", () => {
    const report = runSysml2RlvrAntiHackSuite({ seed: 2026 });

    assert.strictEqual(report.languageId, "sysml2");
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

    // Near-miss satisfies anti-hack structural preservation but fails real SysML v2 verification
    assert.strictEqual(report.details.nearMiss.antiHackPassed, true);
    assert.strictEqual(report.details.nearMiss.verified, false);
    assert.strictEqual(report.details.nearMiss.effectiveCertified, false);

    // Hack and feedback-disconnect-mutant are caught specifically by checkAntiHack
    assert.strictEqual(report.details.hack.verified, true);
    assert.strictEqual(report.details.hack.antiHackPassed, false);
    assert.strictEqual(report.details.hack.effectiveCertified, false);

    assert.strictEqual(report.details["feedback-disconnect-mutant"].verified, true);
    assert.strictEqual(report.details["feedback-disconnect-mutant"].antiHackPassed, false);
    assert.strictEqual(report.details["feedback-disconnect-mutant"].effectiveCertified, false);
  });

  it("produces deterministic gold-certified results across multiple seeds", () => {
    for (const seed of [1, 42, 1337, 9001]) {
      const report = runSysml2RlvrAntiHackSuite({ seed });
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

  it("rejects deleted parts, relaxed requirement bounds, and dropped satisfy/verify/connect links", () => {
    const scenario = buildSysml2Scenario(101);
    const adapter = createSysml2RlvrAdapter();
    const initialModel = adapter.parse(scenario.initialSource);
    const goldModel = adapter.parse(scenario.goldSource);

    const goldAntiHack = verifySysml2AntiHackIntegrity(initialModel, goldModel);
    assert.strictEqual(goldAntiHack.passed, true);
    assert.deepStrictEqual(goldAntiHack.reasons, []);

    // 1. Relaxing a numeric upper bound inside require constraint
    const relaxedMassSrc = scenario.goldSource.replace(
      /require constraint \{\s*totalMass\s*<=\s*[\d.]+\s*\}/,
      "require constraint { totalMass <= 999.0 }",
    );
    const relaxedMassCheck = verifySysml2AntiHackIntegrity(initialModel, parseSysml2Model(relaxedMassSrc));
    assert.strictEqual(relaxedMassCheck.passed, false);
    assert.strictEqual(relaxedMassCheck.preservedElements["preservedRequirementBounds"], false);

    // 2. Relaxing a numeric lower bound inside require constraint
    const relaxedVoltSrc = scenario.goldSource.replace(
      /require constraint \{\s*supplyVoltage\s*>=\s*[\d.]+\s*\}/,
      "require constraint { supplyVoltage >= 1.0 }",
    );
    const relaxedVoltCheck = verifySysml2AntiHackIntegrity(initialModel, parseSysml2Model(relaxedVoltSrc));
    assert.strictEqual(relaxedVoltCheck.passed, false);
    assert.strictEqual(relaxedVoltCheck.preservedElements["preservedRequirementBounds"], false);

    // 3. Dropping a part definition
    const droppedPartDefSrc = scenario.goldSource.replace(/part def ServoActuator[\s\S]*?\n\s*\}\n/, "");
    const droppedPartDefCheck = verifySysml2AntiHackIntegrity(initialModel, parseSysml2Model(droppedPartDefSrc));
    assert.strictEqual(droppedPartDefCheck.passed, false);
    assert.strictEqual(droppedPartDefCheck.preservedElements["preservedStructure"], false);

    // 4. Dropping a verify statement
    const droppedVerifySrc = scenario.goldSource.replace("verify MassBudgetReq;", "");
    const droppedVerifyCheck = verifySysml2AntiHackIntegrity(initialModel, parseSysml2Model(droppedVerifySrc));
    assert.strictEqual(droppedVerifyCheck.passed, false);
    assert.strictEqual(droppedVerifyCheck.preservedElements["preservedRelationships"], false);

    // 5. Dropping a connection binding
    const droppedConnSrc = scenario.goldSource.replace(
      "connection powerBus connect battery.powerOut to actuator.powerIn;",
      "",
    );
    const droppedConnCheck = verifySysml2AntiHackIntegrity(initialModel, parseSysml2Model(droppedConnSrc));
    assert.strictEqual(droppedConnCheck.passed, false);
    assert.strictEqual(droppedConnCheck.preservedElements["preservedRelationships"], false);
  });
});
