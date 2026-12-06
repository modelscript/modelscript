// SPDX-License-Identifier: AGPL-3.0-or-later

import { buildParser } from "@modelscript/dsl";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { algol60Language } from "../src/language.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(__dirname, "..");

describe("@modelscript/algol60 — DSL WASM GLR Grammar Specification", () => {
  it("defines formal ALGOL 60 grammar metadata and core rules", () => {
    assert.equal(algol60Language.name, "algol60");
    assert.equal(algol60Language.maturity, "experimental");
    assert.ok(algol60Language.fileExtensions.includes(".alg"));
    assert.ok(algol60Language.fileExtensions.includes(".a60"));
    assert.ok(algol60Language.fileExtensions.includes(".algol"));

    const rules = algol60Language.rules;
    assert.ok(rules);
    assert.ok(rules["Program"]);
    assert.ok(rules["Block"]);
    assert.ok(rules["Declaration"]);
    assert.ok(rules["ForStmt"]);
    assert.ok(rules["IfStmt"]);
    assert.ok(rules["IdentStmt"]);
    assert.ok(rules["Expr"]);
    assert.ok(rules["Comment"]);
  });

  it("compiles algol60Language into WebAssembly GLR parse tables via buildParser", () => {
    const result = buildParser(algol60Language);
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
