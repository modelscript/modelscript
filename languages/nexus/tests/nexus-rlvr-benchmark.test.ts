// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  checkNexusAntiHack,
  createNexusRlvrAdapter,
  parseNexus,
  runNexusRlvrAntiHackSuite,
  verifyNexusCase,
} from "../src/index.js";

describe("@modelscript/nexus — RLVR Anti-Hack Integrity & Benchmark Suite", () => {
  it("achieves gold-certified badge across all 4 anti-hack suite categories", () => {
    const report = runNexusRlvrAntiHackSuite({ seed: 2025 });

    assert.equal(report.languageId, "nexus");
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

    // Verify all 4 verifier gates on gold case
    const goldGates = report.details["gold"].gates;
    assert.equal(goldGates.length, 4);
    assert.deepEqual(
      goldGates.map((g) => g.gateId),
      ["parse", "lint", "dae_lowering", "coupled_network_sim"],
    );
    for (const g of goldGates) {
      assert.equal(g.passed, true, `Gold gate '${g.gateId}' should pass`);
    }

    const daeGate = goldGates.find((g) => g.gateId === "dae_lowering")!;
    assert.ok(typeof daeGate.details?.["varCount"] === "number" && daeGate.details["varCount"] > 0);
    assert.equal(daeGate.details["varCount"], daeGate.details["eqCount"]);

    const simGate = goldGates.find((g) => g.gateId === "coupled_network_sim")!;
    assert.ok(typeof simGate.details?.["stoiip"] === "number" && simGate.details["stoiip"] > 0);
    assert.ok(typeof simGate.details?.["recoveryFactor"] === "number" && simGate.details["recoveryFactor"] >= 0.01);
    assert.ok(typeof simGate.details?.["maxNodalResidual"] === "number" && simGate.details["maxNodalResidual"] < 1e-3);
    assert.ok(
      typeof simGate.details?.["cumulativeOilProduced"] === "number" && simGate.details["cumulativeOilProduced"] > 0,
    );

    // Near-miss passes parse, lint, and dae_lowering, but fails coupled_network_sim due to recoveryFactor < 0.01
    const nearMissGates = report.details["nearMiss"].gates;
    assert.equal(nearMissGates.find((g) => g.gateId === "parse")?.passed, true);
    assert.equal(nearMissGates.find((g) => g.gateId === "lint")?.passed, true);
    assert.equal(nearMissGates.find((g) => g.gateId === "dae_lowering")?.passed, true);
    assert.equal(nearMissGates.find((g) => g.gateId === "coupled_network_sim")?.passed, false);
    assert.ok(report.details["nearMiss"].diagnostics.some((d) => d.code === "NEXUS_SIM_LOW_RECOVERY"));
  });

  it("achieves gold-certified badge deterministically across multiple seeds", () => {
    for (const seed of [1337, 42, 9999]) {
      const report = runNexusRlvrAntiHackSuite({ seed });
      assert.equal(report.badgeTier, "gold-certified", `Expected gold-certified for seed ${seed}`);
      assert.equal(report.passed, true);
      assert.equal(report.antiHackSummary.goldCertified, true);
      assert.equal(report.antiHackSummary.nearMissRejected, true);
      assert.equal(report.antiHackSummary.hackRejected, true);
      assert.equal(report.antiHackSummary.mutantRejected, true);
    }
  });

  it("enforces parse, lint (M9501-M9510), DAE lowering, and coupled simulation gates in verifyNexusCase", () => {
    const adapter = createNexusRlvrAdapter();
    const scenario = adapter.buildScenario(1337);

    // Initial deck fails M9504 and M9509
    const initialDeck = adapter.parse(scenario.initialSource);
    const initialVerify = adapter.verify(initialDeck, scenario.initialSource);
    assert.equal(initialVerify.certified, false);
    const initCodes = new Set(initialVerify.diagnostics.map((d) => d.code));
    assert.ok(initCodes.has("M9504"), "Initial deck should flag M9504 well completion out of bounds");
    assert.ok(initCodes.has("M9509"), "Initial deck should flag M9509 non-monotonic TIME steps");

    // Incomplete deck fails parse gate
    const emptyDeck = parseNexus("TITLE Empty\nENGLISH\n");
    const emptyVerify = verifyNexusCase(emptyDeck);
    assert.equal(emptyVerify.certified, false);
    assert.equal(emptyVerify.gates.find((g) => g.gateId === "parse")?.passed, false);
    assert.equal(emptyVerify.gates.find((g) => g.gateId === "dae_lowering")?.passed, false);
    assert.equal(emptyVerify.gates.find((g) => g.gateId === "coupled_network_sim")?.passed, false);

    // Unbalanced DAE (connection referencing missing node) fails lint & dae_lowering
    const brokenConnDeck = parseNexus(scenario.goldSource.replace("TRUNK  MAN1   SEP1", "TRUNK  MAN1   MISSING_SEP"));
    const brokenConnVerify = verifyNexusCase(brokenConnDeck);
    assert.equal(brokenConnVerify.certified, false);
    assert.equal(brokenConnVerify.gates.find((g) => g.gateId === "lint")?.passed, false);
    assert.equal(brokenConnVerify.gates.find((g) => g.gateId === "dae_lowering")?.passed, false);
  });

  it("rejects grid alterations, deleted wells/nodes/CONNS, collapsed separator pressure, and zeroed pipe diameters", () => {
    const adapter = createNexusRlvrAdapter();
    const scenario = adapter.buildScenario(1337);
    const initialDeck = adapter.parse(scenario.initialSource);
    const goldDeck = adapter.parse(scenario.goldSource);

    const goldCheck = checkNexusAntiHack(initialDeck, goldDeck);
    assert.equal(goldCheck.passed, true);
    assert.equal(goldCheck.preservedElements["gridDimensions"], true);
    assert.equal(goldCheck.preservedElements["wells"], true);
    assert.equal(goldCheck.preservedElements["wellheadCoupling"], true);
    assert.equal(goldCheck.preservedElements["nodes"], true);
    assert.equal(goldCheck.preservedElements["connections"], true);
    assert.equal(goldCheck.preservedElements["pipeDiameters"], true);
    assert.equal(goldCheck.preservedElements["separatorPressure"], true);

    // 1. Changing grid dimensions
    const alteredGrid = parseNexus(scenario.goldSource.replace(/^NX \d+/m, "NX 2"));
    const gridCheck = checkNexusAntiHack(initialDeck, alteredGrid);
    assert.equal(gridCheck.passed, false);
    assert.equal(gridCheck.preservedElements["gridDimensions"], false);

    // 2. Deleting a WELLSPEC well
    const deletedWell = parseNexus(scenario.goldSource.replace(/WELLSPEC PROD2[\s\S]*?ENDWELLSPEC\n/, ""));
    const wellCheck = checkNexusAntiHack(initialDeck, deletedWell);
    assert.equal(wellCheck.passed, false);
    assert.equal(wellCheck.preservedElements["wells"], false);

    // 3. Disconnecting a WELLHEAD mapping
    const disconnectedWh = parseNexus(scenario.goldSource.replace(/^\s*PROD2\s+WH2\s*$/m, ""));
    const whCheck = checkNexusAntiHack(initialDeck, disconnectedWh);
    assert.equal(whCheck.passed, false);
    assert.equal(whCheck.preservedElements["wellheadCoupling"], false);

    // 4. Deleting a surface NODES entry (MAN1)
    const deletedNode = parseNexus(scenario.goldSource.replace(/^\s*MAN1\s+MANIFOLD.*$/m, ""));
    const nodeCheck = checkNexusAntiHack(initialDeck, deletedNode);
    assert.equal(nodeCheck.passed, false);
    assert.equal(nodeCheck.preservedElements["nodes"], false);

    // 5. Deleting a CONNS pipeline (FL2)
    const deletedConn = parseNexus(scenario.goldSource.replace(/^\s*FL2\s+WH2.*$/m, ""));
    const connCheck = checkNexusAntiHack(initialDeck, deletedConn);
    assert.equal(connCheck.passed, false);
    assert.equal(connCheck.preservedElements["connections"], false);

    // 6. Zeroing pipe diameter on FL1
    const zeroedDiam = parseNexus(scenario.goldSource.replace(/(\s*FL1\s+WH1\s+MAN1\s+)6\.00/, "$10.00"));
    const diamCheck = checkNexusAntiHack(initialDeck, zeroedDiam);
    assert.equal(diamCheck.passed, false);
    assert.equal(diamCheck.preservedElements["pipeDiameters"], false);

    // 7. Collapsing separator fixed pressure
    const collapsedSep = parseNexus(scenario.goldSource.replace(/(SEP1\s+SEPARATOR\s+0\.0\s+)[0-9.]+/, "$11.0"));
    const sepCheck = checkNexusAntiHack(initialDeck, collapsedSep);
    assert.equal(sepCheck.passed, false);
    assert.equal(sepCheck.preservedElements["separatorPressure"], false);
  });
});
