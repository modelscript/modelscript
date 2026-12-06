// SPDX-License-Identifier: AGPL-3.0-or-later

import { buildParser } from "@modelscript/dsl";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { hpglLanguage } from "../src/language.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(__dirname, "..");

describe("@modelscript/hpgl — DSL WASM GLR Grammar Specification", () => {
  it("defines formal HP-GL / HP-GL/2 grammar metadata and core rules", () => {
    assert.equal(hpglLanguage.name, "hpgl");
    assert.equal(hpglLanguage.maturity, "experimental");
    assert.ok(hpglLanguage.fileExtensions.includes(".hpgl"));
    assert.ok(hpglLanguage.fileExtensions.includes(".plt"));
    assert.ok(hpglLanguage.fileExtensions.includes(".hpg"));

    const rules = hpglLanguage.rules;
    assert.ok(rules);
    assert.ok(rules["Program"]);
    assert.ok(rules["Statement"]);
    assert.ok(rules["CommandStmt"]);
    assert.ok(rules["ArgList"]);
    assert.ok(rules["LabelStmt"]);
    assert.ok(rules["CommentStmt"]);
    assert.ok(rules["Mnemonic"]);
    assert.ok(rules["NumberLiteral"]);
  });

  it("compiles hpglLanguage into WebAssembly GLR parse tables via buildParser", () => {
    const result = buildParser(hpglLanguage);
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
