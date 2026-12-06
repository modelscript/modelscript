// SPDX-License-Identifier: AGPL-3.0-or-later

import { buildParser } from "@modelscript/dsl";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { zemaxLanguage } from "../src/language.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(__dirname, "..");

describe("@modelscript/zemax — @modelscript/dsl WASM GLR Grammar", () => {
  it("defines formal declarative Zemax / CODE V grammar metadata and core rules", () => {
    assert.equal(zemaxLanguage.name, "zemax");
    assert.deepEqual(zemaxLanguage.fileExtensions, [".zmx", ".len", ".seq"]);

    const rules = zemaxLanguage.rules;
    assert.ok(rules["Program"]);
    assert.ok(rules["Statement"]);
    assert.ok(rules["VersDirective"]);
    assert.ok(rules["NameDirective"]);
    assert.ok(rules["TitleDirective"]);
    assert.ok(rules["UnitDirective"]);
    assert.ok(rules["EnpdDirective"]);
    assert.ok(rules["WavmDirective"]);
    assert.ok(rules["WlDirective"]);
    assert.ok(rules["LenDirective"]);
    assert.ok(rules["SurfDirective"]);
    assert.ok(rules["CurvDirective"]);
    assert.ok(rules["RdyDirective"]);
    assert.ok(rules["DiszDirective"]);
    assert.ok(rules["ThiDirective"]);
    assert.ok(rules["GlasDirective"]);
    assert.ok(rules["DiamDirective"]);
    assert.ok(rules["ConiDirective"]);
    assert.ok(rules["Comment"]);
  });

  it("compiles zemaxLanguage into WebAssembly GLR parse tables via buildParser", () => {
    const result = buildParser(zemaxLanguage);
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
