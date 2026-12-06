// SPDX-License-Identifier: AGPL-3.0-or-later

import { buildParser } from "@modelscript/dsl";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { bondgraphLanguage } from "../src/language.js";

describe("@modelscript/bondgraph — DSL WASM GLR Grammar Specification", () => {
  it("defines formal declarative ENPORT / Bond Graph grammar in bondgraphLanguage", () => {
    assert.equal(bondgraphLanguage.name, "bondgraph");
    assert.equal(bondgraphLanguage.maturity, "experimental");
    assert.deepEqual(bondgraphLanguage.fileExtensions, [".bg", ".enp", ".enport"]);

    const rules = bondgraphLanguage.rules;
    assert.ok(rules["Program"]);
    assert.ok(rules["SystemStmt"]);
    assert.ok(rules["ElementDecl"]);
    assert.ok(rules["NodeElementDecl"]);
    assert.ok(rules["JunctionDecl"]);
    assert.ok(rules["ParamDecl"]);
    assert.ok(rules["InconDecl"]);
    assert.ok(rules["BondStmt"]);
    assert.ok(rules["DirectBondStmt"]);
    assert.ok(rules["ControlKeyword"]);
    assert.ok(rules["Comment"]);
  });

  it("compiles bondgraphLanguage into WebAssembly GLR parse tables via buildParser", () => {
    const result = buildParser(bondgraphLanguage);
    assert.ok(result, "buildParser should return a compilation result");
    assert.ok(result.assemblyScriptFiles.length > 0, "Expected generated AssemblyScript files");

    const parserFile = result.assemblyScriptFiles.find((f) => f.filename === "parser.ts");
    assert.ok(parserFile && parserFile.content.length > 0, "Expected generated parser.ts");
    assert.ok(result.javascriptWrapper.js.length > 0, "Expected generated JS bindings wrapper");
  });
});
