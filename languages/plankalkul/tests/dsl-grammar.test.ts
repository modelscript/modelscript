// SPDX-License-Identifier: AGPL-3.0-or-later

import { buildParser } from "@modelscript/dsl";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { plankalkulLanguage } from "../src/language.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(__dirname, "..");

describe("@modelscript/plankalkul — DSL WASM GLR Grammar Specification", () => {
  it("defines formal Plankalkul grammar metadata and core rules", () => {
    assert.equal(plankalkulLanguage.name, "plankalkul");
    assert.equal(plankalkulLanguage.maturity, "experimental");
    assert.ok(plankalkulLanguage.fileExtensions.includes(".pk"));
    assert.ok(plankalkulLanguage.fileExtensions.includes(".plk"));
    assert.ok(plankalkulLanguage.fileExtensions.includes(".plankalkul"));

    const rules = plankalkulLanguage.rules;
    assert.ok(rules);
    assert.ok(rules["Program"]);
    assert.ok(rules["PlanDecl"]);
    assert.ok(rules["PlanHeader"]);
    assert.ok(rules["TypedVar"]);
    assert.ok(rules["LoopStmt"]);
    assert.ok(rules["GuardedStmt"]);
    assert.ok(rules["AssignStmt"]);
    assert.ok(rules["Expr"]);
    assert.ok(rules["Comment"]);
  });

  it("compiles plankalkulLanguage into WebAssembly GLR parse tables via buildParser", () => {
    const result = buildParser(plankalkulLanguage);
    assert.ok(result, "buildParser should return a compilation result");
    assert.ok(result.assemblyScriptFiles.length > 0, "Expected generated AssemblyScript files");

    const parserFile = result.assemblyScriptFiles.find((f) => f.filename === "parser.ts");
    assert.ok(parserFile && parserFile.content.length > 0, "Expected generated parser.ts");
    assert.ok(result.javascriptWrapper.js.length > 0, "Expected generated JS bindings wrapper");
  });

  it("validates built parser artifacts if present on disk", () => {
    const tablesPath = path.join(PKG_ROOT, "dist", "parser.tables.bin");
    const wasmPath = path.join(PKG_ROOT, "dist", "parser.wasm");
    if (fs.existsSync(tablesPath)) {
      assert.ok(fs.statSync(tablesPath).size > 0, "Expected non-empty dist/parser.tables.bin");
    } else if (fs.existsSync(wasmPath)) {
      assert.ok(fs.statSync(wasmPath).size > 0, "Expected non-empty dist/parser.wasm");
    }
  });
});
