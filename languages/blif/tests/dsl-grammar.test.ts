// SPDX-License-Identifier: AGPL-3.0-or-later

import { buildParser } from "@modelscript/dsl";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { blifLanguage } from "../src/language.js";

describe("@modelscript/blif — DSL Grammar & WASM GLR Compilation", () => {
  it("declares BLIF language metadata, extensions, and grammar rules", () => {
    assert.strictEqual(blifLanguage.name, "blif");
    assert.strictEqual(blifLanguage.maturity, "experimental");
    assert.ok(blifLanguage.fileExtensions?.includes(".blif"));
    assert.ok(blifLanguage.fileExtensions?.includes(".mv"));

    const rules = blifLanguage.rules;
    assert.ok(rules["Program"]);
    assert.ok(rules["Statement"]);
    assert.ok(rules["ModelStmt"]);
    assert.ok(rules["InputsStmt"]);
    assert.ok(rules["OutputsStmt"]);
    assert.ok(rules["ClockStmt"]);
    assert.ok(rules["NamesStmt"]);
    assert.ok(rules["CubeRow"]);
    assert.ok(rules["LatchStmt"]);
    assert.ok(rules["SubcktStmt"]);
    assert.ok(rules["PortBinding"]);
    assert.ok(rules["ExdcStmt"]);
    assert.ok(rules["EndStmt"]);
    assert.ok(rules["Comment"]);
  });

  it("compiles blifLanguage into AssemblyScript GLR parser & JS wrapper via buildParser", () => {
    const result = buildParser(blifLanguage as Parameters<typeof buildParser>[0]);
    assert.ok(result, "buildParser should return compilation result");
    assert.ok(result.assemblyScriptFiles.length > 0, "Should generate AssemblyScript files");
    const parserFile = result.assemblyScriptFiles.find((f) => f.filename === "parser.ts");
    assert.ok(parserFile && parserFile.content.length > 0, "Should generate parser.ts");
    assert.ok(result.javascriptWrapper.js.length > 0, "Should generate JS wrapper");
  });
});
