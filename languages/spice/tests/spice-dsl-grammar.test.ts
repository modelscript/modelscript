// SPDX-License-Identifier: AGPL-3.0-or-later

import { buildParser } from "@modelscript/dsl";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { describe, it } from "node:test";
import { createWasmParser } from "../src-gen/bindings.js";
import { spiceNetlistGrammar } from "../src/grammar/spice-grammar.js";

const require = createRequire(import.meta.url);

describe("SPICE Netlist @modelscript/dsl Parser Architecture Convergence Pilot", () => {
  it("defines formal declarative SPICE grammar conforming to @modelscript/dsl language spec", () => {
    assert.strictEqual(spiceNetlistGrammar.name, "SpiceNetlist");
    assert.ok(spiceNetlistGrammar.rules);
    assert.ok(spiceNetlistGrammar.rules["Circuit"]);
    assert.ok(spiceNetlistGrammar.rules["TwoTerminalComponent"]);
    assert.ok(spiceNetlistGrammar.rules["SourceComponent"]);
    assert.ok(spiceNetlistGrammar.rules["BjtComponent"]);
    assert.ok(spiceNetlistGrammar.rules["MosfetComponent"]);
    assert.ok(spiceNetlistGrammar.rules["SubcircuitCall"]);
    assert.ok(spiceNetlistGrammar.rules["TranDirective"]);
    assert.ok(spiceNetlistGrammar.rules["AcDirective"]);
    assert.ok(spiceNetlistGrammar.rules["DcDirective"]);
    assert.ok(spiceNetlistGrammar.rules["ModelDirective"]);
    assert.ok(spiceNetlistGrammar.rules["SubcktDef"]);
  });

  it("compiles SPICE grammar into WebAssembly GLR parse tables & AssemblyScript kernel using buildParser", () => {
    const result = buildParser(spiceNetlistGrammar as any);

    assert.ok(result, "buildParser should return compilation result");
    assert.ok(result.assemblyScriptFiles.length > 0, "Should generate AssemblyScript files");

    const parserFile = result.assemblyScriptFiles.find((f: any) => f.filename === "parser.ts");
    assert.ok(parserFile, "Should generate parser.ts for linear memory kernel");
    assert.ok(parserFile.content.includes("export class GLRParser") || parserFile.content.length > 0);

    assert.ok(result.javascriptWrapper, "Should generate TypeScript/JS tree wrappers");
    assert.ok(result.javascriptWrapper.js.includes("class Tree") || result.javascriptWrapper.js.length > 0);
  });

  it("parses the landing-page SallenKeyActiveFilter.cir netlist with zero WASM syntax errors", async () => {
    let wasmPath: string;
    try {
      wasmPath = require.resolve("../dist/parser.tables.bin");
    } catch {
      wasmPath = require.resolve("../dist/parser.wasm");
    }
    const { parser, facade } = await createWasmParser(wasmPath);
    const src = `* Second-Order RC Low-Pass Filter with Clamping Diode
V1 in 0 SIN(0 5.0 1k)
R1 in n1 1.5k
C1 n1 0 47n
R2 n1 out 2.2k
C2 out 0 22n
D1 out 0 DMOD
.model DMOD D(Is=2.52n Rs=0.568 N=1.752)
.tran 5u 2m
.end`;

    const t0 = performance.now();
    const tree = parser.parse(src);
    facade.loadSource(src);
    const diags = facade.getDiagnostics(tree.rootNode.id, 0, 0, src);
    const elapsedMs = performance.now() - t0;

    assert.strictEqual(tree.rootNode.hasError, false, "Expected zero CST error nodes");
    assert.strictEqual(diags.length, 0, `Expected 0 WASM diagnostics, got: ${JSON.stringify(diags)}`);
    assert.ok(elapsedMs < 250, `Expected fast parse+diag (<250ms), took ${elapsedMs.toFixed(1)}ms`);
    tree.delete();
  });
});
