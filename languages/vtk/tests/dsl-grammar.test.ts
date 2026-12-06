// SPDX-License-Identifier: AGPL-3.0-or-later

import { buildParser } from "@modelscript/dsl";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { vtkLanguage } from "../src/language.js";

describe("@modelscript/vtk — DSL WASM GLR Grammar Specification", () => {
  it("defines formal declarative Legacy ASCII VTK grammar in vtkLanguage", () => {
    assert.equal(vtkLanguage.name, "vtk");
    assert.equal(vtkLanguage.maturity, "experimental");
    assert.ok(vtkLanguage.fileExtensions?.includes(".vtk"));

    const rules = vtkLanguage.rules ?? {};
    assert.ok(rules["Program"]);
    assert.ok(rules["FormatStmt"]);
    assert.ok(rules["DatasetStmt"]);
    assert.ok(rules["DatasetType"]);
    assert.ok(rules["DimensionsStmt"]);
    assert.ok(rules["OriginStmt"]);
    assert.ok(rules["SpacingStmt"]);
    assert.ok(rules["PointsStmt"]);
    assert.ok(rules["TopologyStmt"]);
    assert.ok(rules["CellTypesStmt"]);
    assert.ok(rules["DataSectionStmt"]);
    assert.ok(rules["ScalarsStmt"]);
    assert.ok(rules["VectorsStmt"]);
    assert.ok(rules["LookupTableStmt"]);
    assert.ok(rules["NumberLiteral"]);
    assert.ok(rules["Identifier"]);
    assert.ok(rules["Comment"]);
  });

  it("compiles vtkLanguage into WebAssembly GLR parse tables via buildParser", () => {
    const result = buildParser(vtkLanguage);
    assert.ok(result, "buildParser should return a compilation result");
    assert.ok(result.assemblyScriptFiles.length > 0, "Expected generated AssemblyScript files");

    const parserFile = result.assemblyScriptFiles.find((f) => f.filename === "parser.ts");
    assert.ok(parserFile && parserFile.content.length > 0, "Expected generated parser.ts");
    assert.ok(result.javascriptWrapper.js.length > 0, "Expected generated JS bindings wrapper");
  });
});
