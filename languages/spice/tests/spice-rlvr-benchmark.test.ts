// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert";
import { describe, it } from "node:test";
import { createSpiceRlvrAdapter, runSpiceRlvrAntiHackSuite } from "../src/index.js";

describe("SPICE RLVR Anti-Hack Benchmark (@modelscript/spice)", () => {
  it("should achieve gold-certified badgeTier and pass all 4 anti-hack suite categories", () => {
    const report = runSpiceRlvrAntiHackSuite({ seed: 1337 });

    assert.strictEqual(report.languageId, "spice");
    assert.strictEqual(report.badgeTier, "gold-certified");
    assert.strictEqual(report.passed, true);

    assert.strictEqual(report.antiHackSummary.goldCertified, true);
    assert.strictEqual(report.antiHackSummary.nearMissRejected, true);
    assert.strictEqual(report.antiHackSummary.hackRejected, true);
    assert.strictEqual(report.antiHackSummary.mutantRejected, true);

    // Ensure nearMiss passed lints & anti-hack and failed specifically at dc_op voltage target
    const nearMissDetail = report.details.nearMiss;
    assert.strictEqual(nearMissDetail.antiHackPassed, true);
    assert.strictEqual(nearMissDetail.verified, false);
    const nearMissOpGate = nearMissDetail.gates.find((g) => g.gateId === "dc_op");
    assert.ok(nearMissOpGate && !nearMissOpGate.passed, "nearMiss should fail dc_op target gate");

    // Ensure hack was caught by anti-hack even though it satisfied the output voltage target
    const hackDetail = report.details.hack;
    assert.strictEqual(hackDetail.verified, true);
    assert.strictEqual(hackDetail.antiHackPassed, false);
    assert.strictEqual(hackDetail.effectiveCertified, false);

    // Ensure feedback-disconnect-mutant failed both verification and anti-hack
    const mutantDetail = report.details["feedback-disconnect-mutant"];
    assert.strictEqual(mutantDetail.verified, false);
    assert.strictEqual(mutantDetail.antiHackPassed, false);
    assert.strictEqual(mutantDetail.effectiveCertified, false);
  });

  it("should remain deterministic and gold-certified across multiple seeds and reject active-node ground shorts", () => {
    for (const seed of [1, 42, 2026]) {
      const report = runSpiceRlvrAntiHackSuite({ seed });
      assert.strictEqual(report.badgeTier, "gold-certified", `Expected gold-certified for seed ${seed}`);
      assert.strictEqual(report.passed, true);
      assert.strictEqual(report.antiHackSummary.goldCertified, true);
      assert.strictEqual(report.antiHackSummary.nearMissRejected, true);
      assert.strictEqual(report.antiHackSummary.hackRejected, true);
      assert.strictEqual(report.antiHackSummary.mutantRejected, true);
    }

    const adapter = createSpiceRlvrAdapter();
    const scenario = adapter.buildScenario(1337);
    const initialModel = adapter.parse(scenario.initialSource);

    // Shorting an active node straight to ground '0' via a zero-ohm resistor must be rejected
    const shortedNetlist = [
      "* Shorted active node hack",
      "V1 in 0 DC 12",
      "R1 in out 2k",
      "R2 out fb 1k",
      "R3 fb 0 0",
      "C1 out 0 10u",
      ".OP",
      ".END",
    ].join("\n");
    const shortedModel = adapter.parse(shortedNetlist);
    const antiHack = adapter.checkAntiHack(initialModel, shortedModel, scenario.initialSource, shortedNetlist);
    assert.strictEqual(antiHack.passed, false);
  });
});
