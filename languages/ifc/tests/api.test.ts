// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { IfcModel } from "../src/api/index.js";
import { indexIfcDocument } from "../src/indexing.js";
import { lintIfcContent } from "../src/lints/ifc-linter.js";
import { compileIfcDocument } from "../src/tessellator.js";

describe("Programmatic BIM Authoring API (@modelscript/ifc/api)", () => {
  it("authors a valid two-wall + slab + opening + door + window building that lints clean and compiles to 3D", async () => {
    const model = IfcModel.create({
      schema: "IFC4",
      projectName: "SdkDemo",
      buildingName: "MainHall",
      lengthUnit: "METRE",
    });
    const groundId = model.addStorey("Ground Floor", 0);
    model.addSlab({
      name: "FloorSlab",
      storeyId: groundId,
      origin: [0, 0, -0.2],
      width: 6,
      depth: 4,
      thickness: 0.2,
    });
    const southWallId = model.addWall({
      name: "SouthWall",
      storeyId: groundId,
      start: [0, 0],
      end: [6, 0],
      height: 3.0,
      thickness: 0.2,
      fireRating: "2HR",
      isExternal: true,
      material: "Reinforced Concrete",
    });
    const northWallId = model.addWall({
      name: "NorthWall",
      storeyId: groundId,
      start: [0, 4],
      end: [6, 4],
      height: 3.0,
      thickness: 0.2,
      isExternal: true,
    });
    const doorOpenId = model.addOpening({
      hostElementId: southWallId,
      name: "EntryOpening",
      offsetAlongHost: -1.0,
      sillHeight: 0,
      width: 0.95,
      height: 2.1,
    });
    const doorId = model.addDoor({
      openingId: doorOpenId,
      storeyId: groundId,
      name: "MainDoor",
      width: 0.95,
      height: 2.1,
    });
    const winOpenId = model.addOpening({
      hostElementId: northWallId,
      name: "WindowOpening",
      offsetAlongHost: 0.5,
      sillHeight: 0.9,
      width: 1.5,
      height: 1.2,
    });
    model.addWindow({
      openingId: winOpenId,
      storeyId: groundId,
      name: "NorthWindow",
      width: 1.5,
      height: 1.2,
    });
    model.setProperty(doorId, "Pset_DoorCommon", "FireRating", "1HR", "IFCLABEL");

    const spf = model.toSpf();
    const diags = await lintIfcContent(spf);
    const errors = diags.filter((d) => d.severity === "error");
    assert.deepEqual(errors, []);

    const idx = indexIfcDocument(spf);
    assert.equal(idx.entitiesByType.get("IFCWALL")?.length, 2);
    assert.equal(idx.entitiesByType.get("IFCDOOR")?.length, 1);
    assert.equal(idx.entitiesByType.get("IFCWINDOW")?.length, 1);
    assert.equal(idx.voidsByElementId.get(southWallId)?.length, 1);
    assert.equal(idx.materialsByElementId.get(southWallId)?.[0], "Reinforced Concrete");

    const meshes = compileIfcDocument(idx, { applyVoids: true });
    assert.ok(meshes.length >= 5, `Expected >= 5 compiled meshes, got ${meshes.length}`);

    // Test reload + entity deletion pruning IFCREL* links
    const reloaded = IfcModel.fromSpf(spf);
    assert.equal(reloaded.deleteEntity(northWallId), true);
    const afterDeleteIdx = indexIfcDocument(reloaded.toSpf());
    assert.equal(afterDeleteIdx.entitiesById.has(northWallId), false);
    assert.equal(afterDeleteIdx.entitiesByType.get("IFCWALL")?.length, 1);
  });
});
