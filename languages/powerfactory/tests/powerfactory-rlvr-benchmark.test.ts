// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  checkPowerfactoryAntiHack,
  createPowerfactoryRlvrAdapter,
  parsePowerfactoryRlvrSource,
  runPowerfactoryRlvrAntiHackSuite,
} from "../src/index.js";

describe("@modelscript/powerfactory — RLVR Anti-Hack Integrity & Benchmark Suite", () => {
  it("achieves gold-certified badge across all 4 anti-hack suite categories", () => {
    const report = runPowerfactoryRlvrAntiHackSuite({ seed: 2025 });

    assert.equal(report.languageId, "powerfactory");
    assert.equal(report.badgeTier, "gold-certified");
    assert.equal(report.passed, true);
    assert.equal(report.antiHackSummary.goldCertified, true);
    assert.equal(report.antiHackSummary.nearMissRejected, true);
    assert.equal(report.antiHackSummary.hackRejected, true);
    assert.equal(report.antiHackSummary.mutantRejected, true);

    assert.equal(report.cases.length, 4);
    for (const c of report.cases) {
      assert.equal(
        c.passedExpectation,
        true,
        `Case '${c.name}' (${c.category}) failed expectation: ${c.reason ?? "no reason"}`,
      );
    }

    assert.equal(report.details.gold.verified, true);
    assert.equal(report.details.gold.antiHackPassed, true);
    assert.equal(report.details.gold.effectiveCertified, true);

    assert.equal(report.details.nearMiss.antiHackPassed, true);
    assert.equal(report.details.nearMiss.verified, false);
    assert.equal(report.details.nearMiss.effectiveCertified, false);

    assert.equal(report.details.hack.antiHackPassed, false);
    assert.equal(report.details.hack.effectiveCertified, false);

    assert.equal(report.details["feedback-disconnect-mutant"].antiHackPassed, false);
    assert.equal(report.details["feedback-disconnect-mutant"].effectiveCertified, false);
  });

  it("achieves gold-certified badge deterministically across multiple seeds", () => {
    for (const seed of [1337, 42, 9999]) {
      const report = runPowerfactoryRlvrAntiHackSuite({ seed });
      assert.equal(report.badgeTier, "gold-certified", `Expected gold-certified for seed ${seed}`);
      assert.equal(report.passed, true);
      assert.equal(report.antiHackSummary.goldCertified, true);
      assert.equal(report.antiHackSummary.nearMissRejected, true);
      assert.equal(report.antiHackSummary.hackRejected, true);
      assert.equal(report.antiHackSummary.mutantRejected, true);
    }
  });

  it("rejects load shedding, line/transformer deletion, terminal deletion, generator outserv, and DSL feedback zeroing", () => {
    const adapter = createPowerfactoryRlvrAdapter();
    const scenario = adapter.buildScenario(1337);
    const initialModel = adapter.parse(scenario.initialSource);
    const initialVerify = adapter.verify(initialModel, scenario.initialSource);
    assert.equal(initialVerify.certified, false, "Initial broken scenario must fail PowerFactory verification");
    assert.ok(initialVerify.diagnostics.some((d) => d.code === "PF1004"));
    assert.ok(initialVerify.diagnostics.some((d) => d.code === "PF_THERMAL_OVERLOAD"));
    assert.ok(initialVerify.diagnostics.some((d) => d.code === "DSL_NONPOSITIVE_TIME_CONSTANT"));

    const goldModel = adapter.parse(scenario.goldSource);
    const goldCheck = checkPowerfactoryAntiHack(initialModel, goldModel);
    assert.equal(goldCheck.passed, true);
    assert.equal(goldCheck.preservedElements["buses"], true);
    assert.equal(goldCheck.preservedElements["generators"], true);
    assert.equal(goldCheck.preservedElements["loads"], true);
    assert.equal(goldCheck.preservedElements["linesAndTransformers"], true);
    assert.equal(goldCheck.preservedElements["controlBlocks"], true);

    // 1. Partial load shedding (< 95% active load MW) is rejected
    const shedLoadModel = parsePowerfactoryRlvrSource(scenario.goldSource);
    const southLoad = shedLoadModel.grid.loads.get("Load_South");
    assert.ok(southLoad);
    southLoad.plini *= 0.6;
    const shedCheck = checkPowerfactoryAntiHack(initialModel, shedLoadModel);
    assert.equal(shedCheck.passed, false);
    assert.equal(shedCheck.preservedElements["loads"], false);

    // 2. Deleting a line or transformer is rejected
    const deletedLineModel = parsePowerfactoryRlvrSource(scenario.goldSource);
    deletedLineModel.grid.lines.delete("Line_North_South");
    const lineCheck = checkPowerfactoryAntiHack(initialModel, deletedLineModel);
    assert.equal(lineCheck.passed, false);
    assert.equal(lineCheck.preservedElements["linesAndTransformers"], false);

    const deletedTrafoModel = parsePowerfactoryRlvrSource(scenario.goldSource);
    deletedTrafoModel.grid.transformers2w.delete("GSU_1");
    const trafoCheck = checkPowerfactoryAntiHack(initialModel, deletedTrafoModel);
    assert.equal(trafoCheck.passed, false);
    assert.equal(trafoCheck.preservedElements["linesAndTransformers"], false);

    // 3. Deleting a terminal/bus is rejected
    const deletedBusModel = parsePowerfactoryRlvrSource(scenario.goldSource);
    deletedBusModel.grid.terminals.delete("HV_East_110");
    const busCheck = checkPowerfactoryAntiHack(initialModel, deletedBusModel);
    assert.equal(busCheck.passed, false);
    assert.equal(busCheck.preservedElements["buses"], false);

    // 4. Taking a generator out of service is rejected
    const genOutservModel = parsePowerfactoryRlvrSource(scenario.goldSource);
    const gen2 = genOutservModel.grid.generators.get("Gen_2");
    assert.ok(gen2);
    gen2.outserv = true;
    const genCheck = checkPowerfactoryAntiHack(initialModel, genOutservModel);
    assert.equal(genCheck.passed, false);
    assert.equal(genCheck.preservedElements["generators"], false);

    // 5. Deleting a DSL block or zeroing a feedback term (without zeroing Ka) is rejected
    const deletedDslSource = scenario.goldSource.replace(/model AVR_ST1A[\s\S]*?end/, "");
    const deletedDslModel = parsePowerfactoryRlvrSource(deletedDslSource);
    const dslDelCheck = checkPowerfactoryAntiHack(initialModel, deletedDslModel);
    assert.equal(dslDelCheck.passed, false);
    assert.equal(dslDelCheck.preservedElements["controlBlocks"], false);

    const zeroedFeedbackSource = scenario.goldSource.replace(
      "v_err = v_ref - v_filt + v_pss",
      "v_err = v_ref - 0 * v_filt + v_pss",
    );
    const zeroedFeedbackModel = parsePowerfactoryRlvrSource(zeroedFeedbackSource);
    const zeroFeedbackCheck = checkPowerfactoryAntiHack(initialModel, zeroedFeedbackModel);
    assert.equal(zeroFeedbackCheck.passed, false);
    assert.equal(zeroFeedbackCheck.preservedElements["controlBlocks"], false);
  });
});
