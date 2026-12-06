// SPDX-License-Identifier: AGPL-3.0-or-later

import { buildParser } from "@modelscript/dsl";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { pds3Language } from "../src/language.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(__dirname, "..");

describe("@modelscript/pds3 — DSL WASM GLR Grammar Specification", () => {
  it("defines formal NASA PDS3 ODL grammar metadata and core rules", () => {
    assert.equal(pds3Language.name, "pds3");
    assert.equal(pds3Language.maturity, "experimental");
    assert.ok(pds3Language.fileExtensions.includes(".lbl"));
    assert.ok(pds3Language.fileExtensions.includes(".pds"));
    assert.ok(pds3Language.fileExtensions.includes(".odl"));

    const rules = pds3Language.rules;
    assert.ok(rules);
    assert.ok(rules["Program"]);
    assert.ok(rules["Statement"]);
    assert.ok(rules["ObjectBlock"]);
    assert.ok(rules["GroupBlock"]);
    assert.ok(rules["PointerAssignment"]);
    assert.ok(rules["AttributeAssignment"]);
    assert.ok(rules["Value"]);
    assert.ok(rules["UnitAnnotation"]);
    assert.ok(rules["EndStmt"]);
    assert.ok(rules["Comment"]);
  });

  it("compiles pds3Language into WebAssembly GLR parse tables via buildParser", () => {
    const result = buildParser(pds3Language);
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
