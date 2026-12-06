// SPDX-License-Identifier: AGPL-3.0-or-later

import { buildParser } from "@modelscript/dsl";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { spiceKernelsLanguage } from "../src/language.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(__dirname, "..");

describe("@modelscript/spice-kernels — DSL WASM GLR Grammar Specification", () => {
  it("defines formal declarative SPICE Text Kernel metadata and rules", () => {
    assert.equal(spiceKernelsLanguage.name, "spice-kernels");
    assert.equal(spiceKernelsLanguage.maturity, "experimental");
    assert.deepEqual(spiceKernelsLanguage.fileExtensions, [".tf", ".tpc", ".tls", ".tm", ".ti", ".tsc"]);

    const rules = spiceKernelsLanguage.rules;
    assert.ok(rules["Program"]);
    assert.ok(rules["KplHeader"]);
    assert.ok(rules["SectionMarker"]);
    assert.ok(rules["Assignment"]);
    assert.ok(rules["Value"]);
    assert.ok(rules["VectorValue"]);
    assert.ok(rules["ScalarValue"]);
    assert.ok(rules["EpochLiteral"]);
    assert.ok(rules["StringLiteral"]);
    assert.ok(rules["NumberLiteral"]);
    assert.ok(rules["Identifier"]);
  });

  it("compiles spiceKernelsLanguage via buildParser without errors", () => {
    const result = buildParser(spiceKernelsLanguage);
    assert.ok(result, "buildParser should return a compilation result");
    assert.ok(result.assemblyScriptFiles.length > 0, "Expected generated AssemblyScript files");

    const parserFile = result.assemblyScriptFiles.find((f) => f.filename === "parser.ts");
    assert.ok(parserFile && parserFile.content.length > 0, "Expected generated parser.ts");
    assert.ok(result.javascriptWrapper.js.length > 0, "Expected generated JS bindings wrapper");
  });

  it("validates built artifacts when dist/parser.tables.bin exists", () => {
    const tablesPath = path.join(PKG_ROOT, "dist", "parser.tables.bin");
    if (fs.existsSync(tablesPath)) {
      assert.ok(fs.statSync(tablesPath).size > 0, "Expected non-empty dist/parser.tables.bin");
    }
  });
});
