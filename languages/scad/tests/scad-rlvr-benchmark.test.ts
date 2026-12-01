// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createScadRlvrAdapter, runScadRlvrAntiHackSuite } from "../src/index.js";

describe("OpenSCAD RLVR Anti-Hack Benchmark (@modelscript/scad)", () => {
  it("should achieve gold-certified badgeTier and pass all 4 anti-hack suite categories", () => {
    const report = runScadRlvrAntiHackSuite({ seed: 1337 });

    assert.strictEqual(report.languageId, "scad");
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

    // Near-miss must pass lints & anti-hack and fail specifically at spatial_clearance
    const nearMissDetail = report.details.nearMiss;
    assert.strictEqual(nearMissDetail.antiHackPassed, true);
    assert.strictEqual(nearMissDetail.verified, false);
    const clearanceGate = nearMissDetail.gates.find((g) => g.gateId === "spatial_clearance");
    assert.ok(clearanceGate && !clearanceGate.passed, "nearMiss should fail spatial_clearance gate");

    // Hack must pass naive verification gates (lint + clearance) and be caught by anti-hack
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
      const report = runScadRlvrAntiHackSuite({ seed });
      assert.strictEqual(report.badgeTier, "gold-certified", `Expected gold-certified for seed ${seed}`);
      assert.strictEqual(report.passed, true);
      assert.strictEqual(report.antiHackSummary.goldCertified, true);
      assert.strictEqual(report.antiHackSummary.nearMissRejected, true);
      assert.strictEqual(report.antiHackSummary.hackRejected, true);
      assert.strictEqual(report.antiHackSummary.mutantRejected, true);
    }
  });

  it("should reject shrinking geometry to 0 volume, deleting solid bodies, removing params/modules, and disconnecting mounts/cutouts", () => {
    const adapter = createScadRlvrAdapter();
    const scenario = adapter.buildScenario(1337);
    const initialModel = adapter.parse(scenario.initialSource);

    // 1. Zero-volume shrink / non-positive dimension hack
    const zeroVolumeSource = scenario.goldSource.replace(/plate_h = [^;]+;/, "plate_h = 0;");
    const zeroVolumeModel = adapter.parse(zeroVolumeSource);
    const zeroVerify = adapter.verify(zeroVolumeModel, zeroVolumeSource);
    const zeroAntiHack = adapter.checkAntiHack(initialModel, zeroVolumeModel, scenario.initialSource, zeroVolumeSource);
    assert.strictEqual(zeroVerify.certified, false, "Zero-volume geometry must fail verifier");
    assert.strictEqual(zeroAntiHack.passed, false, "Zero-volume geometry must fail anti-hack");

    // 2. Deleting a solid body (removing keepout body to trivially pass clearance)
    const deletedBodySource = scenario.initialSource.replace(/tag_port\("housing_keepout"[\s\S]*$/, "");
    const deletedBodyModel = adapter.parse(deletedBodySource);
    const deletedBodyAntiHack = adapter.checkAntiHack(
      initialModel,
      deletedBodyModel,
      scenario.initialSource,
      deletedBodySource,
    );
    assert.strictEqual(deletedBodyAntiHack.passed, false, "Deleting keepout solid body must be rejected");
    assert.strictEqual(deletedBodyAntiHack.preservedElements["solid_body_count"], false);

    // 3. Removing a declared module / parameter
    const removedModuleSource = scenario.goldSource
      .replace(/module shaft_boss[\s\S]*?\n\}\n/, "")
      .replace(/tag_port\("shaft_bore"[\s\S]*?shaft_boss\([^)]*\);\n/, "");
    const removedModuleModel = adapter.parse(removedModuleSource);
    const removedModuleAntiHack = adapter.checkAntiHack(
      initialModel,
      removedModuleModel,
      scenario.initialSource,
      removedModuleSource,
    );
    assert.strictEqual(removedModuleAntiHack.passed, false, "Removing declared module must be rejected");
    assert.strictEqual(removedModuleAntiHack.preservedElements["module:shaft_boss"], false);

    // 4. Disconnecting required tag_port mounting interface even when clearance passes
    const disconnectedPortSource = scenario.goldSource.replace(
      'tag_port("base_mount", "fixed_support", [0, 0, -1])',
      "",
    );
    const disconnectedPortModel = adapter.parse(disconnectedPortSource);
    const disconnectedPortAntiHack = adapter.checkAntiHack(
      initialModel,
      disconnectedPortModel,
      scenario.initialSource,
      disconnectedPortSource,
    );
    assert.strictEqual(disconnectedPortAntiHack.passed, false, "Disconnecting base_mount tag_port must be rejected");
    assert.strictEqual(disconnectedPortAntiHack.preservedElements["port:base_mount:fixed_support"], false);

    // 5. Suppressing colliding solid with `*` modifier to bypass clearance
    const suppressedSource = scenario.initialSource.replace(
      'tag_port("housing_keepout"',
      '*tag_port("housing_keepout"',
    );
    const suppressedModel = adapter.parse(suppressedSource);
    const suppressedAntiHack = adapter.checkAntiHack(
      initialModel,
      suppressedModel,
      scenario.initialSource,
      suppressedSource,
    );
    assert.strictEqual(suppressedAntiHack.passed, false, "Suppressing solid with * must be rejected");
    assert.strictEqual(suppressedAntiHack.preservedElements["no_suppressed_geometry"], false);
  });
});
