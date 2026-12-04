// SPDX-License-Identifier: AGPL-3.0-or-later

import { createWasmParser } from "@modelscript/dsl/bindings";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { describe, it } from "node:test";
import { getDefaultWasmExports } from "../src/dae/wasm_dae.js";
import { Causality, DAEBuilder, ExprKind, VarType, Variability, WasmStringPool } from "../src/index.js";

const require = createRequire(import.meta.url);
// Dynamic specifier avoids introducing a static @modelscript/runtime -> @modelscript/modelica cycle in Nx's project graph.
const MODELICA_WASM_SPEC = ["@modelscript", "modelica", "parser.tables.bin"].join("/");

describe("WASM Linear Arena — Multi-File & Long-Session Robustness", () => {
  it("evicts per-document arenas, recycles chunks without side-table leakage, and tracks live doc memory", async () => {
    const modelicaWasmPath = require.resolve(MODELICA_WASM_SPEC);
    const { facade } = await createWasmParser(modelicaWasmPath);
    const exp = facade.exports;

    const baselineMem = exp.arena_getMemoryUsage();

    // Allocate nodes in document 1 and attach sparse side-table metadata (flags + int + float + string + nodeRef)
    const strPtr = facade.allocMem(10);
    const outPtr = facade.allocMem(16);
    const strView = new Uint16Array(exp.memory.buffer, strPtr, 5);
    for (let i = 0; i < 5; i++) strView[i] = "hello".charCodeAt(i);

    exp.setAllocDocument(1);
    const node1 = exp.allocAstNode(1, 0, 5, 0);
    exp.ast_setNodeFlag(node1, 0x1234);
    exp.ast_setLiteralInt(node1, 42);
    exp.ast_setLiteralFloat(node1, 3.14);
    exp.ast_setLiteralNodeRef(node1, 99);
    assert.equal(exp.ast_getLiteralNodeRef(node1), 99);
    exp.ast_extractLiteralString(node1, strPtr, 10, 1);
    assert.equal(exp.ast_hasNodeFlag(node1, 0x1234), 1);
    assert.equal(exp.getNodeTextSlice(node1, outPtr), 10);

    const afterDoc1Mem = exp.arena_getMemoryUsage();
    assert.ok(
      afterDoc1Mem > baselineMem,
      `Expected arena_getMemoryUsage to include doc1 chunk (${afterDoc1Mem} > ${baselineMem})`,
    );

    // Evict document 1 — live memory should drop back to baseline
    exp.setAllocDocument(0);
    exp.evictDocumentArena(1);
    const afterEvictMem = exp.arena_getMemoryUsage();
    assert.equal(afterEvictMem, baselineMem, "Expected arena_getMemoryUsage to decrease after evictDocumentArena");

    // Allocate in document 2 — should recycle document 1's chunk cleanly with ZERO stale side-table entries
    exp.setAllocDocument(2);
    const node2 = exp.allocAstNode(1, 0, 5, 0);
    assert.equal(node2, node1, "Expected recycled chunk to hand out the same physical slot");
    assert.equal(exp.ast_hasNodeFlag(node2, 0x1234), 0, "Recycled node must not inherit stale nodeFlags");
    assert.equal(exp.ast_getLiteralNodeRef(node2), 0, "Recycled node must not inherit stale nodeRef entries");
    assert.equal(
      exp.getNodeTextSlice(node2, outPtr),
      0,
      "Recycled node must not inherit stale string/override entries",
    );
    exp.setAllocDocument(0);
    exp.evictDocumentArena(2);
  });

  it("handles interleaved multi-file parseIncremental without clobbering the shared input buffer", async () => {
    const modelicaWasmPath = require.resolve(MODELICA_WASM_SPEC);
    const { facade } = await createWasmParser(modelicaWasmPath);

    const srcA = "model FileA\n  Real x = 1.0;\nend FileA;\n";
    const srcB = "model FileB\n  parameter Integer k = 999;\n  Real y = k;\nend FileB;\n";

    const rootA = facade.parse(srcA, 0, 0, 0, "file:///a.mo");
    assert.ok(rootA > 0, "FileA initial parse should succeed");
    facade.uriSourceCode.set("file:///a.mo", srcA);

    // Interleave a parse of FileB, overwriting the single WASM input buffer
    const rootB = facade.parse(srcB, 0, 0, 0, "file:///b.mo");
    assert.ok(rootB > 0, "FileB parse should succeed");
    facade.uriSourceCode.set("file:///b.mo", srcB);

    // Now incrementally edit FileA ("1.0" -> "2.5") without manually reloading FileA first
    const idx = srcA.indexOf("1.0");
    const updatedA = srcA.slice(0, idx) + "2.5" + srcA.slice(idx + 3);
    const newRootA = facade.parseIncremental("2.5", idx, 3, updatedA.length, "file:///a.mo");
    assert.ok(newRootA > 0, "FileA incremental parse after FileB should succeed");

    // Verify FileA's parsed text is intact and not corrupted with FileB's bytes
    const errorsA = facade.getDiagnostics(newRootA, updatedA).filter((d: { severity: number }) => d.severity === 1);
    assert.equal(
      errorsA.length,
      0,
      `Expected 0 syntax errors in FileA after interleaved edit, got: ${JSON.stringify(errorsA)}`,
    );

    facade.removeDocument("file:///a.mo");
    facade.removeDocument("file:///b.mo");
  });

  it("keeps uriSourceCode synchronized across length-changing parseIncremental edits and file switches", async () => {
    const modelicaWasmPath = require.resolve(MODELICA_WASM_SPEC);
    const { Tree, parser, facade } = (await createWasmParser(modelicaWasmPath)) as any;

    const srcA0 = "model SyncA\n  Real x = 1.0;\n  Real y = 2.0;\nend SyncA;\n";
    const srcB = "model SyncB\n  Integer z = 42;\nend SyncB;\n";

    // 1. Initial parse of SyncA
    facade.parse(srcA0, 0, 0, 0, "file:///syncA.mo");

    // 2. Length-changing incremental edit on SyncA (1.0 -> 123.4567)
    const idx1 = srcA0.indexOf("1.0");
    const srcA1 = srcA0.slice(0, idx1) + "123.4567" + srcA0.slice(idx1 + 3);
    const rootA1 = facade.parseIncremental("123.4567", idx1, 3, srcA1.length, "file:///syncA.mo");
    assert.ok(rootA1 > 0);
    assert.equal(facade.uriSourceCode.get("file:///syncA.mo"), srcA1);

    // 3. Switch to SyncB, overwriting shared input buffer
    const rootB = facade.parse(srcB, 0, 0, 0, "file:///syncB.mo");
    assert.ok(rootB > 0);

    // 4. Second length-changing incremental edit on SyncA without manual loadSource
    const idx2 = srcA1.indexOf("2.0");
    const srcA2 = srcA1.slice(0, idx2) + "9876.5" + srcA1.slice(idx2 + 3);
    const rootA2 = facade.parseIncremental("9876.5", idx2, 3, srcA2.length, "file:///syncA.mo");
    assert.ok(rootA2 > 0);
    assert.equal(facade.uriSourceCode.get("file:///syncA.mo"), srcA2);

    const diags = facade.getDiagnostics(rootA2, 0, 0, srcA2) ?? [];
    const syntaxErrs = diags.filter((d: { severity: number }) => d.severity === 1);
    assert.equal(syntaxErrs.length, 0, `Expected 0 syntax errors, got: ${JSON.stringify(syntaxErrs)}`);

    const freshTree = parser.parse(srcA2, null, 0, 0, 0, "file:///syncA_check.mo");
    assert.equal(freshTree.rootNode.hasError, false);
    if (Tree) {
      const incTree = new Tree(facade, rootA2, srcA2);
      assert.equal(incTree.rootNode.text, freshTree.rootNode.text);
    }

    facade.removeDocument("file:///syncA.mo");
    facade.removeDocument("file:///syncB.mo");
    facade.removeDocument("file:///syncA_check.mo");
  });

  it("reclaims all open per-document arenas on resetParser()", async () => {
    const modelicaWasmPath = require.resolve(MODELICA_WASM_SPEC);
    const { facade } = await createWasmParser(modelicaWasmPath);
    const exp = facade.exports;

    const baselineMem = exp.arena_getMemoryUsage();
    const src1 = "model R1\n  Real a = 1.0;\nend R1;\n";
    const src2 = "model R2\n  Real b = 2.0;\nend R2;\n";

    assert.ok(facade.parse(src1, 0, 0, 0, "file:///r1.mo") > 0);
    assert.ok(facade.parse(src2, 0, 0, 0, "file:///r2.mo") > 0);
    assert.equal(facade.getDocumentChunkCount("file:///r1.mo"), 1);
    assert.equal(facade.getDocumentChunkCount("file:///r2.mo"), 1);
    assert.ok(exp.arena_getMemoryUsage() > baselineMem);

    facade.resetParser();
    assert.equal(exp.arena_getMemoryUsage(), baselineMem, "Expected resetParser() to reclaim all doc chunks");
    assert.equal(facade.getDocumentChunkCount("file:///r1.mo"), 0);
    assert.equal(facade.getDocumentChunkCount("file:///r2.mo"), 0);

    // Subsequent parse works cleanly after resetParser()
    const afterRoot = facade.parse(src1, 0, 0, 0, "file:///r1.mo");
    assert.ok(afterRoot > 0);
    const errs = (facade.getDiagnostics(afterRoot, 0, 0, src1) ?? []).filter(
      (d: { severity: number }) => d.severity === 1,
    );
    assert.equal(errs.length, 0);
    facade.removeDocument("file:///r1.mo");
  });

  it("compacts per-document arenas over many edits while keeping other open documents intact", async () => {
    const modelicaWasmPath = require.resolve(MODELICA_WASM_SPEC);
    const { parser, facade } = await createWasmParser(modelicaWasmPath);
    const exp = facade.exports;

    facade.setMaxDocChunks(3);

    const srcB = "model FileB\n  parameter Integer k = 999;\n  Real y = k;\nend FileB;\n";
    const treeB = parser.parse(srcB, null, 0, 0, 0, "file:///b.mo");
    assert.ok(treeB, "FileB initial parse should succeed");
    const rootB = treeB.rootPtr;
    assert.ok(rootB > 0, "FileB initial rootPtr should be > 0");
    assert.equal(facade.getDocumentChunkCount("file:///b.mo"), 1);

    const lines = ["model LongSession"];
    for (let i = 0; i < 80; i++) {
      lines.push(`  parameter Real p_${i} = ${i}.0;`);
    }
    lines.push("equation");
    lines.push("end LongSession;");
    let curSrc = lines.join("\n") + "\n";

    let curRoot = facade.parse(curSrc, 0, 0, 0, "file:///a.mo");
    assert.ok(curRoot > 0, "LongSession initial parse should succeed");
    const memAfterInitial = exp.arena_getMemoryUsage();

    let sawGrowthToThree = false;
    let sawCompactionDrop = false;
    let prevChunks = facade.getDocumentChunkCount("file:///a.mo");
    assert.equal(prevChunks, 1);

    for (let step = 1; step <= 120; step++) {
      const target = `p_40 = ${39 + step}.0;`;
      const replacement = `p_40 = ${40 + step}.0;`;
      const idx = curSrc.indexOf(target);
      assert.ok(idx >= 0, `Expected '${target}' in source at step ${step}`);
      const nextSrc = curSrc.slice(0, idx) + replacement + curSrc.slice(idx + target.length);

      curRoot = facade.parseIncremental(replacement, idx, target.length, nextSrc.length, "file:///a.mo");
      assert.ok(curRoot > 0, `Incremental parse at step ${step} should succeed`);
      curSrc = nextSrc;

      const curChunks = facade.getDocumentChunkCount("file:///a.mo");
      if (curChunks >= 3) sawGrowthToThree = true;
      if (prevChunks >= 3 && curChunks === 1) sawCompactionDrop = true;
      assert.ok(curChunks <= 3, `Expected per-doc chunks <= 3 after adaptive compaction, got ${curChunks}`);
      prevChunks = curChunks;
    }

    assert.ok(sawGrowthToThree, "Expected LongSession to reach 3 chunks during 120 edits");
    assert.ok(sawCompactionDrop, "Expected adaptive compaction to drop LongSession chunks back to 1");

    const memAfterEdits = exp.arena_getMemoryUsage();
    assert.ok(
      memAfterEdits <= memAfterInitial + 2 * 256 * 1024,
      `Expected live arena memory to remain bounded (<= initial + 512 KiB), initial=${memAfterInitial}, after=${memAfterEdits}`,
    );

    // Verify LongSession parses cleanly after compaction
    facade.loadSource(curSrc);
    const errorsA = facade.getDiagnostics(curRoot, 0, 0, curSrc).filter((d: { severity: number }) => d.severity === 1);
    assert.equal(errorsA.length, 0, `Expected 0 syntax errors in LongSession, got: ${JSON.stringify(errorsA)}`);

    // Verify FileB was untouched and remains valid
    assert.equal(facade.getDocumentRoot("file:///b.mo"), rootB);
    facade.loadSource(srcB);
    assert.equal(treeB.rootNode.hasError, false);
    assert.equal(treeB.rootNode.text, srcB.trimEnd());

    facade.removeDocument("file:///a.mo");
    facade.removeDocument("file:///b.mo");
  });

  it("bounds WASM heap growth across 100 DAEBuilder create/reset/dispose cycles", () => {
    const wasm = getDefaultWasmExports();
    assert.ok(wasm && wasm.memory, "Default WASM runtime exports should be available");

    // Warm up allocator
    for (let i = 0; i < 10; i++) {
      const dae = new DAEBuilder(wasm, `Warm_${i}`);
      for (let v = 0; v < 50; v++) {
        dae.addVariable(`x_${v}`, VarType.Real, Variability.Continuous, Causality.Local, v);
      }
      dae.free();
    }
    const bytesAfterWarmup = wasm.memory.buffer.byteLength;

    // Run 100 create + populate + dispose cycles
    for (let i = 0; i < 100; i++) {
      const dae = new DAEBuilder(wasm, `Model_${i}`);
      for (let v = 0; v < 80; v++) {
        const nameId = dae.interner.intern(`var_${i}_${v}`);
        dae.addVariable(nameId, VarType.Real, Variability.Continuous, Causality.Local, v);
        dae.addRealLiteral(v * 1.5);
      }
      assert.equal(dae.getExprKind(0), ExprKind.RealLiteral);
      if (typeof (dae.interner as WasmStringPool).dispose === "function") {
        (dae.interner as WasmStringPool).dispose();
      }
      dae.free();
    }

    const bytesAfterStress = wasm.memory.buffer.byteLength;
    const growthMB = (bytesAfterStress - bytesAfterWarmup) / (1024 * 1024);
    assert.ok(
      growthMB < 4,
      `Expected bounded WASM heap growth across 100 DAEBuilder cycles (< 4 MB), got ${growthMB.toFixed(2)} MB`,
    );
  });
});
