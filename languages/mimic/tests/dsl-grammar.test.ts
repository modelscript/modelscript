// SPDX-License-Identifier: AGPL-3.0-or-later

import { buildParser } from "@modelscript/dsl";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { mimicLanguage } from "../src/language.js";

describe("@modelscript/mimic — DSL WASM GLR Grammar Specification", () => {
  it("defines formal declarative MIMIC/MIDAS grammar in mimicLanguage", () => {
    assert.equal(mimicLanguage.name, "mimic");
    assert.equal(mimicLanguage.maturity, "experimental");
    assert.deepEqual(mimicLanguage.fileExtensions, [".mim", ".mimic", ".midas"]);

    const rules = mimicLanguage.rules;
    assert.ok(rules);
    assert.ok(rules["Program"]);
    assert.ok(rules["ConDecl"]);
    assert.ok(rules["ParDecl"]);
    assert.ok(rules["FinStmt"]);
    assert.ok(rules["HdrStmt"]);
    assert.ok(rules["OutStmt"]);
    assert.ok(rules["EndStmt"]);
    assert.ok(rules["AssignmentStmt"]);
    assert.ok(rules["BlockStmt"]);
    assert.ok(rules["CallExpr"]);
    assert.ok(rules["Comment"]);
  });

  it("compiles mimicLanguage into WebAssembly GLR parse tables via buildParser", () => {
    const result = buildParser(mimicLanguage);
    assert.ok(result, "buildParser should return a compilation result");
    assert.ok(result.assemblyScriptFiles.length > 0, "Expected generated AssemblyScript files");

    const parserFile = result.assemblyScriptFiles.find((f) => f.filename === "parser.ts");
    assert.ok(parserFile && parserFile.content.length > 0, "Expected generated parser.ts");
    assert.ok(result.javascriptWrapper.js.length > 0, "Expected generated JS bindings wrapper");
  });
});
