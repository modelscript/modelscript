// SPDX-License-Identifier: AGPL-3.0-or-later

import { buildParser } from "@modelscript/dsl";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { gasp4Language } from "../src/language.js";

describe("@modelscript/gasp4 — DSL WASM GLR Grammar Specification", () => {
  it("defines formal declarative GASP IV grammar in gasp4Language", () => {
    assert.equal(gasp4Language.name, "gasp4");
    assert.deepEqual(gasp4Language.fileExtensions, [".gasp", ".g4"]);

    const rules = gasp4Language.rules;
    assert.ok(rules["Program"]);
    assert.ok(rules["SubroutineStmt"]);
    assert.ok(rules["ReturnStmt"]);
    assert.ok(rules["EndStmt"]);
    assert.ok(rules["FinStmt"]);
    assert.ok(rules["ParamStmt"]);
    assert.ok(rules["GenStmt"]);
    assert.ok(rules["StatStmt"]);
    assert.ok(rules["HistStmt"]);
    assert.ok(rules["TimstStmt"]);
    assert.ok(rules["IfStmt"]);
    assert.ok(rules["CallStmt"]);
    assert.ok(rules["AssignmentStmt"]);
    assert.ok(rules["StateRef"]);
    assert.ok(rules["Comment"]);
  });

  it("compiles gasp4Language into WebAssembly GLR parse tables via buildParser", () => {
    const result = buildParser(gasp4Language);
    assert.ok(result, "buildParser should return a compilation result");
    assert.ok(result.assemblyScriptFiles.length > 0, "Expected generated AssemblyScript files");

    const parserFile = result.assemblyScriptFiles.find((f) => f.filename === "parser.ts");
    assert.ok(parserFile && parserFile.content.length > 0, "Expected generated parser.ts");
    assert.ok(result.javascriptWrapper.js.length > 0, "Expected generated JS bindings wrapper");
  });
});
