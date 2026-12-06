// SPDX-License-Identifier: AGPL-3.0-or-later

import { buildParser } from "@modelscript/dsl";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { origenLanguage } from "../src/language.js";

describe("@modelscript/origen — DSL WASM GLR Grammar Specification", () => {
  it("defines formal declarative ORNL ORIGEN/ORIGEN2 grammar in origenLanguage", () => {
    assert.equal(origenLanguage.name, "origen");
    assert.equal(origenLanguage.maturity, "experimental");
    assert.deepEqual(origenLanguage.fileExtensions, [".ori", ".origen", ".o2"]);

    const rules = origenLanguage.rules;
    assert.ok(rules);
    assert.ok(rules["Program"]);
    assert.ok(rules["TitleCard"]);
    assert.ok(rules["BasisCard"]);
    assert.ok(rules["LibCard"]);
    assert.ok(rules["PhoCard"]);
    assert.ok(rules["InpCard"]);
    assert.ok(rules["IrpCard"]);
    assert.ok(rules["DecCard"]);
    assert.ok(rules["OutCard"]);
    assert.ok(rules["OptlCard"]);
    assert.ok(rules["EndCard"]);
    assert.ok(rules["NuclideCard"]);
    assert.ok(rules["Comment"]);
  });

  it("compiles origenLanguage into WebAssembly GLR parse tables via buildParser", () => {
    const result = buildParser(origenLanguage);
    assert.ok(result, "buildParser should return a compilation result");
    assert.ok(result.assemblyScriptFiles.length > 0, "Expected generated AssemblyScript files");

    const parserFile = result.assemblyScriptFiles.find((f) => f.filename === "parser.ts");
    assert.ok(parserFile && parserFile.content.length > 0, "Expected generated parser.ts");
    assert.ok(result.javascriptWrapper.js.length > 0, "Expected generated JS bindings wrapper");
  });
});
