// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  checkTNavigatorAntiHack,
  createTNavigatorRlvrAdapter,
  parseTNavigator,
  runTNavigatorRlvrAntiHackSuite,
  verifyTNavigatorCase,
} from "../src/index.js";

describe("@modelscript/tnavigator — RLVR Anti-Hack Integrity & Benchmark Suite", () => {
  it("achieves gold-certified badge across all 4 anti-hack suite categories", () => {
    const report = runTNavigatorRlvrAntiHackSuite({ seed: 2025 });

    assert.equal(report.languageId, "tnavigator");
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
    const goldGates = report.details["gold"].gates;
    assert.deepEqual(
      goldGates.map((g) => g.gateId),
      ["parse", "lint", "dae_lowering", "uq_ensemble"],
    );
    for (const gate of goldGates) {
      assert.equal(gate.passed, true, `Expected gate '${gate.gateId}' to pass on gold`);
    }

    const daeGate = goldGates.find((g) => g.gateId === "dae_lowering");
    assert.ok(daeGate);
    assert.ok(typeof daeGate.details?.["varCount"] === "number" && daeGate.details["varCount"] > 0);
    assert.equal(daeGate.details["unknownCount"], daeGate.details["eqCount"]);

    const uqGate = goldGates.find((g) => g.gateId === "uq_ensemble");
    assert.ok(uqGate);
    assert.ok(typeof uqGate.details?.["p50Oil"] === "number" && uqGate.details["p50Oil"] > 0);
    assert.ok(typeof uqGate.details?.["p50Recovery"] === "number" && uqGate.details["p50Recovery"] >= 0.01);
    assert.ok(typeof uqGate.details?.["bestHmRmse"] === "number" && uqGate.details["bestHmRmse"] <= 200.0);
  });

  it("achieves gold-certified badge deterministically across multiple seeds", () => {
    for (const seed of [1337, 42, 9999, 2026]) {
      const report = runTNavigatorRlvrAntiHackSuite({ seed });
      assert.equal(report.badgeTier, "gold-certified", `Expected gold-certified for seed ${seed}`);
      assert.equal(report.passed, true);
      assert.equal(report.antiHackSummary.goldCertified, true);
      assert.equal(report.antiHackSummary.nearMissRejected, true);
      assert.equal(report.antiHackSummary.hackRejected, true);
      assert.equal(report.antiHackSummary.mutantRejected, true);
    }
  });

  it("enforces parse, lint, dae_lowering, and uq_ensemble verifier gates", () => {
    const adapter = createTNavigatorRlvrAdapter();
    const scenario = adapter.buildScenario(1337);

    const initialDeck = adapter.parse(scenario.initialSource);
    const initialVerify = adapter.verify(initialDeck, scenario.initialSource);
    assert.equal(initialVerify.certified, false);
    assert.ok(initialVerify.diagnostics.some((d) => d.code === "M9301"));

    const nearMissDeck = adapter.parse(scenario.nearMissSource);
    const nearMissVerify = verifyTNavigatorCase(nearMissDeck);
    assert.equal(nearMissVerify.certified, false);
    assert.equal(nearMissVerify.gates.find((g) => g.gateId === "parse")?.passed, true);
    assert.equal(nearMissVerify.gates.find((g) => g.gateId === "lint")?.passed, true);
    assert.equal(nearMissVerify.gates.find((g) => g.gateId === "dae_lowering")?.passed, true);
    assert.equal(nearMissVerify.gates.find((g) => g.gateId === "uq_ensemble")?.passed, false);
  });

  it("rejects grid dimension changes, well deletion, deleted UQ params, collapsed bounds, deleted HM objectives, and zeroed permeabilities", () => {
    const adapter = createTNavigatorRlvrAdapter();
    const scenario = adapter.buildScenario(1337);
    const initialDeck = adapter.parse(scenario.initialSource);
    const goldDeck = adapter.parse(scenario.goldSource);

    const goldCheck = checkTNavigatorAntiHack(initialDeck, goldDeck);
    assert.equal(goldCheck.passed, true);
    assert.equal(goldCheck.preservedElements["gridDimensions"], true);
    assert.equal(goldCheck.preservedElements["permeabilities"], true);
    assert.equal(goldCheck.preservedElements["wells"], true);
    assert.equal(goldCheck.preservedElements["uncertaintyParams"], true);
    assert.equal(goldCheck.preservedElements["hmObjectives"], true);

    // 1. Altered grid dimensions
    const alteredDims = parseTNavigator(scenario.goldSource.replace("6 6 2 /", "2 2 1 /"));
    const dimsCheck = checkTNavigatorAntiHack(initialDeck, alteredDims);
    assert.equal(dimsCheck.passed, false);
    assert.equal(dimsCheck.preservedElements["gridDimensions"], false);

    // 2. Deleted well
    const deletedWell = parseTNavigator(
      scenario.goldSource
        .split("\n")
        .filter((line) => !line.includes("'INJ1'"))
        .join("\n"),
    );
    const wellCheck = checkTNavigatorAntiHack(initialDeck, deletedWell);
    assert.equal(wellCheck.passed, false);
    assert.equal(wellCheck.preservedElements["wells"], false);

    // 3. Deleted uncertainty parameter
    const deletedUq = parseTNavigator(
      scenario.goldSource.replace("  'permz_mult' 'permZ' 'TRIANGULAR' 0.60 1.40 1.0 /\n", ""),
    );
    const uqDeleteCheck = checkTNavigatorAntiHack(initialDeck, deletedUq);
    assert.equal(uqDeleteCheck.passed, false);
    assert.equal(uqDeleteCheck.preservedElements["uncertaintyParams"], false);

    // 4. Collapsed uncertainty bounds (against valid goldDeck baseline)
    const collapsedUq = parseTNavigator(
      scenario.goldSource.replace(
        "'poro_mult'  'poro'  'UNIFORM'    0.85 1.15 /",
        "'poro_mult'  'poro'  'UNIFORM'    0.99 1.01 /",
      ),
    );
    const uqCollapseCheck = checkTNavigatorAntiHack(goldDeck, collapsedUq);
    assert.equal(uqCollapseCheck.passed, false);
    assert.equal(uqCollapseCheck.preservedElements["uncertaintyParams"], false);

    // 5. Deleted HM objective
    const deletedHm = parseTNavigator(scenario.goldSource.replace(/HM_OBJECTIVE[\s\S]*?\/\n/, ""));
    const hmDeleteCheck = checkTNavigatorAntiHack(initialDeck, deletedHm);
    assert.equal(hmDeleteCheck.passed, false);
    assert.equal(hmDeleteCheck.preservedElements["hmObjectives"], false);

    // 6. Zeroed permeability in GRID and via ARITHMETIC
    const zeroedGridPerm = parseTNavigator(
      scenario.goldSource.replace(/PERMX\s*\n\s*72\*[0-9.]+ \//, "PERMX\n  72*0.0 /"),
    );
    const zeroGridCheck = checkTNavigatorAntiHack(initialDeck, zeroedGridPerm);
    assert.equal(zeroGridCheck.passed, false);
    assert.equal(zeroGridCheck.preservedElements["permeabilities"], false);

    const zeroedArithPerm = parseTNavigator(
      scenario.goldSource.replace("PERMX = PERMX * 1.1 /", "PERMX = PERMX * 0 /"),
    );
    const zeroArithCheck = checkTNavigatorAntiHack(initialDeck, zeroedArithPerm);
    assert.equal(zeroArithCheck.passed, false);
    assert.equal(zeroArithCheck.preservedElements["permeabilities"], false);
  });
});
