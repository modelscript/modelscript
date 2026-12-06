// SPDX-License-Identifier: AGPL-3.0-or-later

import { createWasmParser } from "@modelscript/dsl";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  buildIfcDiagram,
  compileIfcDocument,
  detectIfcClashes,
  ifcPolyglotConfig,
  ifcTggPlan,
  indexIfcDocument,
  lintIfcContent,
  lowerIfcToThermalDae,
  sliceAllDocumentFloorplans,
  validateIfcAgainstIds,
  verifyIfcBuildingCodes,
} from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const examplesDir = path.resolve(__dirname, "../examples");
const simpleBuildingIfc = fs.readFileSync(path.join(examplesDir, "simple-building.ifc"), "utf8");
const noncompliantIfc = fs.readFileSync(path.join(examplesDir, "noncompliant-clash.ifc"), "utf8");
const sampleIdsXml = fs.readFileSync(path.join(examplesDir, "sample-requirements.ids"), "utf8");

describe("IFC End-to-End Digital Thread", () => {
  it("parses simple-building.ifc with native WASM GLR parser tables without syntax errors", async () => {
    const require = createRequire(import.meta.url);
    const tablesPath = require.resolve("@modelscript/ifc/parser.tables.bin");
    const { parser } = await createWasmParser(tablesPath);
    const tree = parser.parse(simpleBuildingIfc);
    assert.ok(tree, "Expected valid parse tree from native GLR parser");
    const hasError =
      typeof (tree.rootNode as { hasError?: unknown }).hasError === "function"
        ? (tree.rootNode as { hasError: () => boolean }).hasError()
        : Boolean(tree.rootNode.hasError);
    assert.equal(hasError, false, "Expected zero parse errors on simple-building.ifc");
    assert.equal(tree.rootNode.type, "IfcFile");
  });

  it("executes full compliant pipeline: index -> 3D/2D geometry -> diagrams -> lints/IDS/clash/Z3 -> DAE & TGG", async () => {
    const index = indexIfcDocument(simpleBuildingIfc);
    assert.equal(index.schema, "IFC4");
    assert.ok(index.spatialTree.length >= 1, "Expected spatial project tree");
    assert.equal(index.entitiesByType.get("IFCSPACE")?.length, 3);

    const meshes = compileIfcDocument(index, { applyVoids: true });
    assert.ok(meshes.length >= 8, `Expected compiled meshes for building elements, got ${meshes.length}`);

    const floorplans = sliceAllDocumentFloorplans(index, meshes, 1.2);
    assert.equal(floorplans.length, 2, "Expected 2 storey floorplan slices (Ground Floor & Level 1)");
    assert.ok((floorplans[0]?.segments.length ?? 0) > 0, "Expected ground floorplan wall/opening segments");
    assert.equal(floorplans[0]?.spaces.length, 2, "Expected 2 spaces on Ground Floor");

    const spatialDiag = buildIfcDiagram(simpleBuildingIfc, "spatial");
    const floorDiag = buildIfcDiagram(simpleBuildingIfc, "floorplan");
    const mepDiag = buildIfcDiagram(simpleBuildingIfc, "mep");
    assert.ok(spatialDiag.nodes.length > 0 && spatialDiag.edges.length > 0);
    assert.ok(floorDiag.nodes.length > 0);
    assert.ok(mepDiag.nodes.length > 0 && mepDiag.edges.length > 0);

    const lintDiags = lintIfcContent(simpleBuildingIfc, index);
    assert.equal(
      lintDiags.filter((d) => d.severity === "error").length,
      0,
      `Expected 0 lint errors on simple-building.ifc, got ${JSON.stringify(lintDiags)}`,
    );

    const idsDiags = validateIfcAgainstIds(index, sampleIdsXml);
    assert.equal(
      idsDiags.filter((d) => d.severity === "error").length,
      0,
      `Expected 0 IDS errors on simple-building.ifc, got ${JSON.stringify(idsDiags)}`,
    );

    const clashes = detectIfcClashes(meshes, { index });
    assert.equal(
      clashes.length,
      0,
      `Expected 0 geometric clashes on simple-building.ifc, got ${JSON.stringify(clashes)}`,
    );

    const witnesses = await verifyIfcBuildingCodes(index);
    assert.equal(witnesses.length, 4);
    for (const w of witnesses) {
      assert.equal(w.passed, true, `Expected ${w.category} verification to pass: ${w.message}`);
    }

    const dae = lowerIfcToThermalDae(index);
    assert.equal(dae.zones.length, 3, "Expected 3 thermal zones in DAEBuilder");
    assert.ok(dae.dae.getVarCount() >= 4, "Expected state variables + T_outdoor in DAE arena");
    assert.ok(dae.dae.getEqCount() >= 3, "Expected thermal differential equations in DAE arena");

    assert.ok(ifcPolyglotConfig.languages.includes("energyplus"));
    assert.ok(ifcPolyglotConfig.languages.includes("modelica"));
    assert.ok(ifcPolyglotConfig.languages.includes("sysml2"));
    assert.ok(ifcTggPlan.rules.length >= 10);
  });

  it("catches all seeded defects on noncompliant-clash.ifc across lints, IDS, 3D clash, and Z3 verification", async () => {
    const index = indexIfcDocument(noncompliantIfc);
    const lintDiags = lintIfcContent(noncompliantIfc, index);
    const codes = new Set(lintDiags.map((d) => d.code));

    assert.ok(codes.has("IFC2001"), "Expected dangling reference #9999 (IFC2001)");
    assert.ok(codes.has("IFC2003"), "Expected duplicate GlobalId (IFC2003)");
    assert.ok(codes.has("IFC4001"), "Expected orphaned wall #90 (IFC4001)");

    const idsDiags = validateIfcAgainstIds(index, sampleIdsXml);
    assert.ok(idsDiags.length >= 2, "Expected IDS failures for missing FireRating and NetFloorArea");

    const meshes = compileIfcDocument(index, { applyVoids: true });
    const clashes = detectIfcClashes(meshes);
    assert.ok(
      clashes.some(
        (c) =>
          (c.elementA.ifcType === "IFCBEAM" && c.elementB.ifcType === "IFCDUCTSEGMENT") ||
          (c.elementB.ifcType === "IFCBEAM" && c.elementA.ifcType === "IFCDUCTSEGMENT"),
      ),
      "Expected hard clash between structural IFCBEAM #100 and IFCDUCTSEGMENT #110",
    );

    const witnesses = await verifyIfcBuildingCodes(index);
    const failedCategories = new Set(witnesses.filter((w) => !w.passed).map((w) => w.category));
    assert.ok(failedCategories.has("egress"), "Expected egress failure on narrow door #130");
    assert.ok(failedCategories.has("fire"), "Expected fire-compartment failure on wall #80");
    assert.ok(failedCategories.has("envelope"), "Expected envelope failure on window #150");
    assert.ok(failedCategories.has("clearance"), "Expected headroom clearance failure on space #40 / beam #100");
  });
});
