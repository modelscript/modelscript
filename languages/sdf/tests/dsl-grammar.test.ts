// SPDX-License-Identifier: AGPL-3.0-or-later

import { buildParser } from "@modelscript/dsl";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { sdfLanguage } from "../src/language.js";

describe("@modelscript/sdf — DSL WASM GLR Grammar Specification", () => {
  it("declares SDF metadata, extensions, and grammar rules", () => {
    assert.strictEqual(sdfLanguage.name, "sdf");
    assert.strictEqual(sdfLanguage.maturity, "experimental");
    assert.ok(sdfLanguage.fileExtensions?.includes(".sdf"));
    assert.ok(sdfLanguage.fileExtensions?.includes(".sdf3"));

    const rules = sdfLanguage.rules;
    assert.ok(rules["Program"]);
    assert.ok(rules["DelayFile"]);
    assert.ok(rules["HeaderClause"]);
    assert.ok(rules["CellDecl"]);
    assert.ok(rules["CellTypeClause"]);
    assert.ok(rules["InstanceClause"]);
    assert.ok(rules["DelayBlock"]);
    assert.ok(rules["IoPathSpec"]);
    assert.ok(rules["InterconnectSpec"]);
    assert.ok(rules["TimingCheckBlock"]);
    assert.ok(rules["TimingCheckSpec"]);
    assert.ok(rules["DelayTriple"]);
  });

  it("compiles sdfLanguage into AssemblyScript GLR parser & JS bindings via buildParser", () => {
    const result = buildParser(sdfLanguage as Parameters<typeof buildParser>[0]);
    assert.ok(result, "buildParser should return a compilation result");
    assert.ok(result.assemblyScriptFiles.length > 0, "Expected generated AssemblyScript files");

    const parserFile = result.assemblyScriptFiles.find((f) => f.filename === "parser.ts");
    assert.ok(parserFile && parserFile.content.length > 0, "Expected generated parser.ts");
    assert.ok(result.javascriptWrapper.js.length > 0, "Expected generated JS wrapper");
  });
});
