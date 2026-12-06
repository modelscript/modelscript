// SPDX-License-Identifier: AGPL-3.0-or-later

import { buildParser } from "@modelscript/dsl";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { sapLanguage } from "../src/language.js";

describe("@modelscript/sap — DSL Grammar & WASM GLR Compilation", () => {
  it("declares UC Berkeley SAP IV / SAP2000 metadata, extensions, and grammar rules", () => {
    assert.strictEqual(sapLanguage.name, "sap");
    assert.strictEqual(sapLanguage.maturity, "experimental");
    assert.ok(sapLanguage.fileExtensions?.includes(".s2k"));
    assert.ok(sapLanguage.fileExtensions?.includes(".sap"));
    assert.ok(sapLanguage.fileExtensions?.includes(".sap4"));

    const rules = sapLanguage.rules;
    assert.ok(rules["Program"]);
    assert.ok(rules["TableHeader"]);
    assert.ok(rules["EndTableData"]);
    assert.ok(rules["ClassicHeader"]);
    assert.ok(rules["FieldAssignment"]);
    assert.ok(rules["LineContinuation"]);
    assert.ok(rules["Comment"]);
    assert.ok(rules["Identifier"]);
    assert.ok(rules["NumberLiteral"]);
    assert.ok(rules["StringLiteral"]);
  });

  it("compiles sapLanguage into AssemblyScript GLR parser & JS wrapper via buildParser", () => {
    const result = buildParser(sapLanguage as Parameters<typeof buildParser>[0]);
    assert.ok(result, "buildParser should return compilation result");
    assert.ok(result.assemblyScriptFiles.length > 0, "Expected generated AssemblyScript files");
    const parserFile = result.assemblyScriptFiles.find((f) => f.filename === "parser.ts");
    assert.ok(parserFile && parserFile.content.length > 0, "Expected generated parser.ts");
    assert.ok(result.javascriptWrapper.js.length > 0, "Expected generated JS wrapper");
  });
});
