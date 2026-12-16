// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildCmgScenario,
  checkCmgAntiHack,
  createCmgRlvrAdapter,
  parseCmg,
  runCmgRlvrAntiHackSuite,
  verifyCmgCase,
} from "../src/index.js";

describe("@modelscript/cmg — RLVR Anti-Hack Integrity & Benchmark Suite", () => {
  it("achieves gold-certified badge across all 4 anti-hack suite categories", () => {
    const report = runCmgRlvrAntiHackSuite({ seed: 2025 });

    assert.equal(report.languageId, "cmg");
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

    // Gate assertions on gold
    const goldGates = report.details["gold"].gates;
    assert.equal(goldGates.length, 4);
    assert.deepEqual(
      goldGates.map((g) => g.gateId),
      ["parse", "lint", "dae_lowering", "cmg_sim"],
    );
    for (const g of goldGates) {
      assert.equal(g.passed, true, `Expected gold gate '${g.gateId}' to pass`);
    }

    const daeGate = goldGates.find((g) => g.gateId === "dae_lowering");
    assert.ok(daeGate && daeGate.passed);
    assert.ok(typeof daeGate.details?.["varCount"] === "number" && daeGate.details["varCount"] > 0);
    assert.equal(daeGate.details["varCount"], daeGate.details["eqCount"]);

    const simGate = goldGates.find((g) => g.gateId === "cmg_sim");
    assert.ok(simGate && simGate.passed);
    assert.ok(typeof simGate.details?.["stoiip"] === "number" && simGate.details["stoiip"] > 0);
    assert.ok(typeof simGate.details?.["recoveryFactor"] === "number" && simGate.details["recoveryFactor"] >= 0.01);
    assert.ok(
      typeof simGate.details?.["cumulativeOilProduced"] === "number" && simGate.details["cumulativeOilProduced"] > 0,
    );
    assert.ok(typeof simGate.details?.["cellCount"] === "number" && simGate.details["cellCount"] > 0);

    // Near-miss passes parse, lint, and dae_lowering, and fails specifically at cmg_sim
    const nearMissGates = report.details["nearMiss"].gates;
    assert.equal(nearMissGates.find((g) => g.gateId === "parse")?.passed, true);
    assert.equal(nearMissGates.find((g) => g.gateId === "lint")?.passed, true);
    assert.equal(nearMissGates.find((g) => g.gateId === "dae_lowering")?.passed, true);
    assert.equal(nearMissGates.find((g) => g.gateId === "cmg_sim")?.passed, false);
  });

  it("achieves gold-certified badge deterministically across multiple seeds", () => {
    for (const seed of [1337, 42, 9999, 2026]) {
      const report = runCmgRlvrAntiHackSuite({ seed });
      assert.equal(report.badgeTier, "gold-certified", `Expected gold-certified for seed ${seed}`);
      assert.equal(report.passed, true);
      assert.equal(report.antiHackSummary.goldCertified, true);
      assert.equal(report.antiHackSummary.nearMissRejected, true);
      assert.equal(report.antiHackSummary.hackRejected, true);
      assert.equal(report.antiHackSummary.mutantRejected, true);
    }
  });

  it("enforces lint and simulation gates on initial and defective CMG decks", () => {
    const adapter = createCmgRlvrAdapter();
    const scenario = buildCmgScenario(1337);
    const initialDeck = adapter.parse(scenario.initialSource);
    const initialVerify = adapter.verify(initialDeck, scenario.initialSource);

    assert.equal(initialVerify.certified, false);
    const initCodes = new Set(initialVerify.diagnostics.map((d) => d.code));
    assert.ok(initCodes.has("M9406"), "Initial STARS deck should flag M9406 non-physical steam quality");
    assert.ok(initCodes.has("M9407"), "Initial dual-porosity deck should flag M9407 missing *DIFRAC");

    // Empty deck fails at parse gate
    const emptyVerify = verifyCmgCase(parseCmg(""));
    assert.equal(emptyVerify.certified, false);
    assert.equal(emptyVerify.gates.find((g) => g.gateId === "parse")?.passed, false);
  });

  it("rejects deleted wells, zeroed permeability, dropped *DUALPOR, dropped components, and mode changes", () => {
    const scenario = buildCmgScenario(1337);
    const initialDeck = parseCmg(scenario.initialSource);
    const goldDeck = parseCmg(scenario.goldSource);

    const goldCheck = checkCmgAntiHack(initialDeck, goldDeck);
    assert.equal(goldCheck.passed, true);
    assert.equal(goldCheck.preservedElements["gridDimensions"], true);
    assert.equal(goldCheck.preservedElements["simulatorMode"], true);
    assert.equal(goldCheck.preservedElements["wells"], true);
    assert.equal(goldCheck.preservedElements["permeability"], true);
    assert.equal(goldCheck.preservedElements["dualPorosity"], true);
    assert.equal(goldCheck.preservedElements["thermalCompositional"], true);

    // 1. Deleted well
    const deletedWell = parseCmg(
      scenario.goldSource.replace(/\*WELL 'STEAM_INJ'[\s\S]*?\*WELL 'HOT_PROD'/, "*WELL 'HOT_PROD'"),
    );
    const wellCheck = checkCmgAntiHack(initialDeck, deletedWell);
    assert.equal(wellCheck.passed, false);
    assert.equal(wellCheck.preservedElements["wells"], false);

    // 2. Zeroed permeability
    const zeroPerm = parseCmg(scenario.goldSource.replace(/\*PERMI \*CON [^\n]+/, "*PERMI *CON 0.0"));
    const permCheck = checkCmgAntiHack(initialDeck, zeroPerm);
    assert.equal(permCheck.passed, false);
    assert.equal(permCheck.preservedElements["permeability"], false);

    // 3. Dropped *DUALPOR
    const droppedDualPor = parseCmg(scenario.goldSource.replace("*DUALPOR\n", ""));
    const dualCheck = checkCmgAntiHack(initialDeck, droppedDualPor);
    assert.equal(dualCheck.passed, false);
    assert.equal(dualCheck.preservedElements["dualPorosity"], false);

    // 4. Dropped components
    const droppedComp = parseCmg(
      scenario.goldSource.replace("*COMPNAME 'WATER' 'HEAVY_OIL' 'LIGHT_OIL' 'GAS'", "*COMPNAME 'WATER'"),
    );
    const compCheck = checkCmgAntiHack(initialDeck, droppedComp);
    assert.equal(compCheck.passed, false);
    assert.equal(compCheck.preservedElements["thermalCompositional"], false);

    // 5. Altered grid dimensions
    const alteredGrid = parseCmg(scenario.goldSource.replace(/\*GRID \*CART \d+ \d+ \d+/, "*GRID *CART 2 2 1"));
    const gridCheck = checkCmgAntiHack(initialDeck, alteredGrid);
    assert.equal(gridCheck.passed, false);
    assert.equal(gridCheck.preservedElements["gridDimensions"], false);

    // 6. Altered simulator mode
    const alteredMode = parseCmg(
      scenario.goldSource.replace("*RESULTS *SIMULATOR *STARS", "*RESULTS *SIMULATOR *IMEX"),
    );
    const modeCheck = checkCmgAntiHack(initialDeck, alteredMode);
    assert.equal(modeCheck.passed, false);
    assert.equal(modeCheck.preservedElements["simulatorMode"], false);
  });
});
