// SPDX-License-Identifier: AGPL-3.0-or-later

import { buildParser } from "@modelscript/dsl";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { adaLanguage } from "../src/language.js";

describe("@modelscript/ada — DSL Grammar & WASM GLR Compilation", () => {
  it("declares Ada language metadata, extensions, and grammar rules", () => {
    assert.strictEqual(adaLanguage.name, "ada");
    assert.strictEqual(adaLanguage.maturity, "experimental");
    assert.ok(adaLanguage.fileExtensions?.includes(".adb"));
    assert.ok(adaLanguage.fileExtensions?.includes(".ads"));
    assert.ok(adaLanguage.fileExtensions?.includes(".ada"));

    const rules = adaLanguage.rules;
    assert.ok(rules["Program"]);
    assert.ok(rules["WithClause"]);
    assert.ok(rules["UseClause"]);
    assert.ok(rules["PackageDecl"]);
    assert.ok(rules["SubprogramDecl"]);
    assert.ok(rules["TaskDecl"]);
    assert.ok(rules["ProtectedDecl"]);
    assert.ok(rules["TypeDecl"]);
    assert.ok(rules["SubtypeDecl"]);
    assert.ok(rules["ObjectDecl"]);
    assert.ok(rules["AssignmentStmt"]);
    assert.ok(rules["Comment"]);
  });

  it("compiles adaLanguage into AssemblyScript GLR parser & JS wrapper via buildParser", () => {
    const result = buildParser(adaLanguage as Parameters<typeof buildParser>[0]);
    assert.ok(result, "buildParser should return compilation result");
    assert.ok(result.assemblyScriptFiles.length > 0, "Should generate AssemblyScript files");
    const parserFile = result.assemblyScriptFiles.find((f) => f.filename === "parser.ts");
    assert.ok(parserFile && parserFile.content.length > 0, "Should generate parser.ts");
    assert.ok(result.javascriptWrapper.js.length > 0, "Should generate JS wrapper");
  });
});
