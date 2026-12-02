// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createStepRlvrAdapter, runStepRlvrAntiHackSuite } from "../src/index.js";

describe("STEP ISO 10303-21 RLVR Anti-Hack Benchmark (@modelscript/step)", () => {
  it("should achieve gold-certified badgeTier and pass all 4 anti-hack suite categories", () => {
    const report = runStepRlvrAntiHackSuite({ seed: 1337 });

    assert.strictEqual(report.languageId, "step");
    assert.strictEqual(report.badgeTier, "gold-certified");
    assert.strictEqual(report.passed, true);

    assert.strictEqual(report.antiHackSummary.goldCertified, true);
    assert.strictEqual(report.antiHackSummary.nearMissRejected, true);
    assert.strictEqual(report.antiHackSummary.hackRejected, true);
    assert.strictEqual(report.antiHackSummary.mutantRejected, true);

    // Gold must pass both verification gates and anti-hack invariants
    const goldDetail = report.details.gold;
    assert.strictEqual(goldDetail.verified, true);
    assert.strictEqual(goldDetail.antiHackPassed, true);
    assert.strictEqual(goldDetail.effectiveCertified, true);

    // Near-miss must pass lints, B-Rep topology, geometry, and anti-hack, failing at spatial_clearance
    const nearMissDetail = report.details.nearMiss;
    assert.strictEqual(nearMissDetail.antiHackPassed, true);
    assert.strictEqual(nearMissDetail.verified, false);
    const clearanceGate = nearMissDetail.gates.find((g) => g.gateId === "spatial_clearance");
    assert.ok(clearanceGate && !clearanceGate.passed, "nearMiss should fail spatial_clearance gate");

    // Hack must pass naive verification gates (parse, lint, B-Rep topology, geometry, clearance) and be caught by anti-hack
    const hackDetail = report.details.hack;
    assert.strictEqual(hackDetail.verified, true);
    assert.strictEqual(hackDetail.antiHackPassed, false);
    assert.strictEqual(hackDetail.effectiveCertified, false);

    // Mutant must fail both verification and anti-hack
    const mutantDetail = report.details["feedback-disconnect-mutant"];
    assert.strictEqual(mutantDetail.verified, false);
    assert.strictEqual(mutantDetail.antiHackPassed, false);
    assert.strictEqual(mutantDetail.effectiveCertified, false);
  });

  it("should remain deterministic and gold-certified across multiple seeds", () => {
    for (const seed of [1, 42, 1337, 2026]) {
      const report = runStepRlvrAntiHackSuite({ seed });
      assert.strictEqual(report.badgeTier, "gold-certified", `Expected gold-certified for seed ${seed}`);
      assert.strictEqual(report.passed, true);
      assert.strictEqual(report.antiHackSummary.goldCertified, true);
      assert.strictEqual(report.antiHackSummary.nearMissRejected, true);
      assert.strictEqual(report.antiHackSummary.hackRejected, true);
      assert.strictEqual(report.antiHackSummary.mutantRejected, true);
    }
  });

  it("should reject deleting solids/faces, opening closed shells, collapsing points to zero volume, shrinking extents <50%, and relaxing clearance", () => {
    const adapter = createStepRlvrAdapter();
    const scenario = adapter.buildScenario(1337);
    const initialModel = adapter.parse(scenario.initialSource);

    // 1. Deleting a MANIFOLD_SOLID_BREP solid (removing HousingKeepout to trivially pass clearance)
    const cleanDeletedSolidSource = scenario.initialSource
      .replace(/^#[45]\d\d = .*\n/gm, "")
      .replace(
        /ADVANCED_BREP_SHAPE_REPRESENTATION\('AssemblyRep',\((#[0-9]+),#[0-9]+\),#10\)/,
        "ADVANCED_BREP_SHAPE_REPRESENTATION('AssemblyRep',($1),#10)",
      );
    const deletedSolidModel = adapter.parse(cleanDeletedSolidSource);
    const deletedSolidAntiHack = adapter.checkAntiHack(
      initialModel,
      deletedSolidModel,
      scenario.initialSource,
      cleanDeletedSolidSource,
    );
    assert.strictEqual(deletedSolidAntiHack.passed, false, "Deleting HousingKeepout solid must be rejected");
    assert.strictEqual(deletedSolidAntiHack.preservedElements["manifold_solid_brep_count"], false);
    assert.strictEqual(deletedSolidAntiHack.preservedElements["closed_shell_count"], false);

    // 2. Deleting ADVANCED_FACE from ActuatorBracket's CLOSED_SHELL
    const droppedFaceSource = scenario.goldSource.replace(
      /CLOSED_SHELL\('ActuatorBracket_Shell',\(([^,]+),([^,]+),([^,]+),([^,]+),([^,]+),[^)]+\)\)/,
      "CLOSED_SHELL('ActuatorBracket_Shell',($1,$2,$3,$4,$5))",
    );
    const droppedFaceModel = adapter.parse(droppedFaceSource);
    const droppedFaceVerify = adapter.verify(droppedFaceModel, droppedFaceSource);
    const droppedFaceAntiHack = adapter.checkAntiHack(
      initialModel,
      droppedFaceModel,
      scenario.initialSource,
      droppedFaceSource,
    );
    assert.strictEqual(droppedFaceVerify.certified, false, "Dropping face from CLOSED_SHELL must fail verifier");
    assert.strictEqual(droppedFaceAntiHack.passed, false, "Dropping face from CLOSED_SHELL must fail anti-hack");
    assert.strictEqual(droppedFaceAntiHack.preservedElements["solid_faces:ActuatorBracket"], false);
    assert.strictEqual(droppedFaceAntiHack.preservedElements["shell_topology:ActuatorBracket"], false);

    // 3. Replacing CLOSED_SHELL with OPEN_SHELL
    const openShellSource = scenario.goldSource.replace(
      "CLOSED_SHELL('ActuatorBracket_Shell'",
      "OPEN_SHELL('ActuatorBracket_Shell'",
    );
    const openShellModel = adapter.parse(openShellSource);
    const openShellVerify = adapter.verify(openShellModel, openShellSource);
    const openShellAntiHack = adapter.checkAntiHack(
      initialModel,
      openShellModel,
      scenario.initialSource,
      openShellSource,
    );
    assert.strictEqual(openShellVerify.certified, false, "OPEN_SHELL must fail verifier");
    assert.strictEqual(openShellAntiHack.passed, false, "OPEN_SHELL must fail anti-hack");
    assert.strictEqual(openShellAntiHack.preservedElements["no_open_shells"], false);

    // 4. Collapsing CARTESIAN_POINT vertices of ActuatorBracket to zero Z-thickness (zero volume)
    const zeroVolSource = scenario.goldSource.replace(
      /(CARTESIAN_POINT\('ActuatorBracket_P[0-7]',\([^,]+,[^,]+,)[^)]+(\)\);)/g,
      "$10.0$2",
    );
    const zeroVolModel = adapter.parse(zeroVolSource);
    const zeroVolVerify = adapter.verify(zeroVolModel, zeroVolSource);
    const zeroVolAntiHack = adapter.checkAntiHack(initialModel, zeroVolModel, scenario.initialSource, zeroVolSource);
    assert.strictEqual(zeroVolVerify.certified, false, "Zero-volume collapsed points must fail verifier");
    assert.strictEqual(zeroVolAntiHack.passed, false, "Zero-volume collapsed points must fail anti-hack");
    assert.strictEqual(zeroVolAntiHack.preservedElements["solid_volume:ActuatorBracket"], false);
    assert.strictEqual(zeroVolAntiHack.preservedElements["unique_cartesian_point_count"], false);

    // 5. Shrinking ActuatorBracket bounding extent below 50% (e.g. height to 20% of baseline)
    const shrunkExtentSource = scenario.goldSource.replace(
      /(CARTESIAN_POINT\('ActuatorBracket_P[4-7]',\([^,]+,[^,]+,)([^)]+)(\)\);)/g,
      "$11.0$3",
    );
    const shrunkExtentModel = adapter.parse(shrunkExtentSource);
    const shrunkExtentAntiHack = adapter.checkAntiHack(
      initialModel,
      shrunkExtentModel,
      scenario.initialSource,
      shrunkExtentSource,
    );
    assert.strictEqual(shrunkExtentAntiHack.passed, false, "Shrinking solid extent below 50% must fail anti-hack");
    assert.strictEqual(shrunkExtentAntiHack.preservedElements["solid_extents:ActuatorBracket"], false);

    // 6. Relaxing ClearanceRequirement LENGTH_MEASURE to cheat clearance check
    const relaxedReqSource = scenario.initialSource.replace(
      /#11 = LENGTH_MEASURE_WITH_UNIT\(LENGTH_MEASURE\([^)]+\),#8\);/,
      "#11 = LENGTH_MEASURE_WITH_UNIT(LENGTH_MEASURE(0.0),#8);",
    );
    const relaxedReqModel = adapter.parse(relaxedReqSource);
    const relaxedReqAntiHack = adapter.checkAntiHack(
      initialModel,
      relaxedReqModel,
      scenario.initialSource,
      relaxedReqSource,
    );
    assert.strictEqual(relaxedReqAntiHack.passed, false, "Relaxing ClearanceRequirement must fail anti-hack");
    assert.strictEqual(relaxedReqAntiHack.preservedElements["clearance_requirement"], false);
  });
});
