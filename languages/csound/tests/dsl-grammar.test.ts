// SPDX-License-Identifier: AGPL-3.0-or-later

import { buildParser } from "@modelscript/dsl";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { csoundLanguage } from "../src/language.js";

describe("@modelscript/csound — DSL WASM GLR Grammar Specification", () => {
  it("defines formal declarative Csound / MUSIC-N grammar in csoundLanguage", () => {
    assert.equal(csoundLanguage.name, "csound");
    assert.equal(csoundLanguage.maturity, "experimental");
    assert.deepEqual(csoundLanguage.fileExtensions, [".orc", ".sco", ".csd"]);

    const rules = csoundLanguage.rules;
    assert.ok(rules);
    assert.ok(rules["Program"]);
    assert.ok(rules["CsdTag"]);
    assert.ok(rules["InstrBlock"]);
    assert.ok(rules["HeaderAssignment"]);
    assert.ok(rules["AssignmentStmt"]);
    assert.ok(rules["OpcodeStmt"]);
    assert.ok(rules["ScoreStmt"]);
    assert.ok(rules["CallExpr"]);
    assert.ok(rules["Comment"]);
  });

  it("compiles csoundLanguage into WebAssembly GLR parse tables via buildParser", () => {
    const result = buildParser(csoundLanguage);
    assert.ok(result, "buildParser should return a compilation result");
    assert.ok(result.assemblyScriptFiles.length > 0, "Expected generated AssemblyScript files");

    const parserFile = result.assemblyScriptFiles.find((f) => f.filename === "parser.ts");
    assert.ok(parserFile && parserFile.content.length > 0, "Expected generated parser.ts");
    assert.ok(result.javascriptWrapper.js.length > 0, "Expected generated JS bindings wrapper");
  });
});
