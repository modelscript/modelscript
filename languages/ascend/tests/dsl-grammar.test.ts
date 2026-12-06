// SPDX-License-Identifier: AGPL-3.0-or-later

import { buildParser } from "@modelscript/dsl";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { ascendLanguage } from "../src/language.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(__dirname, "..");

describe("@modelscript/ascend — @modelscript/dsl WASM GLR Grammar", () => {
  it("defines formal declarative ASCEND grammar metadata and core rules", () => {
    assert.equal(ascendLanguage.name, "ascend");
    assert.deepEqual(ascendLanguage.fileExtensions, [".a4c", ".a4l", ".asc"]);

    const rules = ascendLanguage.rules;
    assert.ok(rules["Program"]);
    assert.ok(rules["RequireStmt"]);
    assert.ok(rules["ModelDef"]);
    assert.ok(rules["AtomDef"]);
    assert.ok(rules["DeclStmt"]);
    assert.ok(rules["AliasStmt"]);
    assert.ok(rules["ConstantStmt"]);
    assert.ok(rules["EquationStmt"]);
    assert.ok(rules["MethodsSection"]);
    assert.ok(rules["MethodDef"]);
    assert.ok(rules["FixStmt"]);
    assert.ok(rules["FreeStmt"]);
    assert.ok(rules["SolveStmt"]);
    assert.ok(rules["AssignStmt"]);
    assert.ok(rules["Comment"]);
  });

  it("compiles ascendLanguage into WebAssembly GLR parse tables via buildParser", () => {
    const result = buildParser(ascendLanguage);
    assert.ok(result, "buildParser should return a compilation result");
    assert.ok(result.assemblyScriptFiles.length > 0, "Expected generated AssemblyScript files");

    const parserFile = result.assemblyScriptFiles.find((f) => f.filename === "parser.ts");
    assert.ok(parserFile && parserFile.content.length > 0, "Expected generated parser.ts");
    assert.ok(result.javascriptWrapper.js.length > 0, "Expected generated JS bindings wrapper");
  });

  it("validates built parser artifacts if build has already run", () => {
    const tablesPath = path.join(PKG_ROOT, "dist", "parser.tables.bin");
    if (fs.existsSync(tablesPath)) {
      assert.ok(fs.statSync(tablesPath).size > 0, "Expected non-empty dist/parser.tables.bin");
    }
  });
});
