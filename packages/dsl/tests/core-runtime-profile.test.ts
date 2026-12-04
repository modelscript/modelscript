// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { after, describe, it } from "node:test";
import { seq, token } from "../src/dsl/index.js";
import { buildParser, createWasmParser, patchWasmStaticTables } from "../src/index.js";

const grammarDef = {
  name: "core_profile_test",
  extras: ($) => [/\s+/],
  rules: {
    program: ($) => seq($.ident, "=", $.number, ";"),
    ident: () => token(/[a-zA-Z_][a-zA-Z0-9_]*/),
    number: () => token(/[0-9]+/),
  },
};

describe("Shared core-runtime.wasm & runtimeProfile", () => {
  const scratchDir = path.resolve(import.meta.dirname, "scratch_core_profile_test");

  after(() => {
    fs.rmSync(scratchDir, { recursive: true, force: true });
  });

  function compileWasm(name: string, runtimeProfile: "full" | "parser"): { wasm: Uint8Array; syntaxNames: string[] } {
    const dir = path.join(scratchDir, name);
    fs.mkdirSync(dir, { recursive: true });
    const built = buildParser(grammarDef as never, { patchStaticTables: true, runtimeProfile });
    for (const f of built.assemblyScriptFiles) {
      const dest = path.join(dir, f.filename);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, f.content);
    }
    const wasmOut = path.join(dir, "parser.wasm");
    const ascBin = path.resolve(import.meta.dirname, "../../../node_modules/.bin/asc");
    execFileSync(
      ascBin,
      [
        path.join(dir, "parser.ts"),
        "-o",
        wasmOut,
        "--exportRuntime",
        "--enable",
        "threads",
        "-O0",
        "--runtime",
        "stub",
      ],
      {
        stdio: "pipe",
      },
    );
    let wasm: Uint8Array = fs.readFileSync(wasmOut);
    if (built.staticTablesBlob) {
      wasm = Buffer.from(patchWasmStaticTables(wasm, built.staticTablesBlob));
    }
    return { wasm, syntaxNames: built.syntaxNames ?? [] };
  }

  it("produces a much smaller parser WASM in parser profile while preserving full parsing", async () => {
    const fullRes = compileWasm("full", "full");
    const parserRes = compileWasm("parser", "parser");

    assert.ok(
      parserRes.wasm.byteLength < fullRes.wasm.byteLength * 0.5,
      `Expected parser-profile WASM (${parserRes.wasm.byteLength} B) to be < 50% of full (${fullRes.wasm.byteLength} B)`,
    );

    const { parser } = await createWasmParser(parserRes.wasm, { syntaxNames: parserRes.syntaxNames });
    const tree = parser.parse("alpha = 42;");
    assert.ok(tree.rootNode, "Expected rootNode");
    assert.strictEqual(tree.rootNode.hasError, false);
    assert.strictEqual(tree.rootNode.type, "program");
  });

  it("builds a standalone instantiable core-runtime.wasm exporting DAE/BLT/Ontology subsystems", async () => {
    const coreWasmPath = path.resolve(import.meta.dirname, "../dist/core-runtime.wasm");
    assert.ok(fs.existsSync(coreWasmPath), `Missing ${coreWasmPath}; run build:core-wasm first`);
    const bytes = fs.readFileSync(coreWasmPath);
    const mod = await WebAssembly.compile(bytes);
    const expNames = new Set(WebAssembly.Module.exports(mod).map((e) => e.name));

    for (const req of ["dae_createBuilder", "blt_compute", "ontology_evalBgpLeapfrog", "initCoreRuntime"]) {
      assert.ok(expNames.has(req), `Expected core-runtime.wasm export '${req}'`);
    }

    const inst = await WebAssembly.instantiate(mod, {
      env: { abort() {} },
      parser: { logInt() {} },
      engine: { debugLog() {} },
    });
    assert.strictEqual(typeof (inst.exports as Record<string, unknown>).dae_createBuilder, "function");
  });
});
