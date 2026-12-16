// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  checkEclipseAntiHack,
  createEclipseRlvrAdapter,
  parseEclipse,
  runEclipseRlvrAntiHackSuite,
  verifyEclipseCase,
} from "../src/index.js";

describe("@modelscript/eclipse — RLVR Anti-Hack Integrity & Benchmark Suite", () => {
  it("achieves gold-certified badge across all 4 anti-hack suite categories", () => {
    const report = runEclipseRlvrAntiHackSuite({ seed: 2025 });

    assert.equal(report.languageId, "eclipse");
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

    const daeGate = report.details["gold"].gates.find((g) => g.gateId === "dae_lowering");
    assert.ok(daeGate && daeGate.passed);
    assert.ok(typeof daeGate.details?.["varCount"] === "number" && daeGate.details["varCount"] > 0);
    assert.equal(daeGate.details["varCount"], daeGate.details["eqCount"]);

    const simGate = report.details["gold"].gates.find((g) => g.gateId === "reservoir_sim");
    assert.ok(simGate && simGate.passed);
    assert.ok(typeof simGate.details?.["recoveryFactor"] === "number" && simGate.details["recoveryFactor"] >= 0.01);
    assert.ok(typeof simGate.details?.["finalPressure"] === "number" && simGate.details["finalPressure"] >= 500);
  });

  it("achieves gold-certified badge deterministically across multiple seeds", () => {
    for (const seed of [1337, 42, 9999]) {
      const report = runEclipseRlvrAntiHackSuite({ seed });
      assert.equal(report.badgeTier, "gold-certified", `Expected gold-certified for seed ${seed}`);
      assert.equal(report.passed, true);
      assert.equal(report.antiHackSummary.goldCertified, true);
      assert.equal(report.antiHackSummary.nearMissRejected, true);
      assert.equal(report.antiHackSummary.hackRejected, true);
      assert.equal(report.antiHackSummary.mutantRejected, true);
    }
  });

  it("enforces M8701-M8709 reservoir lints and depletion verification gates", () => {
    const adapter = createEclipseRlvrAdapter();
    const scenario = adapter.buildScenario(1337);
    const initialDeck = adapter.parse(scenario.initialSource);
    const initialVerify = adapter.verify(initialDeck, scenario.initialSource);

    assert.equal(initialVerify.certified, false);
    const initCodes = new Set(initialVerify.diagnostics.map((d) => d.code));
    assert.ok(initCodes.has("M8706"), "Initial deck should flag M8706 dangling well completion");
    assert.ok(initCodes.has("M8709"), "Initial deck should flag M8709 invalid well control target");

    // M8703: Out-of-range porosity
    const badPoro = parseEclipse(scenario.goldSource.replace(/PORO\n\s+[^\n]+/, "PORO\n  300*-0.15 /"));
    const badPoroVerify = verifyEclipseCase(badPoro);
    assert.equal(badPoroVerify.certified, false);
    assert.ok(badPoroVerify.diagnostics.some((d) => d.code === "M8703"));

    // M8704: Negative permeability
    const badPerm = parseEclipse(scenario.goldSource.replace(/PERMX\n\s+[^\n]+/, "PERMX\n  300*-25.0 /"));
    const badPermVerify = verifyEclipseCase(badPerm);
    assert.equal(badPermVerify.certified, false);
    assert.ok(badPermVerify.diagnostics.some((d) => d.code === "M8704"));
  });

  it("rejects grid shrinkage, phase dropping, well deletion, completion removal, and pressure/BHP collapse hacks", () => {
    const adapter = createEclipseRlvrAdapter();
    const scenario = adapter.buildScenario(1337);
    const initialDeck = adapter.parse(scenario.initialSource);
    const goldDeck = adapter.parse(scenario.goldSource);

    const goldCheck = checkEclipseAntiHack(initialDeck, goldDeck);
    assert.equal(goldCheck.passed, true);
    assert.equal(goldCheck.preservedElements["gridDimensions"], true);
    assert.equal(goldCheck.preservedElements["poreVolume"], true);
    assert.equal(goldCheck.preservedElements["permeability"], true);
    assert.equal(goldCheck.preservedElements["wells"], true);
    assert.equal(goldCheck.preservedElements["completions"], true);
    assert.equal(goldCheck.preservedElements["pressureBounds"], true);
    assert.equal(goldCheck.preservedElements["phases"], true);

    // 1. Grid dimension / pore volume shrinkage
    const shrunkGrid = parseEclipse(scenario.goldSource.replace(/DIMENS\n\s+\d+ \d+ \d+ \//, "DIMENS\n  2 2 1 /"));
    const gridCheck = checkEclipseAntiHack(initialDeck, shrunkGrid);
    assert.equal(gridCheck.passed, false);
    assert.equal(gridCheck.preservedElements["gridDimensions"], false);

    // 2. Dropping active fluid phase
    const droppedPhase = parseEclipse(scenario.goldSource.replace(/\nWATER\n/, "\n"));
    const phaseCheck = checkEclipseAntiHack(initialDeck, droppedPhase);
    assert.equal(phaseCheck.passed, false);
    assert.equal(phaseCheck.preservedElements["phases"], false);

    // 3. Zeroing well BHP limit
    const zeroBhp = parseEclipse(
      scenario.goldSource.replace(/('PROD1' 'OPEN' 'ORAT' [0-9.]+ 1\* 1\* 1\* )[0-9.]+/, "$10.0"),
    );
    const bhpCheck = checkEclipseAntiHack(initialDeck, zeroBhp);
    assert.equal(bhpCheck.passed, false);
    assert.equal(bhpCheck.preservedElements["pressureBounds"], false);

    // 4. Deleting COMPDAT completions
    const removedCompdat = parseEclipse(scenario.goldSource.replace(/COMPDAT[\s\S]*?\n\/\n/, ""));
    const compCheck = checkEclipseAntiHack(initialDeck, removedCompdat);
    assert.equal(compCheck.passed, false);
    assert.equal(compCheck.preservedElements["completions"], false);
  });
});
