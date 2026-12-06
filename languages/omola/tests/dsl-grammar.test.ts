// SPDX-License-Identifier: AGPL-3.0-or-later

import { buildParser } from "@modelscript/dsl";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { omolaLanguage } from "../src/language.js";

describe("@modelscript/omola — DSL WASM GLR Grammar Specification", () => {
  it("defines formal declarative OMOLA grammar metadata and core rules", () => {
    assert.equal(omolaLanguage.name, "omola");
    assert.equal(omolaLanguage.maturity, "experimental");
    assert.deepEqual(omolaLanguage.fileExtensions, [".om", ".omola"]);

    const rules = omolaLanguage.rules;
    assert.ok(rules["Program"]);
    assert.ok(rules["ClassDecl"]);
    assert.ok(rules["ParameterDecl"]);
    assert.ok(rules["VariableDecl"]);
    assert.ok(rules["TerminalDecl"]);
    assert.ok(rules["ComponentDecl"]);
    assert.ok(rules["EquationSection"]);
    assert.ok(rules["EquationStmt"]);
    assert.ok(rules["EventDecl"]);
    assert.ok(rules["PostfixExpr"]);
    assert.ok(rules["Comment"]);
  });

  it("compiles omolaLanguage into WebAssembly GLR parse tables via buildParser", () => {
    const result = buildParser(omolaLanguage);
    assert.ok(result, "buildParser should return a compilation result");
    assert.ok(result.assemblyScriptFiles.length > 0, "Expected generated AssemblyScript files");

    const parserFile = result.assemblyScriptFiles.find((f) => f.filename === "parser.ts");
    assert.ok(parserFile && parserFile.content.length > 0, "Expected generated parser.ts");
    assert.ok(result.javascriptWrapper.js.length > 0, "Expected generated JS bindings wrapper");
  });
});
