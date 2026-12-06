// SPDX-License-Identifier: AGPL-3.0-or-later

import { buildParser } from "@modelscript/dsl";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { simula67Language } from "../src/language.js";

describe("@modelscript/simula67 — DSL WASM GLR Grammar Specification", () => {
  it("defines formal declarative SIMULA 67 grammar metadata and key rules", () => {
    assert.equal(simula67Language.name, "simula67");
    assert.equal(simula67Language.maturity, "experimental");
    assert.deepEqual(simula67Language.fileExtensions, [".sim67", ".sim"]);

    const rules = simula67Language.rules;
    assert.ok(rules["Program"]);
    assert.ok(rules["BlockStmt"]);
    assert.ok(rules["ClassDecl"]);
    assert.ok(rules["ProcedureDecl"]);
    assert.ok(rules["VarDecl"]);
    assert.ok(rules["HoldStmt"]);
    assert.ok(rules["ActivateStmt"]);
    assert.ok(rules["PassivateStmt"]);
    assert.ok(rules["InspectStmt"]);
    assert.ok(rules["AssignmentStmt"]);
    assert.ok(rules["Comment"]);
  });

  it("compiles simula67Language into WebAssembly GLR parse tables via buildParser", () => {
    const result = buildParser(simula67Language);
    assert.ok(result, "buildParser should return a compilation result");
    assert.ok(result.assemblyScriptFiles.length > 0, "Expected generated AssemblyScript files");
    assert.ok(result.javascriptWrapper.js.length > 0, "Expected generated JS bindings wrapper");
  });
});
