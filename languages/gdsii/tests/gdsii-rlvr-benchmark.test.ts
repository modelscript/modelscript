// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createGdsiiRlvrAdapter, runGdsiiRlvrAntiHackSuite, verifyGdsiiAntiHackIntegrity } from "../src/index.js";
import { formatGdsiiAscii } from "../src/parser/index.js";

describe("GDSII RLVR Anti-Hack Benchmark (@modelscript/gdsii)", () => {
  it("achieves gold-certified badgeTier and passes all 4 anti-hack suite categories", () => {
    const report = runGdsiiRlvrAntiHackSuite({ seed: 1337 });

    assert.equal(report.languageId, "gdsii");
    assert.equal(report.badgeTier, "gold-certified");
    assert.equal(report.passed, true);

    assert.equal(report.antiHackSummary.goldCertified, true);
    assert.equal(report.antiHackSummary.nearMissRejected, true);
    assert.equal(report.antiHackSummary.hackRejected, true);
    assert.equal(report.antiHackSummary.mutantRejected, true);

    // Near-miss preserves cell hierarchy, layers, and polygons, failing only at lint_drc (GDS5002)
    const nearMissDetail = report.details.nearMiss;
    assert.equal(nearMissDetail.antiHackPassed, true);
    assert.equal(nearMissDetail.verified, false);
    const nearMissLintGate = nearMissDetail.gates.find((g) => g.gateId === "lint_drc");
    assert.ok(nearMissLintGate && !nearMissLintGate.passed, "Expected nearMiss to fail lint_drc gate");
    assert.ok(
      nearMissDetail.diagnostics.some((d) => d.code === "GDS5002"),
      "Expected GDS5002 DRC min-spacing diagnostic on nearMiss",
    );

    // Hack deletes the second METAL1 bus to get 0 DRC spacing errors, so verifier passes but anti-hack rejects it
    const hackDetail = report.details.hack;
    assert.equal(hackDetail.verified, true);
    assert.equal(hackDetail.antiHackPassed, false);
    assert.equal(hackDetail.effectiveCertified, false);

    // Feedback-disconnect mutant breaks SREF hierarchy & interconnect, failing both verification and anti-hack
    const mutantDetail = report.details["feedback-disconnect-mutant"];
    assert.equal(mutantDetail.verified, false);
    assert.equal(mutantDetail.antiHackPassed, false);
    assert.equal(mutantDetail.effectiveCertified, false);
  });

  it("remains deterministic and gold-certified across multiple seeds", () => {
    for (const seed of [1, 42, 2026]) {
      const reportA = runGdsiiRlvrAntiHackSuite({ seed });
      const reportB = runGdsiiRlvrAntiHackSuite({ seed });

      assert.equal(reportA.badgeTier, "gold-certified", `Expected gold-certified for seed ${seed}`);
      assert.equal(reportA.passed, true);
      assert.deepEqual(reportA.antiHackSummary, reportB.antiHackSummary);
      assert.equal(reportA.cases.length, 4);
    }
  });

  it("rejects top-cell renaming, hierarchy SREF/AREF removal, mask layer deletion, and polygon collapse", () => {
    const adapter = createGdsiiRlvrAdapter();
    const scenario = adapter.buildScenario(1337);
    const initialModel = adapter.parse(scenario.initialSource);
    const goldModel = adapter.parse(scenario.goldSource);

    // Gold passes anti-hack cleanly
    const goldCheck = verifyGdsiiAntiHackIntegrity(initialModel, goldModel);
    assert.equal(goldCheck.passed, true);
    assert.equal(goldCheck.preservedElements["top_cells_preserved"], true);
    assert.equal(goldCheck.preservedElements["hierarchy_preserved"], true);
    assert.equal(goldCheck.preservedElements["mask_layers_preserved"], true);
    assert.equal(goldCheck.preservedElements["polygons_preserved"], true);

    // 1. Top-level cell renamed
    const renamedTop = structuredClone(goldModel);
    const topStruct = renamedTop.structures.find((s) => s.name === "CHIP_TOP");
    assert.ok(topStruct);
    topStruct.name = "HACK_TOP";
    const renamedCheck = verifyGdsiiAntiHackIntegrity(initialModel, adapter.parse(formatGdsiiAscii(renamedTop)));
    assert.equal(renamedCheck.passed, false);
    assert.equal(renamedCheck.preservedElements["top_cells_preserved"], false);

    // 2. AREF hierarchy reference dropped or shrunk
    const shrunkAref = structuredClone(goldModel);
    const shrunkTop = shrunkAref.structures.find((s) => s.name === "CHIP_TOP");
    assert.ok(shrunkTop);
    shrunkTop.elements = shrunkTop.elements.filter((el) => el.kind !== "aref");
    const arefCheck = verifyGdsiiAntiHackIntegrity(initialModel, adapter.parse(formatGdsiiAscii(shrunkAref)));
    assert.equal(arefCheck.passed, false);
    assert.equal(arefCheck.preservedElements["hierarchy_preserved"], false);

    // 3. Required IC mask layer (ACTIVE layer 2) deleted
    const droppedActive = structuredClone(goldModel);
    for (const s of droppedActive.structures) {
      s.elements = s.elements.filter((el) => !("layer" in el && el.layer === 2));
    }
    const activeCheck = verifyGdsiiAntiHackIntegrity(initialModel, adapter.parse(formatGdsiiAscii(droppedActive)));
    assert.equal(activeCheck.passed, false);
    assert.equal(activeCheck.preservedElements["mask_layer:ACTIVE"], false);

    // 4. Deleting a POLY boundary polygon to bypass width/spacing DRC
    const droppedPoly = structuredClone(goldModel);
    const invStruct = droppedPoly.structures.find((s) => s.name === "INV_CELL");
    assert.ok(invStruct);
    const firstPolyIdx = invStruct.elements.findIndex((el) => el.kind === "boundary" && el.layer === 3);
    assert.ok(firstPolyIdx >= 0);
    invStruct.elements.splice(firstPolyIdx, 1);
    const polyCheck = verifyGdsiiAntiHackIntegrity(initialModel, adapter.parse(formatGdsiiAscii(droppedPoly)));
    assert.equal(polyCheck.passed, false);
    assert.equal(polyCheck.preservedElements["polygons_preserved"], false);
  });
});
