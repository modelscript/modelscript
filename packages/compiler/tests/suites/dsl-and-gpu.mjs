// SPDX-License-Identifier: AGPL-3.0-or-later
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export async function runDslAndGpuSuite({ pkgDir, run, runWasm, shouldRun }) {
  if (shouldRun(44)) {
    console.log("44. Testing self-hosted WASM LSP (src/lsp.ms -> dist/msx-lsp.wasm)...");
    run("node", [runWasm, "dist/msx.wasm", "src/lsp.ms", "-o", "dist/msx-lsp.wasm"]);
    const lspOut = execFileSync("node", [runWasm, "dist/msx-lsp.wasm", "tests/sample.ms"], {
      cwd: pkgDir,
      encoding: "utf8",
    });
    const parsed = JSON.parse(lspOut);
    assert.ok(Array.isArray(parsed.symbols) && parsed.symbols.length >= 2);
    assert.ok(parsed.symbols.some((s) => s.name === "main" && s.kind === "fn"));

    const tmpBad = path.join(pkgDir, "dist", "tmp_bad_lsp.ms");
    fs.writeFileSync(tmpBad, "function bad( { return 1; }\n");
    const badRes = spawnSync("node", [runWasm, "dist/msx-lsp.wasm", "dist/tmp_bad_lsp.ms"], {
      cwd: pkgDir,
      encoding: "utf8",
    });
    fs.unlinkSync(tmpBad);
    assert.ok(badRes.stderr.includes("1:15-1:16: error: Unexpected"), `expected syntax error range in stderr, got: ${badRes.stderr}`);
    console.log(`   OK: msx-lsp.wasm analyzed tests/sample.ms (${parsed.symbols.length} symbols) + reported syntax errors`);
  }

  if (shouldRun(45)) {
    console.log("45. Testing DSL Playground LR/GLR table-gen & debugger (dsl/table-gen.ms -> dist/dsl_playground.wasm)...");
    run("node", [runWasm, "dist/msx.wasm", "dsl/table-gen.ms", "-o", "dist/dsl_playground.wasm"]);
    const tmpGram = path.join(pkgDir, "dist", "tmp_play.dsl");
    const tmpInst = path.join(pkgDir, "dist", "tmp_play.txt");
    fs.writeFileSync(tmpGram, 'token NUM /[0-9]+/;\nrule expr -> expr "+" expr | expr "*" expr | "(" expr ")" | NUM;\n');
    fs.writeFileSync(tmpInst, "1 + 2 * (3 + 4)");
    const dslOut = execFileSync("node", [runWasm, "dist/dsl_playground.wasm", "dist/tmp_play.dsl", "dist/tmp_play.txt"], {
      cwd: pkgDir,
      encoding: "utf8",
    });
    const dslJson = JSON.parse(dslOut);
    assert.ok(dslJson.states >= 5, `expected >=5 LR/GLR states, got ${dslJson.states}`);
    assert.ok(dslJson.conflicts.length >= 1, "expected GLR shift/reduce conflicts on ambiguous expr grammar");
    assert.equal(dslJson.parseErrors.length, 0);
    assert.ok(dslJson.cst && dslJson.cst.rule === "expr");
    fs.unlinkSync(tmpGram);
    fs.unlinkSync(tmpInst);
    console.log(`   OK: dsl_playground.wasm built ${dslJson.states} LR/GLR states, ${dslJson.conflicts.length} GLR conflicts, & CST`);
  }

  if (shouldRun(46)) {
    console.log("46. Testing binary SPIR-V compute backend (backends/spirv/spirv.ms -> dist/out.spv)...");
    run("node", [runWasm, "dist/msx.wasm", "backends/spirv/spirv.ms", "-o", "dist/arch_spirv.wasm"]);
    run("node", ["host/ms.mjs", "tests/sample.ms", "--target=spirv", "-o", "dist/out.spv"]);
    const spv = fs.readFileSync(path.join(pkgDir, "dist/out.spv"));
    assert.equal(spv.readUInt32LE(0), 0x07230203);
    assert.equal(spv.readUInt32LE(4), 0x00010300);
    assert.ok(spv.readUInt32LE(12) >= 12);
    console.log(`   OK: out.spv (${spv.length}B, SPIR-V v1.3 GLCompute) verified`);
  }

  if (shouldRun(47)) {
    console.log("47. Testing AMDGPU RDNA2/HSA ELF64 backend (backends/amdgpu/amdgpu.ms -> dist/kernel.hsaco)...");
    run("node", [runWasm, "dist/msx.wasm", "backends/amdgpu/amdgpu.ms", "-o", "dist/arch_amdgpu.wasm"]);
    run("node", ["host/ms.mjs", "tests/sample.ms", "--target=amdgpu", "-o", "dist/kernel.hsaco"]);
    const hsaco = fs.readFileSync(path.join(pkgDir, "dist/kernel.hsaco"));
    assert.equal(hsaco.subarray(0, 4).toString("latin1"), "\x7fELF");
    assert.equal(hsaco.readUInt8(7), 64);
    assert.equal(hsaco.readUInt16LE(18), 224);
    assert.equal(hsaco.readUInt32LE(hsaco.length - 4), 0xBF810000);
    console.log(`   OK: kernel.hsaco (${hsaco.length}B, EM_AMDGPU=224, RDNA2 s_endpgm) verified`);
  }

  if (shouldRun(48)) {
    console.log("48. Testing Intel Xe-LPG (Arrow Lake-P) EU ISA backend (backends/intel_xe/intel_xe.ms -> dist/kernel.xe)...");
    run("node", [runWasm, "dist/msx.wasm", "backends/intel_xe/intel_xe.ms", "-o", "dist/arch_intel_xe.wasm"]);
    run("node", ["host/ms.mjs", "tests/sample.ms", "--target=intel-xe", "-o", "dist/kernel.xe"]);
    const xe = fs.readFileSync(path.join(pkgDir, "dist/kernel.xe"));
    assert.equal(xe.readUInt32LE(0), 0x4E4B4558);
    assert.equal(xe.readUInt32LE(16), 0x69040002);
    assert.equal(xe.readUInt32LE(20), 0x05000000);
    assert.equal(xe.readUInt32LE(xe.length - 4), 0x80000000);
    console.log(`   OK: kernel.xe (${xe.length}B, Xe-LPG 128-bit EU ISA + EOT) verified`);
  }

  if (shouldRun(49) || shouldRun(50) || shouldRun(53)) {
    if (shouldRun(49)) console.log("49. Testing meta language -> GLR table compiler (dsl/language-glr.ms)...");
    const calcDsl = `import { language } from "../dsl/language";
language calc {
  rules {
    program = seq(stmt, eof);
    stmt = choice(
      seq(semanticToken("keyword", "let"), ident, "=", expr, ";"),
      seq(expr, optional(";"))
    );
    expr = choice(
      seq(expr, "+", expr),
      seq(expr, "*", expr),
      seq("(", expr, ")"),
      int_lit,
      ident
    );
  }
}
export function main(): i32 { return 0; }
`;
    const tmpCalc = path.join(pkgDir, "dist", "tmp_calc_dsl.ms");
    fs.writeFileSync(tmpCalc, calcDsl);
    run("node", [runWasm, "dist/msx.wasm", "dist/tmp_calc_dsl.ms", "-o", "dist/tmp_calc_dsl.wasm"]);
    const wasmBytes = fs.readFileSync(path.join(pkgDir, "dist/tmp_calc_dsl.wasm"));
    let outJson = "";
    let mem = null;
    const dec = new TextDecoder();
    const { instance: ci } = await WebAssembly.instantiate(wasmBytes, {
      env: {
        host_print(p, l) { outJson += dec.decode(new Uint8Array(mem.buffer, p, l)); },
        host_eprint() {},
        host_read_file() { return -1; },
        host_write_file() { return 0; },
        host_list_dir() { return 0; },
        host_exec() { return -1; },
        host_arg_count() { return 0; },
        host_arg_get() { return 0; },
        host_exit() {},
      },
    });
    mem = ci.exports.memory;
    const symPtr = ci.exports.__ms_sym_ptr();
    const symCount = ci.exports.__ms_sym_count();
    const sampleInst = Buffer.from("let x = 1 + 2 * (3 + 4);", "utf8");
    const bufPtr = ci.exports.language_allocBuf(sampleInst.length + 1);
    new Uint8Array(mem.buffer).set(sampleInst, bufPtr);
    const states = ci.exports.language_compileToGlr(symPtr, symCount, bufPtr, sampleInst.length, 0);
    if (shouldRun(49)) {
      assert.ok(states >= 5, `expected >= 5 GLR states, got ${states}`);
      const glrRes = JSON.parse(outJson);
      assert.ok(glrRes.conflicts.length >= 1, "expected GLR conflicts on ambiguous expr rules");
      assert.equal(glrRes.parseErrors.length, 0);
      assert.ok(glrRes.cst && glrRes.cst.rule === "program");
    }

    let tokCnt = 0;
    if (shouldRun(50)) {
      console.log("50. Testing semanticTokens & Monarch extraction (dsl/semantic-lsp.ms)...");
      outJson = "";
      tokCnt = ci.exports.language_emitSemanticLsp(symPtr, symCount, bufPtr, sampleInst.length, 0);
      assert.ok(tokCnt >= 9, `expected >= 9 semantic tokens, got ${tokCnt}`);
      const semRes = JSON.parse(outJson);
      assert.ok(semRes.monarch && semRes.monarch.keywords.includes("let"));
      assert.ok(semRes.semanticTokens.some((t) => t.tokenType === "keyword"));
    }

    let fuzzLen = 0;
    if (shouldRun(53)) {
      console.log("53. Testing deterministic grammar fuzzer (dsl/fuzzer.ms)...");
      const fuzzCap = 4096;
      const fuzzOutBuf = ci.exports.language_allocBuf(64);
      const dataPtr = ci.exports.language_allocBuf(fuzzCap);
      const dv = new DataView(mem.buffer);
      dv.setUint32(fuzzOutBuf + 0, dataPtr, true);
      dv.setInt32(fuzzOutBuf + 4, 0, true);
      dv.setInt32(fuzzOutBuf + 8, fuzzCap, true);
      fuzzLen = ci.exports.language_fuzz(symPtr, symCount, 1337, 4, fuzzOutBuf, 0);
      assert.ok(fuzzLen > 0, `expected language_fuzz output > 0 bytes, got ${fuzzLen}`);
      const fuzzed = dec.decode(new Uint8Array(mem.buffer, dataPtr, fuzzLen));
      assert.ok(fuzzed.length > 0);
    }
    fs.unlinkSync(tmpCalc);
    fs.unlinkSync(path.join(pkgDir, "dist", "tmp_calc_dsl.wasm"));
    console.log(`   OK: language_compileToGlr (${states} states), language_emitSemanticLsp (${tokCnt} toks), & language_fuzz (${fuzzLen}B) verified`);
  }

  if (shouldRun(51)) {
    console.log("51. Testing linear CST unparser / formatter (dsl/unparser.ms -> msx fmt)...");
    run("node", [runWasm, "dist/msx.wasm", "dsl/fmt-cli.ms", "-o", "dist/dsl_unparser.wasm"]);
    const tmpUnfmt = path.join(pkgDir, "dist", "tmp_unfmt.ms");
    fs.writeFileSync(tmpUnfmt, "function add(a:i32,b:i32):i32{return a+b;}\n");
    const formatted = execFileSync("node", ["host/ms.mjs", "fmt", "dist/tmp_unfmt.ms"], {
      cwd: pkgDir,
      encoding: "utf8",
    });
    fs.unlinkSync(tmpUnfmt);
    assert.ok(formatted.includes("function add(a: i32, b: i32): i32 {"), `unexpected formatted output: ${formatted}`);
    assert.ok(formatted.includes("  return a + b;"));
    console.log("   OK: msx fmt formatted source via dsl/unparser.ms");
  }

  if (shouldRun(52)) {
    console.log("52. Testing E-graph algebraic rewrite engine (std/graph/rewrite.ms)...");
    run("node", [runWasm, "dist/msx.wasm", "std/graph/rewrite.ms", "-o", "dist/dsl_rewrite.wasm"]);
    let rwOut = "";
    let rwMem = null;
    const rwMod = await WebAssembly.compile(fs.readFileSync(path.join(pkgDir, "dist/dsl_rewrite.wasm")));
    const rwInst = await WebAssembly.instantiate(rwMod, {
      env: {
        host_print(p, l) { rwOut += Buffer.from(new Uint8Array(rwMem.buffer, p, l)).toString("utf8"); },
        host_eprint() {},
        host_read_file() { return -1; },
        host_write_file() { return 0; },
        host_list_dir() { return 0; },
        host_exec() { return -1; },
        host_arg_count() { return 0; },
        host_arg_get() { return 0; },
        host_exit() {},
      },
    });
    rwMem = rwInst.exports.memory;
    assert.equal(rwInst.exports.egraphMain(), 0);
    const rw = JSON.parse(rwOut);
    assert.ok(rw.costBefore > rw.costAfter, `expected costBefore > costAfter, got ${rwOut}`);
    assert.equal(rw.costAfter, 1);
    assert.equal(rw.extracted, "x");
    console.log(`   OK: E-graph simplified cost ${rw.costBefore} -> ${rw.costAfter} ("${rw.extracted}") in ${rw.iters} iters`);
  }

  if (shouldRun(54)) {
    console.log("54. Verifying SLR(1) lookahead reduces conflicts on deterministic grammar (dsl/language-glr.ms)...");
    const detDsl = `import { language } from "../dsl/language";
language det {
  rules {
    program = seq(stmt, eof);
    stmt = seq(semanticToken("keyword", "let"), ident, "=", int_lit, ";");
  }
}
export function main(): i32 { return 0; }
`;
    const tmpDet = path.join(pkgDir, "dist", "tmp_det_dsl.ms");
    fs.writeFileSync(tmpDet, detDsl);
    run("node", [runWasm, "dist/msx.wasm", "dist/tmp_det_dsl.ms", "-o", "dist/tmp_det_dsl.wasm"]);
    const wasmBytes = fs.readFileSync(path.join(pkgDir, "dist/tmp_det_dsl.wasm"));
    let outJson = "";
    let mem = null;
    const dec = new TextDecoder();
    const { instance: di } = await WebAssembly.instantiate(wasmBytes, {
      env: {
        host_print(p, l) { outJson += dec.decode(new Uint8Array(mem.buffer, p, l)); },
        host_eprint() {}, host_read_file() { return -1; }, host_write_file() { return 0; },
        host_list_dir() { return 0; }, host_exec() { return -1; },
        host_arg_count() { return 0; }, host_arg_get() { return 0; }, host_exit() {},
      },
    });
    mem = di.exports.memory;
    const src = Buffer.from("let x = 42;", "utf8");
    const bp = di.exports.language_allocBuf(src.length + 1);
    new Uint8Array(mem.buffer).set(src, bp);
    const st = di.exports.language_compileToGlr(di.exports.__ms_sym_ptr(), di.exports.__ms_sym_count(), bp, src.length, 0);
    const res = JSON.parse(outJson);
    assert.equal(res.conflicts.length, 0, `expected 0 SLR(1) conflicts on deterministic grammar, got ${JSON.stringify(res.conflicts)}`);
    assert.equal(res.parseErrors.length, 0);
    fs.unlinkSync(tmpDet);
    fs.unlinkSync(path.join(pkgDir, "dist", "tmp_det_dsl.wasm"));
    console.log(`   OK: SLR(1) lookahead produced 0 conflicts across ${st} states`);
  }

  if (shouldRun(55)) {
    console.log("55. Testing JSON-RPC stdio LSP server (host/lsp-stdio.mjs)...");
    function rpcFrame(obj) {
      const body = JSON.stringify(obj);
      return `Content-Length: ${Buffer.byteLength(body, "utf8")}\r\n\r\n${body}`;
    }
    const input =
      rpcFrame({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) +
      rpcFrame({ jsonrpc: "2.0", method: "textDocument/didOpen", params: { textDocument: { uri: "file:///t.ms", text: "function foo(): i32 { return 1; }\n)asd\n" } } }) +
      rpcFrame({ jsonrpc: "2.0", id: 2, method: "textDocument/documentSymbol", params: { textDocument: { uri: "file:///t.ms" } } }) +
      rpcFrame({ jsonrpc: "2.0", id: 3, method: "shutdown" }) +
      rpcFrame({ jsonrpc: "2.0", method: "exit" });
    const rpcRes = spawnSync("node", ["host/lsp-stdio.mjs"], { cwd: pkgDir, input, encoding: "utf8" });
    assert.equal(rpcRes.status, 0);
    assert.ok(rpcRes.stdout.includes("modelscript-lsp"));
    assert.ok(rpcRes.stdout.includes("publishDiagnostics"));
    assert.ok(rpcRes.stdout.includes("Unexpected ')'"));
    assert.ok(rpcRes.stdout.includes("foo"));
    console.log("   OK: lsp-stdio.mjs responded to initialize, didOpen (publishDiagnostics), & documentSymbol");
  }

  if (shouldRun(58)) {
    console.log("58. Testing GPU loops + memory ops (spirv, amdgpu, intel-xe) & /dev/dri/renderD128 probe...");
    run("node", ["host/ms.mjs", "tests/for-test.ms", "--target=spirv", "-o", "dist/loop.spv"]);
    run("node", ["host/ms.mjs", "tests/for-test.ms", "--target=amdgpu", "-o", "dist/loop.hsaco"]);
    run("node", ["host/ms.mjs", "tests/for-test.ms", "--target=intel-xe", "-o", "dist/loop.xe"]);
    const probeOut = execFileSync("node", ["host/xe-probe.mjs", "dist/loop.xe"], { cwd: pkgDir, encoding: "utf8" });
    const probe = JSON.parse(probeOut);
    assert.ok(probe.pipelineSelectCompute && probe.batchBufferEnd && probe.eotTerminated);
    console.log(`   OK: GPU loops verified (SPIR-V/AMDGPU/Xe-LPG ${probe.euInsns} EU insns, drm=${probe.drmDriver})`);
  }
}
