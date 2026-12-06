// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  compileIfcDocument,
  detectIfcClashes,
  extractParamNumber,
  extractParamString,
  indexIfcDocument,
  validateIfcGuid,
  verifyIfcBuildingCodes,
} from "../src/index.js";
import {
  applyIfcPlacementTransform,
  generateIfcGuid,
  resizeIfcElement,
  updateIfcPropertyValue,
} from "../src/writeback.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const examplesDir = path.resolve(__dirname, "../examples");
const simpleBuildingIfc = fs.readFileSync(path.join(examplesDir, "simple-building.ifc"), "utf8");
const noncompliantIfc = fs.readFileSync(path.join(examplesDir, "noncompliant-clash.ifc"), "utf8");

describe("IFC Parametric Editing & Lossless SPF Writeback", () => {
  it("generateIfcGuid produces unique, valid 22-char IFC base64 GlobalIds", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 200; i++) {
      const guid = generateIfcGuid();
      assert.equal(guid.length, 22);
      assert.equal(validateIfcGuid(guid), true, `Invalid IFC GUID generated: ${guid}`);
      assert.equal(seen.has(guid), false, `Duplicate IFC GUID generated: ${guid}`);
      seen.add(guid);
    }
  });

  it("applyIfcPlacementTransform losslessly translates and rotates elements while preserving comments and untouched lines", () => {
    const withComment = simpleBuildingIfc.replace("DATA;\n", "DATA;\n/* Preserve this engineering comment */\n");

    // Translate duct #160 (exclusive placement #161 -> #163 -> #164 (3.0, 6.0, 2.5))
    const translated = applyIfcPlacementTransform(withComment, 160, [1.5, -0.5, 0.25]);
    assert.equal(translated.updatedPointId, 164);
    assert.equal(translated.updatedAxisId, undefined);
    assert.ok(translated.text.includes("/* Preserve this engineering comment */"));
    assert.ok(translated.text.includes("#164=IFCCARTESIANPOINT((4.5,5.5,2.75));"));

    // Every line except #164 must remain byte-for-byte identical
    const beforeLines = withComment.split("\n");
    const afterLines = translated.text.split("\n");
    assert.equal(afterLines.length, beforeLines.length);
    for (let i = 0; i < beforeLines.length; i++) {
      if (beforeLines[i]!.startsWith("#164=")) continue;
      assert.equal(afterLines[i], beforeLines[i], `Unexpected mutation on line ${i + 1}`);
    }

    // Rotate duct #160 around Z by 90 degrees (pi/2)
    const rotated = applyIfcPlacementTransform(translated.text, 160, [0, 0, 0], Math.PI / 2);
    assert.equal(rotated.updatedAxisId, 163);
    const rotIndex = indexIfcDocument(rotated.text);
    const axis163 = rotIndex.entitiesById.get(163);
    assert.ok(axis163);
    const dirRef = axis163.args[2];
    assert.ok(dirRef && dirRef.kind === "ref");
    const dirEnt = rotIndex.entitiesById.get(dirRef.id);
    assert.ok(dirEnt && dirEnt.args[0]?.kind === "list");
    const rx = extractParamNumber(dirEnt.args[0].items[0]) ?? NaN;
    const ry = extractParamNumber(dirEnt.args[0].items[1]) ?? NaN;
    assert.ok(Math.abs(rx) < 1e-6, `Expected rotated RefDirection x ~ 0, got ${rx}`);
    assert.ok(Math.abs(ry - 1) < 1e-6, `Expected rotated RefDirection y ~ 1, got ${ry}`);

    // Verify compiled mesh moved by expected delta
    const origMeshes = compileIfcDocument(indexIfcDocument(simpleBuildingIfc));
    const movedMeshes = compileIfcDocument(rotIndex);
    const origDuct = origMeshes.find((m) => m.id === 160)!;
    const movedDuct = movedMeshes.find((m) => m.id === 160)!;
    assert.ok(Math.abs(movedDuct.aabb.min[2] - origMeshes.find((m) => m.id === 160)!.aabb.min[2] - 0.25) < 1e-5);
    assert.ok(movedDuct.aabb.max[0] !== origDuct.aabb.max[0]);
  });

  it("applyIfcPlacementTransform uses copy-on-write for shared axis placements and handles millimeter units", () => {
    // Door #130 uses #131=IFCLOCALPLACEMENT(#121,#11) where #11 is shared globally
    const res = applyIfcPlacementTransform(simpleBuildingIfc, 130, [0.4, 0, 0]);
    assert.ok(res.updatedPointId && res.updatedPointId > 296);
    const idx = indexIfcDocument(res.text);
    // Shared #11 and #12 must remain untouched
    assert.ok(res.text.includes("#11=IFCAXIS2PLACEMENT3D(#12,$,$);"));
    assert.ok(res.text.includes("#12=IFCCARTESIANPOINT((0.,0.,0.));"));
    // #131 now points to a cloned IFCAXIS2PLACEMENT3D
    const pl131 = idx.entitiesById.get(131)!;
    assert.ok(pl131.args[1]?.kind === "ref" && pl131.args[1].id !== 11);

    // Millimeter unit scaling (lengthToMeter = 0.001)
    const mmIfc = simpleBuildingIfc.replace(
      "#16=IFCSIUNIT(*,.LENGTHUNIT.,$,.METRE.);",
      "#16=IFCSIUNIT(*,.LENGTHUNIT.,.MILLI.,.METRE.);",
    );
    const mmMoved = applyIfcPlacementTransform(mmIfc, 160, [0.5, 0, 0]);
    assert.ok(mmMoved.text.includes("#164=IFCCARTESIANPOINT((503.0,6.0,2.5));"));
  });

  it("updateIfcPropertyValue patches existing properties, appends to existing psets, and creates new psets cleanly", () => {
    // 1. Update existing property on exclusive pset (#80 -> #210 -> #211 FireRating)
    const updated = updateIfcPropertyValue(simpleBuildingIfc, 80, "Pset_WallCommon", "FireRating", "2HR", "IFCLABEL");
    assert.equal(updated.createdNewSet, false);
    assert.equal(updated.propertyEntityId, 211);
    assert.ok(updated.text.includes("#211=IFCPROPERTYSINGLEVALUE('FireRating',$,IFCLABEL('2HR'),$);"));
    const idx1 = indexIfcDocument(updated.text);
    const wall80Pset = idx1.propertySetsByElementId.get(80)?.find((p) => p.name === "Pset_WallCommon");
    assert.equal(wall80Pset?.properties["FireRating"]?.value, "2HR");

    // 2. Add new property to existing exclusive pset (#80 -> #210)
    const addedProp = updateIfcPropertyValue(updated.text, 80, "Pset_WallCommon", "AcousticRating", 54);
    assert.equal(addedProp.createdNewSet, false);
    assert.equal(addedProp.propertyEntityId, 297);
    const idx2 = indexIfcDocument(addedProp.text);
    const wall80Pset2 = idx2.propertySetsByElementId.get(80)?.find((p) => p.name === "Pset_WallCommon");
    assert.equal(wall80Pset2?.properties["AcousticRating"]?.value, 54);
    assert.equal(wall80Pset2?.properties["FireRating"]?.value, "2HR");

    // 3. Add property to element with no matching pset (#100 slab)
    const addedSet = updateIfcPropertyValue(addedProp.text, 100, "Pset_SlabCommon", "IsExternal", true);
    assert.equal(addedSet.createdNewSet, true);
    assert.equal(addedSet.propertyEntityId, 298);
    const idx3 = indexIfcDocument(addedSet.text);
    const slabPset = idx3.propertySetsByElementId.get(100)?.find((p) => p.name === "Pset_SlabCommon");
    assert.equal(slabPset?.properties["IsExternal"]?.value, true);
    assert.ok(validateIfcGuid(slabPset?.globalId ?? ""));
    // OwnerHistory #2 preserved on newly created Pset & Rel
    const newPsetEnt = idx3.entitiesById.get(slabPset!.id)!;
    assert.equal(newPsetEnt.args[1]?.kind === "ref" ? newPsetEnt.args[1].id : undefined, 2);

    // 4. Copy-on-write when pset is shared (#70 and #90 share #200 via #205)
    const sharedUpdate = updateIfcPropertyValue(simpleBuildingIfc, 70, "Pset_WallCommon", "FireRating", "3HR");
    assert.equal(sharedUpdate.createdNewSet, true);
    const idx4 = indexIfcDocument(sharedUpdate.text);
    assert.equal(
      idx4.propertySetsByElementId.get(70)?.find((p) => p.name === "Pset_WallCommon")?.properties["FireRating"]?.value,
      "3HR",
    );
    assert.equal(
      idx4.propertySetsByElementId.get(90)?.find((p) => p.name === "Pset_WallCommon")?.properties["FireRating"]?.value,
      "2HR",
    );
  });

  it("resizeIfcElement updates OverallWidth/OverallHeight, IFCRECTANGLEPROFILEDEF, and IFCEXTRUDEDAREASOLID", () => {
    // Door #130: OverallHeight=2.1 (#130.args[8]), OverallWidth=0.95 (#130.args[9]), #136 Depth=2.1, #137 XDim=0.95 YDim=0.05
    const resizedDoor = resizeIfcElement(simpleBuildingIfc, 130, { width: 1.1, height: 2.25 });
    assert.deepEqual(resizedDoor.updatedIds, [130, 136, 137]);
    const idxDoor = indexIfcDocument(resizedDoor.text);
    const door130 = idxDoor.entitiesById.get(130)!;
    const ext136 = idxDoor.entitiesById.get(136)!;
    const prof137 = idxDoor.entitiesById.get(137)!;
    assert.equal(extractParamNumber(door130.args[8]), 2.25);
    assert.equal(extractParamNumber(door130.args[9]), 1.1);
    assert.equal(extractParamNumber(ext136.args[3]), 2.25);
    assert.equal(extractParamNumber(prof137.args[3]), 1.1);
    // Leaf thickness YDim preserved
    assert.equal(extractParamNumber(prof137.args[4]), 0.05);

    // Window #150
    const resizedWin = resizeIfcElement(resizedDoor.text, 150, { width: 1.6, height: 1.2 });
    assert.deepEqual(resizedWin.updatedIds, [150, 156, 157]);
    const idxWin = indexIfcDocument(resizedWin.text);
    assert.equal(extractParamNumber(idxWin.entitiesById.get(150)!.args[8]), 1.2);
    assert.equal(extractParamNumber(idxWin.entitiesById.get(150)!.args[9]), 1.6);
    assert.equal(extractParamNumber(idxWin.entitiesById.get(156)!.args[3]), 1.2);
    assert.equal(extractParamNumber(idxWin.entitiesById.get(157)!.args[3]), 1.6);
    assert.equal(extractParamNumber(idxWin.entitiesById.get(157)!.args[4]), 0.04);

    // Wall #70 (width -> XDim, height -> YDim, depth -> Depth)
    const resizedWall = resizeIfcElement(resizedWin.text, 70, { width: 7.5, height: 0.25, depth: 3.4 });
    assert.deepEqual(resizedWall.updatedIds, [76, 77]);
    const idxWall = indexIfcDocument(resizedWall.text);
    assert.equal(extractParamNumber(idxWall.entitiesById.get(76)!.args[3]), 3.4);
    assert.equal(extractParamNumber(idxWall.entitiesById.get(77)!.args[3]), 7.5);
    assert.equal(extractParamNumber(idxWall.entitiesById.get(77)!.args[4]), 0.25);

    // Recompiled meshes remain clash-free
    const meshes = compileIfcDocument(idxWall, { applyVoids: true });
    assert.equal(detectIfcClashes(meshes, { index: idxWall }).length, 0);
  });

  it("repairs noncompliant-clash.ifc (door width, FireRating, duct clash) and passes clash + egress/fire verification", async () => {
    // Baseline: confirm seeded defects exist before repair
    const baseIndex = indexIfcDocument(noncompliantIfc);
    const baseMeshes = compileIfcDocument(baseIndex, { applyVoids: true });
    const baseClashes = detectIfcClashes(baseMeshes, { index: baseIndex });
    assert.ok(
      baseClashes.some(
        (c) => (c.elementA.id === 100 && c.elementB.id === 110) || (c.elementA.id === 110 && c.elementB.id === 100),
      ),
      "Expected initial clash between beam #100 and duct #110",
    );
    const baseWitnesses = await verifyIfcBuildingCodes(baseIndex, { rules: ["egress", "fire"] });
    assert.equal(baseWitnesses.find((w) => w.category === "egress")?.passed, false);
    assert.equal(baseWitnesses.find((w) => w.category === "fire")?.passed, false);

    // 1. Widen narrow door #130 from 0.65 m to 0.95 m
    const step1 = resizeIfcElement(noncompliantIfc, 130, { width: 0.95 });
    assert.deepEqual(step1.updatedIds, [130, 137]);

    // 2. Add FireRating='2HR' to fire compartment boundary wall #80 (and '1HR' to door #130 in #80)
    const step2 = updateIfcPropertyValue(step1.text, 80, "Pset_WallCommon", "FireRating", "2HR", "IFCLABEL");
    assert.equal(step2.createdNewSet, false);
    const step3 = updateIfcPropertyValue(step2.text, 130, "Pset_DoorCommon", "FireRating", "1HR", "IFCLABEL");
    assert.equal(step3.createdNewSet, true);

    // 3. Shift clashing duct #110 (+0.7 m in Z) clear of beam #100 (beam Z:[1.9, 2.3], duct Z:[1.8, 2.3] -> [2.5, 3.0])
    const step4 = applyIfcPlacementTransform(step3.text, 110, [0, 0, 0.7]);
    assert.equal(step4.updatedPointId, 114);

    // Re-index and verify repaired model
    const repairedIndex = indexIfcDocument(step4.text);
    assert.equal(extractParamNumber(repairedIndex.entitiesById.get(130)!.args[9]), 0.95);
    assert.equal(extractParamNumber(repairedIndex.entitiesById.get(137)!.args[3]), 0.95);
    assert.equal(
      repairedIndex.propertySetsByElementId.get(80)?.find((p) => p.name === "Pset_WallCommon")?.properties["FireRating"]
        ?.value,
      "2HR",
    );
    assert.equal(extractParamString(repairedIndex.entitiesById.get(1)!.args[2]), "NonCompliantBuilding");

    // Clash detection: duct #110 and beam #100 are completely clash-free
    const repairedMeshes = compileIfcDocument(repairedIndex, { applyVoids: true });
    const repairedClashes = detectIfcClashes(repairedMeshes, { index: repairedIndex });
    const ductOrBeamClashes = repairedClashes.filter(
      (c) => c.elementA.id === 110 || c.elementB.id === 110 || c.elementA.id === 100 || c.elementB.id === 100,
    );
    assert.equal(
      ductOrBeamClashes.length,
      0,
      `Expected 0 clashes involving beam #100 or duct #110 after shift, got ${JSON.stringify(ductOrBeamClashes)}`,
    );

    // Formal verification: egress and fire packs now pass
    const repairedWitnesses = await verifyIfcBuildingCodes(repairedIndex, { rules: ["egress", "fire"] });
    for (const w of repairedWitnesses) {
      assert.equal(w.passed, true, `Expected ${w.category} check to pass after repair: ${w.message}`);
    }

    // Verify untouched lines (e.g. header, OwnerHistory #2, #150 window, #230-#294) were preserved verbatim
    assert.ok(step4.text.includes("#2=IFCOWNERHISTORY(#3,#6,$,.ADDED.,1700000000,$,$,1700000000);"));
    assert.ok(
      step4.text.includes("#294=IFCRELSPACEBOUNDARY('0SpaceBnd102S000000005',#2,$,$,#50,#80,$,.PHYSICAL.,.INTERNAL.);"),
    );
  });
});
