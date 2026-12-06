// SPDX-License-Identifier: AGPL-3.0-or-later

import { buildParser } from "@modelscript/dsl";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { aplLanguage } from "../src/language.js";

describe("@modelscript/apl — DSL WASM GLR Grammar Specification", () => {
  it("defines formal declarative APL grammar metadata and rules in aplLanguage", () => {
    assert.equal(aplLanguage.name, "apl");
    assert.equal(aplLanguage.maturity, "experimental");
    assert.ok(aplLanguage.fileExtensions?.includes(".apl"));
    assert.ok(aplLanguage.fileExtensions?.includes(".aplf"));
    assert.ok(aplLanguage.fileExtensions?.includes(".dyalog"));

    const rules = aplLanguage.rules;
    assert.ok(rules["Program"]);
    assert.ok(rules["TradfnBlock"]);
    assert.ok(rules["TradfnHeader"]);
    assert.ok(rules["Statement"]);
    assert.ok(rules["AssignStmt"]);
    assert.ok(rules["QuadAssignStmt"]);
    assert.ok(rules["DfnExpr"]);
    assert.ok(rules["DerivedOp"]);
    assert.ok(rules["AplOp"]);
    assert.ok(rules["Identifier"]);
    assert.ok(rules["NumberLiteral"]);
  });

  it("compiles aplLanguage into WebAssembly GLR parse tables via buildParser", () => {
    const result = buildParser(aplLanguage);
    assert.ok(result, "buildParser should return a compilation result");
    assert.ok(result.assemblyScriptFiles.length > 0, "Expected generated AssemblyScript files");

    const parserFile = result.assemblyScriptFiles.find((f) => f.filename === "parser.ts");
    assert.ok(parserFile && parserFile.content.length > 0, "Expected generated parser.ts");
    assert.ok(result.javascriptWrapper.js.length > 0, "Expected generated JS bindings wrapper");

    const errors = (result.grammarDiagnostics ?? []).filter((d) => d.severity === "error");
    assert.equal(errors.length, 0, `Expected 0 grammar errors, got: ${errors.map((e) => e.message).join("; ")}`);
  });
});
