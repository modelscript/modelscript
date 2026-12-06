// SPDX-License-Identifier: AGPL-3.0-or-later

import { buildParser } from "@modelscript/dsl";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { lefDefLanguage } from "../src/language.js";

describe("@modelscript/lef-def — DSL Grammar & WASM GLR Compilation", () => {
  it("declares Cadence LEF/DEF metadata, extensions, and grammar rules", () => {
    assert.strictEqual(lefDefLanguage.name, "lef-def");
    assert.strictEqual(lefDefLanguage.maturity, "experimental");
    assert.ok(lefDefLanguage.fileExtensions?.includes(".lef"));
    assert.ok(lefDefLanguage.fileExtensions?.includes(".def"));

    const rules = lefDefLanguage.rules;
    assert.ok(rules["Program"]);
    assert.ok(rules["TopStatement"]);
    assert.ok(rules["VersionStmt"]);
    assert.ok(rules["DesignStmt"]);
    assert.ok(rules["UnitsStmt"]);
    assert.ok(rules["DieAreaStmt"]);
    assert.ok(rules["LayerBlock"]);
    assert.ok(rules["ViaBlock"]);
    assert.ok(rules["SiteBlock"]);
    assert.ok(rules["MacroBlock"]);
    assert.ok(rules["MacroPinBlock"]);
    assert.ok(rules["MacroObsBlock"]);
    assert.ok(rules["ComponentsBlock"]);
    assert.ok(rules["PinsBlock"]);
    assert.ok(rules["NetsBlock"]);
    assert.ok(rules["EndStmt"]);
    assert.ok(rules["Comment"]);
  });

  it("compiles lefDefLanguage into AssemblyScript GLR parser & JS wrapper via buildParser", () => {
    const result = buildParser(lefDefLanguage as Parameters<typeof buildParser>[0]);
    assert.ok(result, "buildParser should return a compilation result");
    assert.ok(result.assemblyScriptFiles.length > 0, "Should generate AssemblyScript files");
    const parserFile = result.assemblyScriptFiles.find((f) => f.filename === "parser.ts");
    assert.ok(parserFile && parserFile.content.length > 0, "Should generate parser.ts");
    assert.ok(result.javascriptWrapper.js.length > 0, "Should generate JS wrapper");
  });
});
