// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { after, describe, it } from "node:test";
import { planTGGRules, serializeTGGPlanToBytecode } from "../src/codegen/rewriting/compile_tgg.js";
import { choice, repeat, seq, tggDefaultVal, tggEq, tggRule, token } from "../src/dsl/index.js";
import { buildParser, createWasmParser, createWasmParserSync, patchWasmStaticTables } from "../src/index.js";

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
    const coreWasmPath = path.resolve(import.meta.dirname, "../dist/modelscript-core.wasm");
    assert.ok(fs.existsSync(coreWasmPath), `Missing ${coreWasmPath}; run build:core-wasm first`);
    const bytes = fs.readFileSync(coreWasmPath);
    const mod = await WebAssembly.compile(bytes);
    const expNames = new Set(WebAssembly.Module.exports(mod).map((e) => e.name));

    for (const req of ["dae_createBuilder", "blt_compute", "ontology_evalBgpLeapfrog", "initCoreRuntime"]) {
      assert.ok(expNames.has(req), `Expected modelscript-core.wasm export '${req}'`);
    }

    const inst = await WebAssembly.instantiate(mod, {
      env: { abort() {} },
      parser: { logInt() {} },
      engine: { debugLog() {} },
    });
    assert.strictEqual(typeof (inst.exports as Record<string, unknown>).dae_createBuilder, "function");
  });

  it("builds a tablesOnly MSTB blob and parses keywords, strings, regex, edits, and error recovery via modelscript-core.wasm", async () => {
    const coreWasmPath = path.resolve(import.meta.dirname, "../dist/modelscript-core.wasm");
    assert.ok(fs.existsSync(coreWasmPath), `Missing ${coreWasmPath}; run build:core-wasm first`);

    const richGrammar = {
      name: "mstb_rich_test",
      extras: ($: Record<string, unknown>) => [/\s+/, $.comment],
      word: ($: Record<string, unknown>) => $.ident,
      rules: {
        program: ($: Record<string, unknown>) => repeat($.stmt),
        stmt: ($: Record<string, unknown>) => choice($.letStmt, $.exprStmt),
        letStmt: ($: Record<string, unknown>) => seq("let", $.ident, "=", $.value, ";"),
        exprStmt: ($: Record<string, unknown>) => seq($.ident, ";"),
        value: ($: Record<string, unknown>) => choice($.number, $.stringLit, "true", "false"),
        ident: () => token(/[a-zA-Z_][a-zA-Z0-9_]*/),
        number: () => token(/[0-9]+/),
        stringLit: () => token(/"([^"\\]|\\.)*"/),
        comment: () => token(/\/\/[^\n]*/),
      },
    };

    const built = buildParser(richGrammar as never, { emitTablesBlob: true, tablesOnly: true });
    assert.ok(built.tablesBlob instanceof Uint8Array, "Expected tablesBlob output");
    assert.strictEqual(
      built.assemblyScriptFiles.filter((f) => f.filename.endsWith(".ts")).length,
      0,
      "Expected zero AS files for tablesOnly build",
    );
    assert.strictEqual(String.fromCharCode(...built.tablesBlob.subarray(0, 4)), "MSTB");

    const { parser } = await createWasmParser(coreWasmPath, {
      tablesBlob: built.tablesBlob,
      syntaxNames: built.javascriptWrapper.syntaxNames,
      fieldNames: built.javascriptWrapper.fieldNames,
    });

    const src = '// comment\nlet alpha = "hi";\nlet beta = 42;\nbeta;\n';
    const tree = parser.parse(src);
    assert.strictEqual(tree.rootNode.hasError, false);
    assert.ok(tree.rootNode.text.includes('alpha = "hi"'));

    // Incremental edit: replace 42 -> 999
    const editIdx = src.indexOf("42");
    const editedSrc = src.slice(0, editIdx) + "999" + src.slice(editIdx + 2);
    tree.edit({
      startIndex: editIdx,
      oldEndIndex: editIdx + 2,
      newEndIndex: editIdx + 3,
      startPosition: { row: 2, column: 11 },
      oldEndPosition: { row: 2, column: 13 },
      newEndPosition: { row: 2, column: 14 },
    });
    const tree2 = parser.parse(editedSrc, tree);
    assert.strictEqual(tree2.rootNode.hasError, false);
    assert.ok(tree2.rootNode.text.includes("999"));

    // Error recovery on malformed input
    const badTree = parser.parse("let = 42;");
    assert.strictEqual(badTree.rootNode.hasError, true);
  });

  it("parses XML via modelscript-core.wasm + dist/xml/parser.tables.bin", () => {
    const xmlTablesPath = path.resolve(import.meta.dirname, "../dist/xml/parser.tables.bin");
    assert.ok(fs.existsSync(xmlTablesPath), `Missing ${xmlTablesPath}`);
    const bytes = fs.readFileSync(xmlTablesPath);
    assert.strictEqual(String.fromCharCode(...bytes.subarray(0, 4)), "MSTB");

    const { parser } = createWasmParserSync(xmlTablesPath);
    const tree = parser.parse('<model name="test"><item value="1"/></model>');
    assert.strictEqual(tree.rootNode.hasError, false);
    assert.ok(tree.rootNode.text.includes("model"));
  });

  it("executes MTGB TGG bytecode rules in modelscript-core.wasm (forward & backward dispatch)", async () => {
    const coreWasmPath = path.resolve(import.meta.dirname, "../dist/modelscript-core.wasm");
    const bytes = fs.readFileSync(coreWasmPath);
    const mod = await WebAssembly.compile(bytes);
    let mem!: WebAssembly.Memory;
    const readUtf16 = (ptr: number) => {
      if (!ptr || !mem) return "";
      const dv = new DataView(mem.buffer);
      const len = dv.getUint32(ptr - 4, true) >>> 1;
      let s = "";
      for (let i = 0; i < len; i++) s += String.fromCharCode(dv.getUint16(ptr + i * 2, true));
      return s;
    };
    const inst = await WebAssembly.instantiate(mod, {
      env: {
        abort(msgPtr: number, filePtr: number, line: number, col: number) {
          throw new Error(`WASM abort: ${readUtf16(msgPtr)} at ${readUtf16(filePtr)}:${line}:${col}`);
        },
      },
      engine: { debugLog() {} },
    });
    const exp = inst.exports as Record<string, any>;
    mem = exp.memory as WebAssembly.Memory;

    const rules = [
      tggRule({
        name: "PartDefToModelicaModel",
        source: ($, v) =>
          $.PartDefinition({
            declaredName: v("className"),
          }),
        target: ($, v) =>
          $.ClassDefinition({
            name: v("className"),
            classKind: v("modelKind"),
          }),
        where: (v) => [tggEq(v("className"), v("className")), tggDefaultVal(v("modelKind"), "block")],
      }),
    ];

    const plan = planTGGRules(rules);
    const bytecode = serializeTGGPlanToBytecode(plan);
    assert.strictEqual(bytecode.ruleCount, 1);
    assert.strictEqual(String.fromCharCode(...bytecode.bytes.subarray(0, 4)), "MTGB");

    const blobPtr = exp.allocTablesBlob(bytecode.bytes.length);
    new Uint8Array(mem.buffer, blobPtr, bytecode.bytes.length).set(bytecode.bytes);
    const initRc = exp.tgg_init_bytecode(blobPtr, bytecode.bytes.length);
    assert.strictEqual(initRc, 0);

    // Read sourceHash & targetHash directly from rule 0 record at rulesOff (offset 20 in header)
    const view = new DataView(bytecode.bytes.buffer, bytecode.bytes.byteOffset, bytecode.bytes.byteLength);
    const rulesOff = view.getUint32(20, true);
    const sourceHash16 = view.getUint32(rulesOff + 4, true);
    const targetHash16 = view.getUint32(rulesOff + 8, true);

    const corrPtr = exp.createCorrespondenceIndex(64);
    const arenaPtr = exp.createPolyglotArena();
    const srcNodeId = exp.ast_createNode(sourceHash16);
    assert.ok(srcNodeId > 0);

    exp.__setArgumentsLength?.(6);
    const tgtNodeId = exp.tgg_forward_dispatch(sourceHash16, srcNodeId, corrPtr, arenaPtr, 0, 0xffffffff);
    assert.ok(tgtNodeId > 0, "Expected forward TGG bytecode rule to create target node");
    assert.strictEqual(exp.corr_findBySource(corrPtr, srcNodeId), tgtNodeId);

    const tgtNodeId2 = exp.ast_createNode(targetHash16);
    exp.__setArgumentsLength?.(6);
    const bwdSrcNodeId = exp.tgg_backward_dispatch(targetHash16, tgtNodeId2, corrPtr, arenaPtr, 0, 0xffffffff);
    assert.ok(bwdSrcNodeId > 0, "Expected backward TGG bytecode rule to create source node");
    assert.strictEqual(exp.corr_findByTarget(corrPtr, tgtNodeId2), bwdSrcNodeId);
  });
});
