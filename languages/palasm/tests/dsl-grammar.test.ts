// SPDX-License-Identifier: AGPL-3.0-or-later

import { buildParser } from "@modelscript/dsl";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { palasmLanguage } from "../src/language.js";

describe("@modelscript/palasm — DSL WASM GLR Grammar Specification", () => {
  it("defines formal declarative PALASM/ABEL/CUPL grammar metadata and rules", () => {
    assert.equal(palasmLanguage.name, "palasm");
    assert.equal(palasmLanguage.maturity, "experimental");
    assert.ok(palasmLanguage.fileExtensions.includes(".pal"));
    assert.ok(palasmLanguage.fileExtensions.includes(".abl"));
    assert.ok(palasmLanguage.fileExtensions.includes(".pld"));
    assert.ok(palasmLanguage.fileExtensions.includes(".cupl"));

    const rules = palasmLanguage.rules;
    assert.ok(rules["Program"]);
    assert.ok(rules["ChipStmt"]);
    assert.ok(rules["ModuleStmt"]);
    assert.ok(rules["TitleStmt"]);
    assert.ok(rules["PinStmt"]);
    assert.ok(rules["AbelPinDecl"]);
    assert.ok(rules["StateDiagramStmt"]);
    assert.ok(rules["EquationStmt"]);
    assert.ok(rules["BoolExpr"]);
    assert.ok(rules["Comment"]);
  });

  it("compiles palasmLanguage into WebAssembly GLR parse tables via buildParser", () => {
    const result = buildParser(palasmLanguage);
    assert.ok(result, "buildParser should return a compilation result");
    assert.ok(result.assemblyScriptFiles.length > 0, "Expected generated AssemblyScript files");

    const parserFile = result.assemblyScriptFiles.find((f) => f.filename === "parser.ts");
    assert.ok(parserFile && parserFile.content.length > 0, "Expected generated parser.ts");
    assert.ok(result.javascriptWrapper.js.length > 0, "Expected generated JS bindings wrapper");
  });
});
