// SPDX-License-Identifier: AGPL-3.0-or-later

import { buildParser } from "@modelscript/dsl";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { matlabLanguage } from "../src/language.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(__dirname, "..");

describe("@modelscript/matlab — DSL Grammar & Parser Compilation", () => {
  it("defines declarative Classic MATLAB M-file grammar in matlabLanguage", () => {
    assert.strictEqual(matlabLanguage.name, "matlab");
    assert.strictEqual(matlabLanguage.maturity, "experimental");
    assert.ok(matlabLanguage.fileExtensions.includes(".m"));

    const rules = matlabLanguage.rules;
    assert.ok(rules["Program"]);
    assert.ok(rules["FunctionDef"]);
    assert.ok(rules["ForStmt"]);
    assert.ok(rules["WhileStmt"]);
    assert.ok(rules["IfStmt"]);
    assert.ok(rules["MatrixLiteral"]);
    assert.ok(rules["AssignStmt"]);
    assert.ok(rules["CallExpr"]);
    assert.ok(rules["Comment"]);
  });

  it("compiles matlabLanguage into WebAssembly GLR parse tables via buildParser", () => {
    const result = buildParser(matlabLanguage);
    assert.ok(result, "buildParser should return compilation result");
    assert.ok(result.assemblyScriptFiles.length > 0, "Should generate AssemblyScript files");
    const parserFile = result.assemblyScriptFiles.find((f) => f.filename === "parser.ts");
    assert.ok(parserFile && parserFile.content.length > 0, "Should generate parser.ts");
    assert.ok(result.javascriptWrapper.js.length > 0, "Should generate JS wrapper bindings");
  });

  it("validates generated parser artifacts when built", () => {
    const tablesPath = path.join(PKG_ROOT, "dist", "parser.tables.bin");
    const wasmPath = fs.existsSync(tablesPath) ? tablesPath : path.join(PKG_ROOT, "dist", "parser.wasm");
    if (fs.existsSync(wasmPath)) {
      assert.ok(fs.statSync(wasmPath).size > 100, "Compiled parser tables/WASM should be non-empty");
    }
  });
});
