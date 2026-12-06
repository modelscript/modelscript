// SPDX-License-Identifier: AGPL-3.0-or-later

import { buildParser } from "@modelscript/dsl";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { scpiLanguage } from "../src/language.js";

describe("@modelscript/scpi — DSL WASM GLR Grammar Specification", () => {
  it("defines formal declarative SCPI / IEEE-488.2 grammar metadata and rules", () => {
    assert.equal(scpiLanguage.name, "scpi");
    assert.equal(scpiLanguage.maturity, "experimental");
    assert.ok(scpiLanguage.fileExtensions?.includes(".scpi"));
    assert.ok(scpiLanguage.fileExtensions?.includes(".gpib"));

    const rules = scpiLanguage.rules;
    assert.ok(rules["Program"]);
    assert.ok(rules["CommandStmt"]);
    assert.ok(rules["ArgList"]);
    assert.ok(rules["Arg"]);
    assert.ok(rules["CommonCommand"]);
    assert.ok(rules["SubsystemHeader"]);
    assert.ok(rules["NumberLiteral"]);
    assert.ok(rules["StringLiteral"]);
    assert.ok(rules["Identifier"]);
    assert.ok(rules["Comment"]);
  });

  it("compiles scpiLanguage into AssemblyScript GLR parser and JS bindings via buildParser", () => {
    const result = buildParser(scpiLanguage as Parameters<typeof buildParser>[0]);
    assert.ok(result, "buildParser should return a compilation result");
    assert.ok(result.assemblyScriptFiles.length > 0, "Expected generated AssemblyScript files");

    const parserFile = result.assemblyScriptFiles.find((f) => f.filename === "parser.ts");
    assert.ok(parserFile && parserFile.content.length > 0, "Expected generated parser.ts");
    assert.ok(result.javascriptWrapper.js.length > 0, "Expected generated JS wrapper");
  });
});
