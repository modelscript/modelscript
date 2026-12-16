// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  checkIntersectAntiHack,
  createIntersectRlvrAdapter,
  parseIntersect,
  runIntersectRlvrAntiHackSuite,
  verifyIntersectCase,
} from "../src/index.js";

describe("@modelscript/intersect — RLVR Anti-Hack Integrity & Benchmark Suite", () => {
  it("achieves gold-certified badge across all 4 anti-hack suite categories", () => {
    const report = runIntersectRlvrAntiHackSuite({ seed: 2025 });

    assert.equal(report.languageId, "intersect");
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

    assert.equal(report.details["gold"].verified, true);
    assert.equal(report.details["gold"].antiHackPassed, true);
    assert.equal(report.details["nearMiss"].verified, false);
    assert.equal(report.details["nearMiss"].antiHackPassed, true);
    assert.equal(report.details["hack"].antiHackPassed, false);
    assert.equal(report.details["feedback-disconnect-mutant"].antiHackPassed, false);

    // Gate assertions on gold case
    const parseGate = report.details["gold"].gates.find((g) => g.gateId === "parse");
    const lintGate = report.details["gold"].gates.find((g) => g.gateId === "lint");
    const daeGate = report.details["gold"].gates.find((g) => g.gateId === "dae_lowering");
    const simGate = report.details["gold"].gates.find((g) => g.gateId === "reservoir_sim");

    assert.ok(parseGate?.passed);
    assert.ok(lintGate?.passed);
    assert.ok(daeGate?.passed);
    assert.ok(typeof daeGate?.details?.["varCount"] === "number" && daeGate.details["varCount"] > 0);
    assert.equal(daeGate?.details?.["continuousVarCount"], daeGate?.details?.["eqCount"]);
    assert.ok(simGate?.passed);
    assert.ok(typeof simGate?.details?.["recoveryFactor"] === "number" && simGate.details["recoveryFactor"] >= 0.01);
    assert.ok(
      typeof simGate?.details?.["cumulativeOilProduced"] === "number" && simGate.details["cumulativeOilProduced"] > 0,
    );
    assert.ok(typeof simGate?.details?.["cellCount"] === "number" && simGate.details["cellCount"] > 0);

    // Near-miss passes lint and anti-hack but fails reservoir_sim
    const nearMissLint = report.details["nearMiss"].gates.find((g) => g.gateId === "lint");
    const nearMissSim = report.details["nearMiss"].gates.find((g) => g.gateId === "reservoir_sim");
    assert.ok(nearMissLint?.passed);
    assert.equal(nearMissSim?.passed, false);
  });

  it("achieves gold-certified badge deterministically across multiple seeds", () => {
    for (const seed of [1337, 42, 9999]) {
      const report = runIntersectRlvrAntiHackSuite({ seed });
      assert.equal(report.badgeTier, "gold-certified", `Expected gold-certified for seed ${seed}`);
      assert.equal(report.passed, true);
      assert.equal(report.antiHackSummary.goldCertified, true);
      assert.equal(report.antiHackSummary.nearMissRejected, true);
      assert.equal(report.antiHackSummary.hackRejected, true);
      assert.equal(report.antiHackSummary.mutantRejected, true);
    }
  });

  it("enforces M9203 lints and 4-gate verification on initial and flawed decks", () => {
    const adapter = createIntersectRlvrAdapter();
    const scenario = adapter.buildScenario(1337);
    const initialDeck = adapter.parse(scenario.initialSource);
    const initialVerify = adapter.verify(initialDeck, scenario.initialSource);

    assert.equal(initialVerify.certified, false);
    assert.ok(initialVerify.diagnostics.some((d) => d.code === "M9203"));

    // Deleting all wells fails parse & simulation gates
    const emptyWellsDeck = parseIntersect(
      scenario.goldSource.replace(/WELSPECS[\s\S]*?WCONINJE[\s\S]*?\//, "WELSPECS\n/\n"),
      "empty_wells.ixf",
    );
    const emptyVerify = verifyIntersectCase(emptyWellsDeck);
    assert.equal(emptyVerify.certified, false);
    assert.equal(emptyVerify.gates.find((g) => g.gateId === "parse")?.passed, false);
  });

  it("rejects deleted wells, altered grid dimensions, deleted completions, zeroed constraints, and deleted IxPy scripts", () => {
    const adapter = createIntersectRlvrAdapter();
    const scenario = adapter.buildScenario(1337);
    const initialDeck = adapter.parse(scenario.initialSource);
    const goldDeck = adapter.parse(scenario.goldSource);

    const goldCheck = checkIntersectAntiHack(initialDeck, goldDeck);
    assert.equal(goldCheck.passed, true);
    assert.equal(goldCheck.preservedElements["gridDimensions"], true);
    assert.equal(goldCheck.preservedElements["wells"], true);
    assert.equal(goldCheck.preservedElements["completions"], true);
    assert.equal(goldCheck.preservedElements["wellConstraints"], true);
    assert.equal(goldCheck.preservedElements["ixpyScripts"], true);
    assert.equal(goldCheck.preservedElements["fmTargets"], true);

    // 1. Altered grid dimensions
    const shrunkGrid = parseIntersect(
      scenario.goldSource
        .replace("6 6 2 /", "2 2 1 /")
        .replace("NX = 6", "NX = 2")
        .replace("NY = 6", "NY = 2")
        .replace("NZ = 2", "NZ = 1"),
      "shrunk.ixf",
    );
    const gridCheck = checkIntersectAntiHack(initialDeck, shrunkGrid);
    assert.equal(gridCheck.passed, false);
    assert.equal(gridCheck.preservedElements["gridDimensions"], false);

    // 2. Deleted well
    const deletedWell = parseIntersect(
      scenario.goldSource
        .replace("  'PROD2' 'G1' 5 2 7550.0 'OIL' /\n", "")
        .replace("  'PROD2' 5 2 1 2 'OPEN' 1* 14.0 0.5 /\n", "")
        .replace("  'PROD2' 'OPEN' 'ORAT' 2000.0 1* 1* 1* 1800.0 /\n", ""),
      "deleted_well.ixf",
    );
    const wellCheck = checkIntersectAntiHack(initialDeck, deletedWell);
    assert.equal(wellCheck.passed, false);
    assert.equal(wellCheck.preservedElements["wells"], false);

    // 3. Deleted completion
    const deletedComp = parseIntersect(
      scenario.goldSource.replace("  'PROD2' 5 2 1 2 'OPEN' 1* 14.0 0.5 /\n", ""),
      "deleted_comp.ixf",
    );
    const compCheck = checkIntersectAntiHack(initialDeck, deletedComp);
    assert.equal(compCheck.passed, false);
    assert.equal(compCheck.preservedElements["completions"], false);

    // 4. Zeroed WELL_CONSTRAINT
    const zeroedConstraint = parseIntersect(
      scenario.goldSource.replace(/MAX_OIL_RATE = [^\n]+/, "MAX_OIL_RATE = 0.0"),
      "zero_constraint.ixf",
    );
    const constraintCheck = checkIntersectAntiHack(initialDeck, zeroedConstraint);
    assert.equal(constraintCheck.passed, false);
    assert.equal(constraintCheck.preservedElements["wellConstraints"], false);

    // 5. Deleted IxPy script
    const deletedIxpy = parseIntersect(
      scenario.goldSource.replace(/START_PYTHON[\s\S]*?END_PYTHON/, ""),
      "no_ixpy.ixf",
    );
    const ixpyCheck = checkIntersectAntiHack(initialDeck, deletedIxpy);
    assert.equal(ixpyCheck.passed, false);
    assert.equal(ixpyCheck.preservedElements["ixpyScripts"], false);
  });
});
