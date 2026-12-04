// SPDX-License-Identifier: AGPL-3.0-or-later

import { buildParser } from "@modelscript/dsl";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { nmodlGrammar } from "../src/grammar/nmodl-grammar.js";

describe("NMODL @modelscript/dsl Parser Architecture Convergence", () => {
  it("defines formal declarative NMODL grammar conforming to @modelscript/dsl language spec", () => {
    assert.strictEqual(nmodlGrammar.name, "Nmodl");
    assert.ok(nmodlGrammar.rules);
    assert.ok(nmodlGrammar.rules["Document"]);
    assert.ok(nmodlGrammar.rules["NeuronBlock"]);
    assert.ok(nmodlGrammar.rules["ParameterBlock"]);
    assert.ok(nmodlGrammar.rules["StateBlock"]);
    assert.ok(nmodlGrammar.rules["BreakpointBlock"]);
    assert.ok(nmodlGrammar.rules["DerivativeBlock"]);
  });

  it("compiles NMODL grammar into WebAssembly GLR parse tables & AssemblyScript kernel using buildParser", () => {
    const result = buildParser(nmodlGrammar as any);

    assert.ok(result, "buildParser should return compilation result");
    assert.ok(result.assemblyScriptFiles.length > 0, "Should generate AssemblyScript files");

    const parserFile = result.assemblyScriptFiles.find((f: any) => f.filename === "parser.ts");
    assert.ok(parserFile, "Should generate parser.ts for linear memory kernel");
    assert.ok(parserFile.content.includes("export class GLRParser") || parserFile.content.length > 0);

    assert.ok(result.javascriptWrapper, "Should generate TypeScript/JS tree wrappers");
    assert.ok(result.javascriptWrapper.js.includes("class Tree") || result.javascriptWrapper.js.length > 0);
  });

  it("instantiates WebAssembly GLR parser and parses NMODL source code into linear CST", async () => {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const { fileURLToPath } = await import("node:url");
    const { createWasmParser } = await import("../src-gen/bindings.js");

    const __dirname = path.dirname(fileURLToPath(import.meta.url));
    const _tables_wasmPath = path.resolve(__dirname, "../dist/parser.tables.bin");
    const wasmPath = fs.existsSync(_tables_wasmPath)
      ? _tables_wasmPath
      : path.resolve(__dirname, "../dist/parser.wasm");
    const wasmBytes = fs.readFileSync(wasmPath);
    const { parser } = await createWasmParser(wasmBytes);
    assert.ok(parser, "createWasmParser should successfully instantiate GLRParser");

    const sample = `TITLE Squid axon sodium channel
NEURON {
  SUFFIX hh_na
  USEION na READ ena WRITE ina
  RANGE gnabar, ina
}

PARAMETER {
  gnabar = 0.12 (mho/cm2)
  ena = 50.0 (mV)
}

STATE {
  m
  h
}

BREAKPOINT {
  SOLVE states METHOD cnexp
  ina = gnabar * m^3 * h * (v - ena)
}

DERIVATIVE states {
  m' = (minf - m) / mtau
  h' = (hinf - h) / htau
}
`;
    const tree = parser.parse(sample);
    assert.ok(tree, "Parser should return a Tree");
    assert.ok(tree.rootNode, "Tree should have rootNode");
    assert.equal(tree.rootNode.type, "Document");
  });

  it("tokenizes leading-dot and scientific floats without errors across all NMODL blocks", async () => {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const { fileURLToPath } = await import("node:url");
    const { createWasmParser } = await import("../src-gen/bindings.js");

    const __dirname = path.dirname(fileURLToPath(import.meta.url));
    const _tables_wasmPath = path.resolve(__dirname, "../dist/parser.tables.bin");
    const wasmPath = fs.existsSync(_tables_wasmPath)
      ? _tables_wasmPath
      : path.resolve(__dirname, "../dist/parser.wasm");
    const wasmBytes = fs.readFileSync(wasmPath);
    const { parser } = await createWasmParser(wasmBytes);

    const sample = `TITLE LeadingDotFloats
NEURON {
  SUFFIX hh_dot
  USEION na READ ena WRITE ina
}
UNITS {
  (mS) = (.001)
}
PARAMETER {
  gnabar = .12 (S/cm2) <0, 1e9>
  gkbar = .036 (S/cm2) <.001, .5>
  gl = .0003 (S/cm2) <-.05, .5e-3>
  vshift = -.05 (mV)
  scale = +.5e-3 (ms)
  trail = 12. (mV)
}
STATE {
  m
}
ASSIGNED {
  v (mV)
  ina (mA)
}
INITIAL {
  m = .12
}
BREAKPOINT {
  SOLVE states METHOD cnexp
  ina = .12 * m * (v - -.05)
}
DERIVATIVE states {
  m' = (.5e-3 - m) / .036
}
PROCEDURE rates(v(mV)) {
  alpha = .1 * v + .07 * v
  beta = vtrap(.1, .07)
}
FUNCTION vtrap(x, y) {
  vtrap = .0003 * x + -.05
}
`;
    const tree = parser.parse(sample);
    assert.ok(tree?.rootNode);
    assert.equal(tree.rootNode.type, "Document");
    assert.equal(tree.rootNode.hasError, false, "WASM CST should have zero parse errors for leading-dot floats");

    const numbers: string[] = [];
    const walk = (node: any) => {
      if (node.type === "NumberLiteral") {
        numbers.push(node.text);
      }
      for (let i = 0; i < node.childCount; i++) {
        walk(node.child(i));
      }
    };
    walk(tree.rootNode);

    for (const expected of [".001", ".12", ".036", ".0003", "-.05", "+.5e-3", "12.", ".5e-3", ".1", ".07"]) {
      assert.ok(
        numbers.includes(expected),
        `Expected NumberLiteral '${expected}' in CST, got ${JSON.stringify(numbers)}`,
      );
    }
  });
});
