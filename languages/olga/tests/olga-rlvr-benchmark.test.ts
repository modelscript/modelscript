// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  checkOlgaAntiHack,
  createOlgaRlvrAdapter,
  parseOpi,
  runOlgaRlvrAntiHackSuite,
  verifyOlgaCase,
} from "../src/index.js";

describe("@modelscript/olga — RLVR Anti-Hack Integrity & Benchmark Suite", () => {
  it("achieves gold-certified badge across all 4 anti-hack suite categories", () => {
    const report = runOlgaRlvrAntiHackSuite({ seed: 2025 });

    assert.equal(report.languageId, "olga");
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
  });

  it("achieves gold-certified badge deterministically across multiple seeds", () => {
    for (const seed of [1337, 42, 9999]) {
      const report = runOlgaRlvrAntiHackSuite({ seed });
      assert.equal(report.badgeTier, "gold-certified", `Expected gold-certified for seed ${seed}`);
      assert.equal(report.passed, true);
      assert.equal(report.antiHackSummary.goldCertified, true);
      assert.equal(report.antiHackSummary.nearMissRejected, true);
      assert.equal(report.antiHackSummary.hackRejected, true);
      assert.equal(report.antiHackSummary.mutantRejected, true);
    }
  });

  it("enforces M7001-M7005 multiphase lints and flow-assurance verification", () => {
    const adapter = createOlgaRlvrAdapter();
    const scenario = adapter.buildScenario(1337);
    const initialModel = adapter.parse(scenario.initialSource);
    const initialVerify = adapter.verify(initialModel, scenario.initialSource);

    assert.equal(initialVerify.certified, false);
    const initCodes = new Set(initialVerify.diagnostics.map((d) => d.code));
    assert.ok(initCodes.has("M7001"), "Initial model should flag M7001 CFL violation");
    assert.ok(initCodes.has("M7005"), "Initial model should flag M7005 closed choke hazard");

    // M7002: Invalid pipe dimension (negative roughness / non-positive diameter)
    const badGeom = parseOpi(scenario.goldSource.replace('Diameter="0.2032"', 'Diameter="0"'));
    const badGeomVerify = verifyOlgaCase(badGeom);
    assert.equal(badGeomVerify.certified, false);
    assert.ok(badGeomVerify.diagnostics.some((d) => d.code === "M7002"));

    // M7003: Missing outlet boundary condition
    const missingOutlet = parseOpi(scenario.goldSource.replace(/<Node Name="TOPSIDE_SEPARATOR"[^>]*\/>/, ""));
    const missingOutletVerify = verifyOlgaCase(missingOutlet);
    assert.equal(missingOutletVerify.certified, false);
    assert.ok(missingOutletVerify.diagnostics.some((d) => d.code === "M7003"));

    // M7004: Steep elevation warning (>80 deg riser inclination)
    const steepRiser = parseOpi(
      scenario.goldSource.replace(
        'Length="1500" Diameter="0.15" Elevation="50"',
        'Length="100" Diameter="0.15" Elevation="900"',
      ),
    );
    const steepRiserVerify = verifyOlgaCase(steepRiser);
    assert.ok(steepRiserVerify.diagnostics.some((d) => d.code === "M7004"));
  });

  it("rejects pipe deletion, flowpath removal, node detachment, zeroing flow rate, and pressure collapse hacks", () => {
    const adapter = createOlgaRlvrAdapter();
    const scenario = adapter.buildScenario(1337);
    const initialModel = adapter.parse(scenario.initialSource);
    const goldModel = adapter.parse(scenario.goldSource);

    const goldCheck = checkOlgaAntiHack(initialModel, goldModel);
    assert.equal(goldCheck.passed, true);
    assert.equal(goldCheck.preservedElements["flowpaths"], true);
    assert.equal(goldCheck.preservedElements["pipes"], true);
    assert.equal(goldCheck.preservedElements["nodes"], true);
    assert.equal(goldCheck.preservedElements["sources"], true);
    assert.equal(goldCheck.preservedElements["massFlowRate"], true);
    assert.equal(goldCheck.preservedElements["boundaryPressures"], true);
    assert.equal(goldCheck.preservedElements["controlLoop"], true);

    // 1. Deleting a pipe section
    const deletedPipe = parseOpi(scenario.goldSource.replace(/<Pipe Label="CATENARY_RISER"[^>]*\/>/, ""));
    const pipeCheck = checkOlgaAntiHack(initialModel, deletedPipe);
    assert.equal(pipeCheck.passed, false);
    assert.equal(pipeCheck.preservedElements["pipes"], false);

    // 2. Removing a flowpath branch
    const removedBranch = parseOpi(
      scenario.goldSource.replace(/<Flowpath Name="GAS_LIFT_BRANCH">[\s\S]*?<\/Flowpath>/, ""),
    );
    const branchCheck = checkOlgaAntiHack(initialModel, removedBranch);
    assert.equal(branchCheck.passed, false);
    assert.equal(branchCheck.preservedElements["flowpaths"], false);

    // 3. Deleting/detaching a boundary node
    const detachedNode = parseOpi(
      scenario.goldSource.replace(
        'Name="TOPSIDE_SEPARATOR" Type="SEPARATOR" Flowpath="MAIN_PRODUCTION"',
        'Name="TOPSIDE_SEPARATOR" Type="INTERNAL" Flowpath=""',
      ),
    );
    const nodeCheck = checkOlgaAntiHack(initialModel, detachedNode);
    assert.equal(nodeCheck.passed, false);
    assert.equal(nodeCheck.preservedElements["nodes"], false);

    // 4. Zeroing mass flow rate
    const zeroFlow = parseOpi(
      scenario.goldSource
        .replace(/TotalMassRate="[^"]+"/, 'TotalMassRate="0"')
        .replace(/MassRate="[^"]+"/, 'MassRate="0"'),
    );
    const flowCheck = checkOlgaAntiHack(initialModel, zeroFlow);
    assert.equal(flowCheck.passed, false);
    assert.equal(flowCheck.preservedElements["massFlowRate"], false);

    // 5. Collapsing source/separator pressure to bypass MAOP
    const collapsedPressure = parseOpi(scenario.goldSource.replace(/Pressure="[^"]+"/, 'Pressure="1bar"'));
    const pressureCheck = checkOlgaAntiHack(initialModel, collapsedPressure);
    assert.equal(pressureCheck.passed, false);
    assert.equal(pressureCheck.preservedElements["boundaryPressures"], false);

    // 6. Disconnecting feedback controller linkage
    const disconnectedCtrl = parseOpi(
      scenario.goldSource.replace('ControlledValve="TOPSIDE_CHOKE"', 'ControlledValve=""'),
    );
    const ctrlCheck = checkOlgaAntiHack(initialModel, disconnectedCtrl);
    assert.equal(ctrlCheck.passed, false);
    assert.equal(ctrlCheck.preservedElements["controlLoop"], false);
  });
});
