// SPDX-License-Identifier: AGPL-3.0-or-later

import { buildParser } from "@modelscript/dsl";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { idlLanguage } from "../src/language.js";

describe("@modelscript/idl — DSL WASM GLR Grammar Specification", () => {
  it("defines formal declarative IDL grammar metadata and rules in idlLanguage", () => {
    assert.equal(idlLanguage.name, "idl");
    assert.equal(idlLanguage.maturity, "experimental");
    assert.ok(idlLanguage.fileExtensions?.includes(".pro"));
    assert.ok(idlLanguage.fileExtensions?.includes(".idl"));

    const rules = idlLanguage.rules;
    assert.ok(rules["Program"]);
    assert.ok(rules["ProDef"]);
    assert.ok(rules["FunctionDef"]);
    assert.ok(rules["CommonStmt"]);
    assert.ok(rules["ForStmt"]);
    assert.ok(rules["WhileStmt"]);
    assert.ok(rules["IfStmt"]);
    assert.ok(rules["ReturnStmt"]);
    assert.ok(rules["AssignStmt"]);
    assert.ok(rules["ProcCallStmt"]);
    assert.ok(rules["CallExpr"]);
    assert.ok(rules["Comment"]);
  });

  it("compiles idlLanguage into WebAssembly GLR parse tables via buildParser", () => {
    const result = buildParser(idlLanguage);
    assert.ok(result, "buildParser should return a compilation result");
    assert.ok(result.assemblyScriptFiles.length > 0, "Expected generated AssemblyScript files");

    const parserFile = result.assemblyScriptFiles.find((f) => f.filename === "parser.ts");
    assert.ok(parserFile && parserFile.content.length > 0, "Expected generated parser.ts");
    assert.ok(result.javascriptWrapper.js.length > 0, "Expected generated JS bindings wrapper");

    const errors = (result.grammarDiagnostics ?? []).filter((d) => d.severity === "error");
    assert.equal(errors.length, 0, `Expected 0 grammar errors, got: ${errors.map((e) => e.message).join("; ")}`);
  });
});
