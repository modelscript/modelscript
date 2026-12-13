// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  applyIfcPlacementTransform,
  compileIfcDocument,
  computeEgressTravelPaths,
  detectIfcClashes,
  indexIfcDocument,
  lintIfcContent,
  lowerIfcToThermalDae,
  resizeIfcElement,
  sliceAllDocumentFloorplans,
  updateIfcPropertyValue,
  verifyIfcBuildingCodesSync,
  verifyIfcCodePackSync,
} from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const caseStudyDir = path.resolve(
  __dirname,
  "../../../apps/docs/docs/blog/posts/2026-12-13-open-source-ifc-scad-qif-syria-reconstruction/files",
);

describe("Great Mosque of Aleppo Heritage Reconstruction IFC Case Study", () => {
  it("flags the intentional pre-audit defects and verifies 100% green post-repair", () => {
    const ifcPath = path.join(caseStudyDir, "aleppo_great_mosque.ifc");
    const ifcText = fs.readFileSync(ifcPath, "utf8");

    const index = indexIfcDocument(ifcText);
    assert.strictEqual(index.schema, "IFC4");
    assert(index.entities.length >= 5000, `Expected multi-domain IFC entities >= 5000, got ${index.entities.length}`);
    assert.strictEqual(
      index.entitiesByType.get("IFCDISTRIBUTIONSYSTEM")?.length ?? 0,
      6,
      "Expected 6 semantic IFCDISTRIBUTIONSYSTEM groups across HVAC, Plumbing, Electrical, and Fire",
    );
    assert(
      (index.entitiesByType.get("IFCRELCONNECTSPORTS")?.length ?? 0) >= 8,
      "Expected >= 8 IFCRELCONNECTSPORTS topological MEP chains",
    );

    const meshes = compileIfcDocument(index, { applyVoids: true });
    assert(meshes.length >= 350, `Expected rich multi-domain tessellated meshes >= 350, got ${meshes.length}`);

    const floorplans = sliceAllDocumentFloorplans(index, meshes);
    assert.strictEqual(floorplans.length, 4);

    const lints = lintIfcContent(ifcText, index);
    assert.strictEqual(lints.length, 1);
    assert.strictEqual(lints[0]?.code, "IFC5004");

    const clashes = detectIfcClashes(meshes, { index, minClearanceM: 0 });
    assert.strictEqual(clashes.length, 1);
    assert(
      (clashes[0]!.elementA.name.includes("SteelTieBeam_B102") &&
        clashes[0]!.elementB.name.includes("ConservationDuct_D101")) ||
        (clashes[0]!.elementB.name.includes("SteelTieBeam_B102") &&
          clashes[0]!.elementA.name.includes("ConservationDuct_D101")),
      `Unexpected clash pair: ${clashes[0]!.elementA.name} vs ${clashes[0]!.elementB.name}`,
    );

    const witnesses = verifyIfcBuildingCodesSync(index);
    const byCategory = new Map(witnesses.map((w) => [w.category, w]));
    assert.strictEqual(byCategory.get("egress")?.passed, false);
    assert.strictEqual(byCategory.get("fire")?.passed, false);
    assert.strictEqual(byCategory.get("envelope")?.passed, true);
    assert.strictEqual(byCategory.get("clearance")?.passed, true);

    assert.strictEqual(verifyIfcCodePackSync(index, meshes, "ASHRAE-90.1-2022").passed, true);
    assert.strictEqual(verifyIfcCodePackSync(index, meshes, "IBC-2024").passed, false);
    assert.strictEqual(verifyIfcCodePackSync(index, meshes, "ADA-2010").passed, false);

    const egressPaths = computeEgressTravelPaths(index, meshes);
    const reachable = egressPaths.filter((p) => p.reachable && Number.isFinite(p.travelDistanceM));
    assert(reachable.length >= 3, `Expected >= 3 reachable egress paths, got ${reachable.length}`);

    const thermal = lowerIfcToThermalDae(index, { outdoorTempK: 313.15, internalGainWPerM2: 0.5 });
    assert.strictEqual(thermal.zoneCount, 6);
    assert.strictEqual(thermal.equationCount, 6);

    const findId = (typeName: string, nameFragment: string) => {
      const hit = (index.entitiesByType.get(typeName) ?? []).find((e) => {
        const arg2 = e.args[2] as { value?: string } | string | undefined;
        const name = typeof arg2 === "string" ? arg2 : (arg2?.value ?? "");
        return name.includes(nameFragment);
      });
      assert(hit, `Expected entity ${typeName} matching ${nameFragment}`);
      return hit.id;
    };

    // Apply automated repairs matching CadIfcViewer.handleAutoRepairModel
    let repaired = resizeIfcElement(ifcText, findId("IFCDOOR", "Haram_SideDoor"), { width: 0.95 }).text;
    repaired = updateIfcPropertyValue(
      repaired,
      findId("IFCWALL", "Archive_FirePartition"),
      "Pset_WallCommon",
      "FireRating",
      "2 hr",
      "IFCLABEL",
    ).text;
    repaired = applyIfcPlacementTransform(
      repaired,
      findId("IFCDUCTSEGMENT", "ConservationDuct_D101"),
      [0, 0, 0.25],
    ).text;

    const repIndex = indexIfcDocument(repaired);
    const repMeshes = compileIfcDocument(repIndex, { applyVoids: true });
    assert.strictEqual(lintIfcContent(repaired, repIndex).length, 0);
    assert.strictEqual(detectIfcClashes(repMeshes, { index: repIndex, minClearanceM: 0 }).length, 0);
    for (const pack of ["IBC-2024", "ADA-2010", "ASHRAE-90.1-2022", "NFPA-101"] as const) {
      assert.strictEqual(verifyIfcCodePackSync(repIndex, repMeshes, pack).passed, true, `${pack} should pass`);
    }
  });
});
