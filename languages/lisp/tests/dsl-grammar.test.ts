// SPDX-License-Identifier: AGPL-3.0-or-later

import { buildParser } from "@modelscript/dsl";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { lispLanguage } from "../src/language.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(__dirname, "..");

describe("@modelscript/lisp — DSL WASM GLR Grammar Specification", () => {
  it("defines formal LISP 1.5 / Macsyma grammar metadata and core rules", () => {
    assert.equal(lispLanguage.name, "lisp");
    assert.equal(lispLanguage.maturity, "experimental");
    assert.ok(lispLanguage.fileExtensions.includes(".lsp"));
    assert.ok(lispLanguage.fileExtensions.includes(".lisp"));
    assert.ok(lispLanguage.fileExtensions.includes(".mac"));
    assert.ok(lispLanguage.fileExtensions.includes(".max"));

    const rules = lispLanguage.rules;
    assert.ok(rules);
    assert.ok(rules["Program"]);
    assert.ok(rules["DefunForm"]);
    assert.ok(rules["SetqForm"]);
    assert.ok(rules["LambdaForm"]);
    assert.ok(rules["CondForm"]);
    assert.ok(rules["LetForm"]);
    assert.ok(rules["MacsymaTopItem"]);
    assert.ok(rules["DiffExpr"]);
    assert.ok(rules["IntegrateExpr"]);
    assert.ok(rules["SolveExpr"]);
    assert.ok(rules["Comment"]);
  });

  it("compiles lispLanguage into WebAssembly GLR parse tables via buildParser", () => {
    const result = buildParser(lispLanguage);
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
