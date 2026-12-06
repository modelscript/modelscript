// SPDX-License-Identifier: AGPL-3.0-or-later

import { buildParser } from "@modelscript/dsl";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { avlLanguage } from "../src/language.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(__dirname, "..");

describe("@modelscript/avl — @modelscript/dsl WASM GLR Grammar", () => {
  it("defines formal declarative AVL & XFOIL grammar metadata and core rules", () => {
    assert.equal(avlLanguage.name, "avl");
    assert.deepEqual(avlLanguage.fileExtensions, [".avl", ".mass", ".run", ".airfoil"]);

    const rules = avlLanguage.rules;
    assert.ok(rules["Program"]);
    assert.ok(rules["SurfaceDirective"]);
    assert.ok(rules["SectionDirective"]);
    assert.ok(rules["YDuplicateDirective"]);
    assert.ok(rules["NacaDirective"]);
    assert.ok(rules["AfileDirective"]);
    assert.ok(rules["ControlDirective"]);
    assert.ok(rules["CdclDirective"]);
    assert.ok(rules["ClafDirective"]);
    assert.ok(rules["AngleDirective"]);
    assert.ok(rules["ScaleDirective"]);
    assert.ok(rules["TranslateDirective"]);
    assert.ok(rules["FlagDirective"]);
    assert.ok(rules["Comment"]);
  });

  it("compiles avlLanguage into WebAssembly GLR parse tables via buildParser", () => {
    const result = buildParser(avlLanguage);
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
