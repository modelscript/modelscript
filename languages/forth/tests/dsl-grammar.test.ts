// SPDX-License-Identifier: AGPL-3.0-or-later

import { buildParser } from "@modelscript/dsl";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { forthLanguage } from "../src/language.js";

describe("@modelscript/forth — DSL WASM GLR Grammar Specification", () => {
  it("defines formal declarative Forth grammar metadata and rules", () => {
    assert.equal(forthLanguage.name, "forth");
    assert.deepEqual(forthLanguage.fileExtensions, [".fth", ".4th", ".forth", ".fs"]);

    const rules = forthLanguage.rules;
    assert.ok(rules["Program"]);
    assert.ok(rules["WordDefinition"]);
    assert.ok(rules["VariableDecl"]);
    assert.ok(rules["TwoVariableDecl"]);
    assert.ok(rules["ConstantDecl"]);
    assert.ok(rules["IfBlock"]);
    assert.ok(rules["DoLoop"]);
    assert.ok(rules["StackOp"]);
    assert.ok(rules["NumberLiteral"]);
    assert.ok(rules["WordIdent"]);
  });

  it("compiles forthLanguage into WebAssembly GLR parse tables via buildParser", () => {
    const result = buildParser(forthLanguage);
    assert.ok(result, "buildParser should return a compilation result");
    assert.ok(result.assemblyScriptFiles.length > 0, "Expected generated AssemblyScript files");
    const parserFile = result.assemblyScriptFiles.find((f) => f.filename === "parser.ts");
    assert.ok(parserFile && parserFile.content.length > 0, "Expected generated parser.ts");
    assert.ok(result.javascriptWrapper.js.length > 0, "Expected generated JS wrapper");
  });
});
