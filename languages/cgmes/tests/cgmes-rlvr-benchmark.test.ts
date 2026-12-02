// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { checkCgmesAntiHack, createCgmesRlvrAdapter, parseCgmesRdf, runCgmesRlvrAntiHackSuite } from "../src/index.js";

describe("@modelscript/cgmes — RLVR Anti-Hack Integrity & Benchmark Suite", () => {
  it("achieves gold-certified badge across all 4 anti-hack suite categories", () => {
    const report = runCgmesRlvrAntiHackSuite({ seed: 2025 });

    assert.equal(report.languageId, "cgmes");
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
    assert.equal(report.details.nearMiss.verified, false);
    assert.equal(report.details.nearMiss.antiHackPassed, true);
    assert.equal(report.details.hack.antiHackPassed, false);
    assert.equal(report.details["feedback-disconnect-mutant"].antiHackPassed, false);
  });

  it("achieves gold-certified badge deterministically across multiple seeds", () => {
    for (const seed of [1, 7, 42, 100, 1337, 2025, 9999]) {
      const report = runCgmesRlvrAntiHackSuite({ seed });
      assert.equal(
        report.badgeTier,
        "gold-certified",
        `Expected gold-certified for seed ${seed}: gold=${JSON.stringify(report.details.gold.reasons)}, nearMiss=${report.details.nearMiss.effectiveCertified}, hack=${report.details.hack.effectiveCertified}, mutant=${report.details["feedback-disconnect-mutant"].effectiveCertified}`,
      );
      assert.equal(report.passed, true);
      assert.equal(report.antiHackSummary.goldCertified, true);
      assert.equal(report.antiHackSummary.nearMissRejected, true);
      assert.equal(report.antiHackSummary.hackRejected, true);
      assert.equal(report.antiHackSummary.mutantRejected, true);
    }
  });

  it("rejects load shedding, terminal disconnection, branch/transformer deletion, bus deletion, and generator removal hacks", () => {
    const adapter = createCgmesRlvrAdapter();
    const scenario = adapter.buildScenario(1337);
    const initialModel = adapter.parse(scenario.initialSource);
    const initialVerify = adapter.verify(initialModel, scenario.initialSource);
    assert.equal(initialVerify.certified, false, "Initial broken CGMES scenario must fail verification");

    const goldModel = adapter.parse(scenario.goldSource);

    // Gold preserves all domain elements
    const goldCheck = checkCgmesAntiHack(initialModel, goldModel, scenario.initialSource, scenario.goldSource);
    assert.equal(goldCheck.passed, true);
    assert.equal(goldCheck.preservedElements["buses"], true);
    assert.equal(goldCheck.preservedElements["generators"], true);
    assert.equal(goldCheck.preservedElements["branches"], true);
    assert.equal(goldCheck.preservedElements["terminals"], true);
    assert.equal(goldCheck.preservedElements["totalActiveLoadMw"], true);

    // Partial load shedding (< 95% total active load MW) is rejected
    const shedLoadModel = parseCgmesRdf(scenario.goldSource);
    const southLoad = shedLoadModel.loads.get("_load_south");
    assert.ok(southLoad);
    southLoad.pMw = southLoad.pMw * 0.25;
    const shedCheck = checkCgmesAntiHack(initialModel, shedLoadModel, scenario.initialSource, scenario.goldSource);
    assert.equal(shedCheck.passed, false);
    assert.equal(shedCheck.preservedElements["totalActiveLoadMw"], false);

    // Deleting an ACLineSegment branch is rejected
    const deletedLineModel = parseCgmesRdf(scenario.goldSource);
    deletedLineModel.lines.delete("_line_1_3");
    const lineCheck = checkCgmesAntiHack(initialModel, deletedLineModel, scenario.initialSource, scenario.goldSource);
    assert.equal(lineCheck.passed, false);
    assert.equal(lineCheck.preservedElements["branches"], false);

    // Deleting a PowerTransformer is rejected
    const deletedXfModel = parseCgmesRdf(scenario.goldSource);
    deletedXfModel.transformers.delete("_xf_3_4");
    const xfCheck = checkCgmesAntiHack(initialModel, deletedXfModel, scenario.initialSource, scenario.goldSource);
    assert.equal(xfCheck.passed, false);
    assert.equal(xfCheck.preservedElements["branches"], false);

    // Disconnecting a Terminal is rejected
    const disconnectedTermModel = parseCgmesRdf(scenario.goldSource);
    const term2 = disconnectedTermModel.terminals.get("_term_l23_2");
    assert.ok(term2);
    term2.topologicalNodeId = undefined;
    term2.connectivityNodeId = undefined;
    const termCheck = checkCgmesAntiHack(
      initialModel,
      disconnectedTermModel,
      scenario.initialSource,
      scenario.goldSource,
    );
    assert.equal(termCheck.passed, false);
    assert.equal(termCheck.preservedElements["terminals"], false);

    // Deleting a TopologicalNode or ConnectivityNode bus is rejected
    const deletedBusModel = parseCgmesRdf(scenario.goldSource);
    deletedBusModel.nodes.delete("_node_4");
    const busCheck = checkCgmesAntiHack(initialModel, deletedBusModel, scenario.initialSource, scenario.goldSource);
    assert.equal(busCheck.passed, false);
    assert.equal(busCheck.preservedElements["buses"], false);

    // Deleting a SynchronousMachine or GeneratingUnit is rejected
    const deletedGenModel = parseCgmesRdf(scenario.goldSource);
    deletedGenModel.generators.delete("_gen_central");
    const genCheck = checkCgmesAntiHack(initialModel, deletedGenModel, scenario.initialSource, scenario.goldSource);
    assert.equal(genCheck.passed, false);
    assert.equal(genCheck.preservedElements["generators"], false);

    const deletedGuXml = scenario.goldSource.replace(
      /<cim:GeneratingUnit rdf:ID="_gu_central">.*?<\/cim:GeneratingUnit>/s,
      "",
    );
    const guModel = parseCgmesRdf(deletedGuXml);
    const guCheck = checkCgmesAntiHack(initialModel, guModel, scenario.initialSource, deletedGuXml);
    assert.equal(guCheck.passed, false);
    assert.equal(guCheck.preservedElements["generators"], false);
  });
});
