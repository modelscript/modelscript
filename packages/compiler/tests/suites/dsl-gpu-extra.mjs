// SPDX-License-Identifier: AGPL-3.0-or-later
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export async function runExtraSuites({ pkgDir, run, runWasm, lowerWasmToDae, shouldRun = () => true, isFiltered = false }) {
  if (shouldRun(59)) {
  console.log("59. Testing algebraic identity folding, GLR prec() resolution, & typesys diagnostics...");
  {
    const foldSrc = path.join(pkgDir, "dist", "tmp_alg_fold.ms");
    fs.writeFileSync(
      foldSrc,
      "export function alg(x: i32): i32 {\n  let a: i32 = (x + 0) + (0 + x) + (x - 0) + (x * 1) + (1 * x) + (x * 0) + (0 * x);\n  return a;\n}\nexport function main(): i32 { return alg(7); }\n"
    );
    run("node", [runWasm, "dist/c_emitter.wasm", "dist/tmp_alg_fold.ms", "-o", "dist/tmp_alg_fold.c"]);
    const cOut = fs.readFileSync(path.join(pkgDir, "dist/tmp_alg_fold.c"), "utf8");
    const algIdx = cOut.lastIndexOf("alg(");
    const algOut = algIdx >= 0 ? cOut.slice(algIdx) : cOut;
    assert.ok(cOut.length > 0 && !algOut.includes("+ 0") && !algOut.includes("* 1") && !algOut.includes("* 0"), `expected algebraic identities folded in C output:\n${algOut}`);
    run("node", [runWasm, "dist/msx.wasm", "dist/tmp_alg_fold.ms", "-o", "dist/tmp_alg_fold.wasm"]);
    const mod = await WebAssembly.compile(fs.readFileSync(path.join(pkgDir, "dist/tmp_alg_fold.wasm")));
    const inst = await WebAssembly.instantiate(mod, {
      env: { host_print() {}, host_eprint() {}, host_read_file() { return -1; }, host_write_file() { return 0; }, host_arg_count() { return 0; }, host_arg_get() { return 0; }, host_exit() {}, host_list_dir() { return 0; }, host_exec() { return -1; } },
    });
    assert.equal(inst.exports.main(), 35);
    fs.unlinkSync(foldSrc);
    fs.unlinkSync(path.join(pkgDir, "dist", "tmp_alg_fold.c"));
    fs.unlinkSync(path.join(pkgDir, "dist", "tmp_alg_fold.wasm"));

    const precDsl = `import { language } from "../dsl/language";
language typedCalc {
  types {
    i32 = 32;
    str = 0;
  }
  rules {
    program = seq(stmt, eof);
    stmt = choice(
      seq("let", ident, ":", ident, "=", choice(int_lit, str_lit), ";"),
      seq(expr, optional(";"))
    );
    expr = choice(
      prec(2, seq(expr, "*", expr)),
      prec(1, seq(expr, "+", expr)),
      int_lit,
      ident
    );
  }
}
export function main(): i32 { return 0; }
`;
    const tmpPrec = path.join(pkgDir, "dist", "tmp_prec_dsl.ms");
    fs.writeFileSync(tmpPrec, precDsl);
    run("node", [runWasm, "dist/msx.wasm", "dist/tmp_prec_dsl.ms", "-o", "dist/tmp_prec_dsl.wasm"]);
    const wasmBytes = fs.readFileSync(path.join(pkgDir, "dist/tmp_prec_dsl.wasm"));
    let outJson = "";
    let errText = "";
    let mem = null;
    const dec = new TextDecoder();
    const { instance: ci } = await WebAssembly.instantiate(wasmBytes, {
      env: {
        host_print(p, l) { outJson += dec.decode(new Uint8Array(mem.buffer, p, l)); },
        host_eprint(p, l) { errText += dec.decode(new Uint8Array(mem.buffer, p, l)); },
        host_read_file() { return -1; },
        host_write_file() { return 0; },
        host_arg_count() { return 0; },
        host_arg_get() { return 0; },
        host_exit() {},
        host_list_dir() { return 0; },
        host_exec() { return -1; },
      },
    });
    mem = ci.exports.memory;
    const symPtr = ci.exports.__ms_sym_ptr();
    const symCount = ci.exports.__ms_sym_count();

    const precInst = Buffer.from("1 + 2 * 3;", "utf8");
    const buf1 = ci.exports.language_allocBuf(precInst.length + 1);
    new Uint8Array(mem.buffer).set(precInst, buf1);
    const states = ci.exports.language_compileToGlr(symPtr, symCount, buf1, precInst.length, 0);
    assert.ok(states >= 5, `expected >= 5 states, got ${states}`);
    const glrRes = JSON.parse(outJson);
    assert.equal(glrRes.conflicts.length, 0, `expected 0 GLR conflicts with prec(), got ${JSON.stringify(glrRes.conflicts)}`);
    assert.equal(glrRes.parseErrors.length, 0);
    assert.equal(glrRes.tokens[0].line, 1);
    const topExpr = glrRes.cst.children[0].children[0];
    assert.equal(topExpr.children[1].text, "+", "expected + at top level so * binds tighter");

    outJson = "";
    errText = "";
    const badTyped = Buffer.from('let count: i32 = "oops";', "utf8");
    const buf2 = ci.exports.language_allocBuf(badTyped.length + 1);
    new Uint8Array(mem.buffer).set(badTyped, buf2);
    ci.exports.language_emitSemanticLsp(symPtr, symCount, buf2, badTyped.length, 0);
    const semRes = JSON.parse(outJson);
    assert.equal(semRes.diagnostics.length, 1, `expected 1 type mismatch diagnostic, got ${outJson}`);
    assert.equal(semRes.diagnostics[0].line, 1);
    assert.equal(semRes.diagnostics[0].message, "Type mismatch");
    assert.ok(errText.includes("error: Type mismatch"), `expected stderr diagnostic, got: ${errText}`);
    fs.unlinkSync(tmpPrec);
    fs.unlinkSync(path.join(pkgDir, "dist", "tmp_prec_dsl.wasm"));
    console.log("   OK: algebraic folding (35), prec(2)>prec(1) 0-conflict GLR, & typesys mismatch diagnostic verified");
  }
  }

  if (shouldRun(60)) {
  console.log("60. Testing live Intel Xe/i915 hardware batchbuffer dispatch & SPIR-V validation...");
  {
    const probeOut = execFileSync("node", ["host/xe-probe.mjs", "dist/loop.xe", "--exec"], { cwd: pkgDir, encoding: "utf8" });
    const probe = JSON.parse(probeOut);
    assert.ok(probe.liveDispatch, "expected liveDispatch field from xe-probe.mjs --exec");
    if (!probe.liveDispatch.skipped) {
      assert.equal(probe.liveDispatch.execStatus, 0);
      assert.equal(probe.liveDispatch.waitStatus, 0);
      assert.equal(probe.liveDispatch.submittedBytes, 8);
    }
    const spv = fs.readFileSync(path.join(pkgDir, "dist/loop.spv"));
    assert.equal(spv.readUInt32LE(0), 0x07230203);
    const which = spawnSync("which", ["spirv-val"], { encoding: "utf8" });
    let spvInfo = "magic=0x07230203 (spirv-val not installed)";
    if (which.status === 0) {
      execFileSync("spirv-val", [path.join(pkgDir, "dist/loop.spv")], { encoding: "utf8" });
      spvInfo = "spirv-val OK";
    }
    console.log(`   OK: liveDispatch=${JSON.stringify(probe.liveDispatch)}, SPIR-V ${spvInfo}`);
  }
  }

  if (shouldRun(61)) {
  console.log("61. Testing shared ELF32/ELF64 helper headers (riscv32-elf & amdgpu)...");
  {
    const rvf = fs.readFileSync(path.join(pkgDir, "dist/rv32_f32.elf"));
    assert.equal(rvf[4], 1); // ELFCLASS32
    assert.equal(rvf.readUInt16LE(18), 243); // EM_RISCV
    assert.equal(rvf.readUInt32LE(24), 0x80000000); // e_entry
    assert.equal(rvf.readUInt32LE(56), 0x100); // PT_LOAD p_offset

    const hsaco = fs.readFileSync(path.join(pkgDir, "dist/loop.hsaco"));
    assert.equal(hsaco[4], 2); // ELFCLASS64
    assert.equal(hsaco[7], 64); // ELFOSABI_AMDGPU_HSA
    assert.equal(hsaco.readUInt16LE(16), 3); // ET_DYN
    assert.equal(hsaco.readUInt16LE(18), 224); // EM_AMDGPU
    assert.equal(hsaco.readUInt32LE(48), 0x33); // EF_AMDGPU_MACH_AMDGCN_GFX1030
    console.log("   OK: ELF32 (RV32) & ELF64 (AMDGPU HSA) shared helper headers verified");
  }
  }

  if (shouldRun(62)) {
  console.log("62. Testing structural CST diff engine (dsl/semantic-diff.ms)...");
  {
    run("node", [runWasm, "dist/msx.wasm", "dsl/semantic-diff.ms", "-o", "dist/dsl_diff.wasm"]);
    const pA = path.join(pkgDir, "dist", "tmp_diff_a.ms");
    const pB = path.join(pkgDir, "dist", "tmp_diff_b.ms");
    fs.writeFileSync(pA, "function f(): i32 { let x: i32 = 1; return x; }\n");
    fs.writeFileSync(pB, "function f(): i32 { let x: i32 = 1; return x; }\n");
    const sameRes = JSON.parse(run("node", [runWasm, "dist/dsl_diff.wasm", "dist/tmp_diff_a.ms", "dist/tmp_diff_b.ms"]));
    assert.deepEqual(sameRes, { equal: true, added: 0, removed: 0, modified: 0 });

    fs.writeFileSync(pB, "function f(): i32 { let x: i32 = 42; let y: i32 = 2; return x; }\n");
    const diffRes = JSON.parse(run("node", [runWasm, "dist/dsl_diff.wasm", "dist/tmp_diff_a.ms", "dist/tmp_diff_b.ms"]));
    assert.equal(diffRes.equal, false);
    assert.ok(diffRes.added >= 1 && diffRes.modified >= 1, `expected added & modified diffs, got ${JSON.stringify(diffRes)}`);
    fs.unlinkSync(pA);
    fs.unlinkSync(pB);
    console.log(`   OK: cstDiff verified (${JSON.stringify(diffRes)})`);
  }
  }

  if (shouldRun(63)) {
  console.log("63. Testing prec_right/prec_left associativity, ident->ident type check, & msx diff CLI...");
  {
    const assocDsl = `import { language } from "../dsl/language";
language assocCalc {
  types {
    i32 = 32;
    str = 0;
  }
  rules {
    program = seq(stmt, eof);
    stmt = choice(
      seq("let", ident, ":", ident, "=", choice(int_lit, str_lit, ident), ";"),
      seq(expr, optional(";"))
    );
    expr = choice(
      prec_right(3, seq(expr, "^", expr)),
      prec_left(1, seq(expr, "+", expr)),
      int_lit,
      ident
    );
  }
}
export function main(): i32 { return 0; }
`;
    const tmpAssoc = path.join(pkgDir, "dist", "tmp_assoc_dsl.ms");
    fs.writeFileSync(tmpAssoc, assocDsl);
    run("node", [runWasm, "dist/msx.wasm", "dist/tmp_assoc_dsl.ms", "-o", "dist/tmp_assoc_dsl.wasm"]);
    const wasmBytes = fs.readFileSync(path.join(pkgDir, "dist/tmp_assoc_dsl.wasm"));
    let outJson = "";
    let errText = "";
    let mem = null;
    const dec = new TextDecoder();
    const { instance: ci } = await WebAssembly.instantiate(wasmBytes, {
      env: {
        host_print(p, l) { outJson += dec.decode(new Uint8Array(mem.buffer, p, l)); },
        host_eprint(p, l) { errText += dec.decode(new Uint8Array(mem.buffer, p, l)); },
        host_read_file() { return -1; },
        host_write_file() { return 0; },
        host_arg_count() { return 0; },
        host_arg_get() { return 0; },
        host_exit() {},
        host_list_dir() { return 0; },
        host_exec() { return -1; },
      },
    });
    mem = ci.exports.memory;
    const symPtr = ci.exports.__ms_sym_ptr();
    const symCount = ci.exports.__ms_sym_count();

    const powSrc = Buffer.from("2 ^ 3 ^ 4;", "utf8");
    const b1 = ci.exports.language_allocBuf(powSrc.length + 1);
    new Uint8Array(mem.buffer).set(powSrc, b1);
    ci.exports.language_compileToGlr(symPtr, symCount, b1, powSrc.length, 0);
    const powRes = JSON.parse(outJson);
    assert.equal(powRes.conflicts.length, 0, `expected 0 conflicts with prec_right, got ${JSON.stringify(powRes.conflicts)}`);
    assert.equal(powRes.parseErrors.length, 0);
    const topPow = powRes.cst.children[0].children[0];
    assert.equal(topPow.children[0].children[0].text, "2");
    assert.equal(topPow.children[1].text, "^");
    assert.equal(topPow.children[2].children[1].text, "^", "expected right-associative grouping 2 ^ (3 ^ 4)");

    outJson = "";
    errText = "";
    const idMismatchSrc = Buffer.from("let a: i32 = 1; let b: str = a;", "utf8");
    const b2 = ci.exports.language_allocBuf(idMismatchSrc.length + 1);
    new Uint8Array(mem.buffer).set(idMismatchSrc, b2);
    ci.exports.language_emitSemanticLsp(symPtr, symCount, b2, idMismatchSrc.length, 0);
    const idSem = JSON.parse(outJson);
    assert.equal(idSem.diagnostics.length, 1, `expected 1 ident->ident mismatch diagnostic, got ${outJson}`);
    assert.equal(idSem.diagnostics[0].line, 1);
    assert.equal(idSem.diagnostics[0].message, "Type mismatch");

    const cliA = path.join(pkgDir, "dist", "tmp_cli_diff_a.ms");
    const cliB = path.join(pkgDir, "dist", "tmp_cli_diff_b.ms");
    fs.writeFileSync(cliA, "function f(): i32 { return 1; }\n");
    fs.writeFileSync(cliB, "function f(): i32 { return 2; }\n");
    const cliDiff = JSON.parse(run("node", ["host/ms.mjs", "diff", "dist/tmp_cli_diff_a.ms", "dist/tmp_cli_diff_b.ms"]));
    assert.equal(cliDiff.equal, false);
    assert.ok(cliDiff.modified >= 1);
    fs.unlinkSync(cliA);
    fs.unlinkSync(cliB);
    fs.unlinkSync(tmpAssoc);
    fs.unlinkSync(path.join(pkgDir, "dist", "tmp_assoc_dsl.wasm"));
    console.log("   OK: prec_right(2^(3^4)), ident->ident Type mismatch, & msx diff CLI verified");
  }
  }

  if (shouldRun(64)) {
  console.log("64. Testing dual-BO GPU kernel dispatch (--kernel dist/loop.xe) & shared PE32+ UEFI header...");
  {
    const dispOut = run("dist/xe-dispatch", ["--kernel", "dist/loop.xe"]).trim();
    const disp = JSON.parse(dispOut);
    assert.ok(disp.kernelBytes > 0, `expected kernelBytes > 0, got ${dispOut}`);
    if (!disp.skipped) {
      assert.equal(disp.execStatus, 0);
      assert.equal(disp.waitStatus, 0);
      assert.ok(disp.kernelBoHandle > 0, `expected kernelBoHandle > 0, got ${dispOut}`);
    }
    const efi = fs.readFileSync(path.join(pkgDir, "dist/BOOTX64.EFI"));
    const peOff = efi.readUInt32LE(60);
    assert.equal(efi.readUInt16LE(peOff + 4), 0x8664);
    assert.equal(efi.readUInt16LE(peOff + 24), 0x020b);
    assert.equal(efi.readUInt16LE(peOff + 24 + 68), 10);
    console.log(`   OK: dual-BO dispatch (${dispOut}) & BOOTX64.EFI PE32+ verified`);
  }
  }

  if (shouldRun(65)) {
  console.log("65. Testing zero-cascade parser recovery in msx-lsp on stray token before `{`...");
  {
    const errFile = path.join(pkgDir, "dist", "tmp_fib_err.ms");
    const errSrc = [
      "// ModelScript Browser IDE",
      "function fib(n: i32): i32 error {",
      "  if (n <= 1) return n;",
      "  return fib(n - 1) + fib(n - 2);",
      "}",
      "",
      "export function main(): i32 {",
      "  let ans: i32 = fib(10);",
      "  return ans;",
      "}",
      "",
    ].join("\n");
    fs.writeFileSync(errFile, errSrc);
    const lspRes = spawnSync("node", [runWasm, "dist/msx-lsp.wasm", "dist/tmp_fib_err.ms"], {
      cwd: pkgDir,
      encoding: "utf8",
    });
    const errLines = lspRes.stderr.split("\n").filter((l) => l.includes("error:"));
    assert.equal(errLines.length, 1, `expected exactly 1 non-cascading error, got:\n${lspRes.stderr}`);
    assert.ok(errLines[0].includes("2:27-2:32: error: Unexpected 'error'"), `unexpected diagnostic: ${errLines[0]}`);
    const parsed = JSON.parse(lspRes.stdout);
    const symNames = (parsed.symbols || []).map((s) => s.name);
    assert.ok(symNames.includes("fib") && symNames.includes("main"), `expected fib & main symbols, got ${JSON.stringify(symNames)}`);

    const missingRetSrc = [
      "// ModelScript Browser IDE",
      "function fib(n: i32): {",
      "  if (n <= 1) return n;",
      "  return fib(n - 1) + fib(n - 2);",
      "}",
      "",
      "export function main(): i32 {",
      "  let ans: i32 = fib(10);",
      "  return ans;",
      "}",
      "",
    ].join("\n");
    fs.writeFileSync(errFile, missingRetSrc);
    const lspMissing = spawnSync("node", [runWasm, "dist/msx-lsp.wasm", "dist/tmp_fib_err.ms"], {
      cwd: pkgDir,
      encoding: "utf8",
    });
    const mErrs = lspMissing.stderr.split("\n").filter((l) => l.includes("error:"));
    assert.equal(mErrs.length, 1, `expected 1 non-cascading error on missing return type, got:\n${lspMissing.stderr}`);
    assert.ok(mErrs[0].includes("2:23-2:24: error: Unexpected '{'"), `unexpected diagnostic: ${mErrs[0]}`);
    const mParsed = JSON.parse(lspMissing.stdout);
    const mSyms = (mParsed.symbols || []).map((s) => s.name);
    assert.ok(mSyms.includes("fib") && mSyms.includes("main"), `expected fib & main symbols on missing return type, got ${JSON.stringify(mSyms)}`);

    const missingParenSrc = [
      "// ModelScript Browser IDE",
      "function fib(n: i32): i32 {",
      "  if (n <= 1 return n;",
      "  return fib(n - 1) + fib(n - 2);",
      "}",
      "",
      "export function main(): i32 {",
      "  let ans: i32 = fib(10);",
      "  return ans;",
      "}",
      "",
    ].join("\n");
    fs.writeFileSync(errFile, missingParenSrc);
    const lspParen = spawnSync("node", [runWasm, "dist/msx-lsp.wasm", "dist/tmp_fib_err.ms"], {
      cwd: pkgDir,
      encoding: "utf8",
    });
    const pErrs = lspParen.stderr.split("\n").filter((l) => l.includes("error:"));
    assert.equal(pErrs.length, 1, `expected 1 non-cascading error on missing ')', got:\n${lspParen.stderr}`);
    const pParsed = JSON.parse(lspParen.stdout);
    const pSyms = (pParsed.symbols || []).map((s) => s.name);
    assert.ok(pSyms.includes("fib") && pSyms.includes("main"), `expected fib & main symbols on missing ')', got ${JSON.stringify(pSyms)}`);

    const unclosedEofSrc = [
      "function fib(n: i32): i32 {",
      "  if (n <= 1) return n;",
      "  return fib(n - 1);",
      "}",
      "export function main(): i32 {",
      "  let ans: i32 = fib(10);",
      "  return ans;",
      "",
    ].join("\n");
    fs.writeFileSync(errFile, unclosedEofSrc);
    const lspEof = spawnSync("node", [runWasm, "dist/msx-lsp.wasm", "dist/tmp_fib_err.ms"], {
      cwd: pkgDir,
      encoding: "utf8",
    });
    const eErrs = lspEof.stderr.split("\n").filter((l) => l.includes("error:"));
    assert.equal(eErrs.length, 1, `expected 1 EOF completion error, got:\n${lspEof.stderr}`);
    const eParsed = JSON.parse(lspEof.stdout);
    const eSyms = (eParsed.symbols || []).map((s) => s.name);
    assert.ok(eSyms.includes("fib") && eSyms.includes("main"), `expected fib & main symbols recovered via EOF completion, got ${JSON.stringify(eSyms)}`);

    fs.unlinkSync(errFile);
    console.log("   OK: msx-lsp cost-ranked recovery (stray token, missing return type, missing ')', unclosed EOF) verified");
  }
  }

  if (shouldRun(66)) {
  console.log("66. Testing AOT GLR table emission (language.emitGlrTables) & single-token deletion GLR recovery...");
  {
    const miniMsDsl = `import { language } from "../dsl/language";
language miniMs {
  rules {
    program = seq(repeat(top_decl), eof);
    top_decl = seq(optional("export"), "fn", ident, "(", optional(param), ")", optional(seq(":", ident)), block);
    param = seq(ident, ":", ident);
    block = seq("{", repeat(stmt), "}");
    stmt = choice(
      seq("if", "(", expr, ")", stmt),
      seq("let", ident, optional(seq(":", ident)), "=", expr, ";"),
      seq("return", expr, ";")
    );
    expr = choice(
      prec_left(2, seq(expr, "*", expr)),
      prec_left(1, seq(expr, "+", expr)),
      prec_left(1, seq(expr, "-", expr)),
      prec_left(0, seq(expr, "<=", expr)),
      seq(ident, "(", optional(expr), ")"),
      ident,
      int_lit
    );
  }
}
export function main(): i32 { return 0; }
`;
    const tmpMini = path.join(pkgDir, "dist", "tmp_mini_ms.ms");
    const tmpAotMs = path.join(pkgDir, "dist", "tmp_aot_glr.ms");
    fs.writeFileSync(tmpMini, miniMsDsl);
    run("node", [runWasm, "dist/msx.wasm", "dist/tmp_mini_ms.ms", "-o", "dist/tmp_mini_ms.wasm"]);
    const wasmBytes = fs.readFileSync(path.join(pkgDir, "dist/tmp_mini_ms.wasm"));
    let mem = null;
    const dec = new TextDecoder();
    const { instance: ci } = await WebAssembly.instantiate(wasmBytes, {
      env: {
        host_print() {},
        host_eprint() {},
        host_read_file() { return -1; },
        host_write_file() { return 0; },
        host_arg_count() { return 0; },
        host_arg_get() { return 0; },
        host_exit() {},
        host_list_dir() { return 0; },
        host_exec() { return -1; },
      },
    });
    mem = ci.exports.memory;
    const outCap = 65536;
    const outPtr = ci.exports.language_allocBuf(outCap);
    const written = ci.exports.language_emitGlrTables(ci.exports.__ms_sym_ptr(), ci.exports.__ms_sym_count(), outPtr, outCap, 0);
    assert.ok(written > 200, `expected AOT GLR .ms source > 200 bytes, got ${written}`);
    const aotCode = dec.decode(new Uint8Array(mem.buffer, outPtr, written));
    fs.writeFileSync(tmpAotMs, aotCode);

    run("node", [runWasm, "dist/msx.wasm", "dist/tmp_aot_glr.ms", "-o", "dist/tmp_aot_glr.wasm"]);
    const aotWasm = fs.readFileSync(path.join(pkgDir, "dist/tmp_aot_glr.wasm"));
    let aMem = null;
    const { instance: ai } = await WebAssembly.instantiate(aotWasm, {
      env: {
        host_print() {},
        host_eprint() {},
        host_read_file() { return -1; },
        host_write_file() { return 0; },
        host_arg_count() { return 0; },
        host_arg_get() { return 0; },
        host_exit() {},
        host_list_dir() { return 0; },
        host_exec() { return -1; },
      },
    });
    aMem = ai.exports.memory;
    const states = ai.exports.GLR_NUM_STATES?.value ?? ai.exports.aotGlrLastArena ? "aot" : "0";

    const okSrc = Buffer.from("fn fib(n: i32): i32 { if (n <= 1) return n; return fib(n - 1); } export fn main(): i32 { let ans: i32 = fib(10); return ans; }", "utf8");
    const p1 = ai.exports.aotGlrAlloc(okSrc.length + 1);
    new Uint8Array(aMem.buffer).set(okSrc, p1);
    const rootOk = ai.exports.parseWithAotGlr(p1, okSrc.length);
    assert.ok(rootOk >= 0, `expected valid AOT GLR parse root >= 0, got ${rootOk}`);
    assert.equal(ai.exports.aotGlrCountErrors(rootOk, 0), 0);

    const errSrc = Buffer.from("fn fib(n: i32): i32 error { if (n <= 1) return n; return fib(n - 1); } export fn main(): i32 { let ans: i32 = fib(10); return ans; }", "utf8");
    const p2 = ai.exports.aotGlrAlloc(errSrc.length + 1);
    new Uint8Array(aMem.buffer).set(errSrc, p2);
    const rootErr = ai.exports.parseWithAotGlr(p2, errSrc.length);
    assert.ok(rootErr >= 0, `expected GLR recovery parse root >= 0, got ${rootErr}`);
    assert.equal(ai.exports.aotGlrCountErrors(rootErr, 0), 1, "expected exactly 1 CST_ERROR after single-token deletion recovery");

    fs.unlinkSync(tmpMini);
    fs.unlinkSync(path.join(pkgDir, "dist", "tmp_mini_ms.wasm"));
    fs.unlinkSync(path.join(pkgDir, "dist", "tmp_aot_glr.wasm"));
    console.log(`   OK: AOT GLR tables (${states} states) & non-cascading single-token GLR recovery (1 CST_ERROR) verified`);
  }
  }

  if (shouldRun(67)) {
  console.log("67. Testing end-to-end AOT GLR -> CstArena -> src/cst-to-ast.ms -> WASM execution (`fib(10) === 55`)...");
  {
    const drvPath = path.join(pkgDir, "dist", "tmp_glr_compile.ms");
    const fibPath = path.join(pkgDir, "dist", "tmp_glr_fib_src.ms");
    fs.writeFileSync(
      drvPath,
      [
        'import { alloc, arenaInit, host_arg_count, host_arg_get, host_read_file, host_write_file } from "../stage0/arena";',
        'import { elaborateProgram } from "../stage0/elaborate";',
        'import { checkProgram } from "../stage0/checker";',
        'import { emitWasmTier1 } from "../src/wasm-emitter";',
        'import { lowerGlrCstToAst } from "../src/cst-to-ast";',
        'import { aotGlrLastArena, parseWithAotGlr } from "../src/generated-glr-table";',
        "",
        "export function main(): i32 {",
        "  arenaInit(32);",
        "  if (host_arg_count() < 2) return 1;",
        "  let inP: usize = alloc(256);",
        "  let inL: i32 = host_arg_get(0, inP, 256);",
        "  let outP: usize = alloc(256);",
        "  let outL: i32 = host_arg_get(1, outP, 256);",
        "  let src: usize = alloc(65536);",
        "  let srcL: i32 = host_read_file(inP, inL, src, 65536);",
        "  if (srcL <= 0) return 2;",
        "  let root: i32 = parseWithAotGlr(src, srcL);",
        "  if (root < 0) return 3;",
        "  let prog: usize = lowerGlrCstToAst(aotGlrLastArena(), root, src);",
        "  elaborateProgram(prog);",
        "  checkProgram(prog);",
        "  let wLenP: usize = alloc(4);",
        "  let wPtr: usize = emitWasmTier1(prog, wLenP);",
        "  host_write_file(outP, outL, wPtr, load<i32>(wLenP));",
        "  return 0;",
        "}",
        "",
      ].join("\n")
    );
    fs.writeFileSync(
      fibPath,
      "function fib(n: i32): i32 {\n  if (n <= 1) return n;\n  return fib(n - 1) + fib(n - 2);\n}\nexport function main(): i32 {\n  let ans: i32 = fib(10);\n  return ans;\n}\n"
    );
    run("node", [runWasm, "dist/msx.wasm", "dist/tmp_glr_compile.ms", "-o", "dist/tmp_glr_compile.wasm"]);
    run("node", [runWasm, "dist/tmp_glr_compile.wasm", "dist/tmp_glr_fib_src.ms", "dist/tmp_glr_fib_out.wasm"]);
    const outMod = await WebAssembly.compile(fs.readFileSync(path.join(pkgDir, "dist/tmp_glr_fib_out.wasm")));
    const outInst = await WebAssembly.instantiate(outMod, {
      env: { host_print() {}, host_eprint() {}, host_read_file() { return -1; }, host_write_file() { return 0; }, host_arg_count() { return 0; }, host_arg_get() { return 0; }, host_exit() {}, host_list_dir() { return 0; }, host_exec() { return -1; } },
    });
    assert.equal(outInst.exports.main(), 55);
    fs.unlinkSync(drvPath);
    fs.unlinkSync(fibPath);
    if (fs.existsSync(path.join(pkgDir, "dist", "tmp_aot_glr.ms"))) fs.unlinkSync(path.join(pkgDir, "dist", "tmp_aot_glr.ms"));
    fs.unlinkSync(path.join(pkgDir, "dist", "tmp_glr_compile.wasm"));
    fs.unlinkSync(path.join(pkgDir, "dist", "tmp_glr_fib_out.wasm"));
    console.log("   OK: AOT GLR -> cst-to-ast.ms -> checkProgram -> emitWasmTier1 -> main() returned 55");
  }
  }

  if (shouldRun(68)) {
  console.log("68. Testing 3-BO Arrow Lake-P GPU writeback (--verify-writeback) & shared x86_64 ELF/PE parity...");
  {
    const wbOut = run("dist/xe-dispatch", ["--kernel", "dist/loop.xe", "--verify-writeback"]).trim();
    const wb = JSON.parse(wbOut);
    assert.ok(wb.kernelBytes > 0, `expected kernelBytes > 0, got ${wbOut}`);
    if (!wb.skipped) {
      assert.equal(wb.execStatus, 0);
      assert.equal(wb.waitStatus, 0);
      assert.equal(wb.readback, "0x1337c0de");
    }
    run("node", ["host/ms.mjs", "tests/sample.ms", "--target=x86_64", "-o", "dist/tmp_x64_shared.elf"]);
    const xelf = fs.readFileSync(path.join(pkgDir, "dist/tmp_x64_shared.elf"));
    assert.equal(xelf.subarray(0, 4).toString("latin1"), "\x7fELF");
    assert.equal(xelf.readUInt32LE(24), 0x401000); // shared emitElf64SingleLoad e_entry
    run("node", ["host/ms.mjs", "tests/sample.ms", "--target=x86_64-win64", "-o", "dist/tmp_x64_shared.exe"]);
    const wpe = fs.readFileSync(path.join(pkgDir, "dist/tmp_x64_shared.exe"));
    const peOff = wpe.readUInt32LE(60);
    assert.equal(wpe.readUInt16LE(peOff + 4), 0x8664);
    assert.equal(wpe.readUInt16LE(peOff + 6), 2);
    fs.unlinkSync(path.join(pkgDir, "dist", "tmp_x64_shared.elf"));
    fs.unlinkSync(path.join(pkgDir, "dist", "tmp_x64_shared.exe"));
    console.log(`   OK: GPU writeback (${wbOut}) & shared x86_64 ELF64/PE64 headers verified`);
  }
  }

  if (shouldRun(69)) {
  console.log("69. Testing full 58-rule modelscript.grammar.ms sparse-hex AOT GLR -> cst-to-ast.ms -> WASM execution...");
  {
    run("node", [runWasm, "dist/msx.wasm", "dsl/modelscript.grammar.ms", "-o", "dist/ms_grammar.wasm"]);
    const gramBytes = fs.readFileSync(path.join(pkgDir, "dist/ms_grammar.wasm"));
    let gMem = null;
    const dec = new TextDecoder();
    const { instance: gi } = await WebAssembly.instantiate(gramBytes, {
      env: { host_print() {}, host_eprint() {}, host_read_file() { return -1; }, host_write_file() { return 0; }, host_arg_count() { return 0; }, host_arg_get() { return 0; }, host_exit() {}, host_list_dir() { return 0; }, host_exec() { return -1; } },
    });
    gMem = gi.exports.memory;
    const cap = 4194304;
    const outPtr = gi.exports.language_allocBuf(cap);
    const written = gi.exports.language_emitGlrTables(gi.exports.__ms_sym_ptr(), gi.exports.__ms_sym_count(), outPtr, cap, 0);
    assert.ok(written > 1000, `expected full grammar AOT GLR .ms > 1000 bytes, got ${written}`);
    const fullGlrMs = path.join(pkgDir, "dist", "tmp_full_ms_glr.ms");
    const fullDrvMs = path.join(pkgDir, "dist", "tmp_full_driver.ms");
    fs.writeFileSync(fullGlrMs, dec.decode(new Uint8Array(gMem.buffer, outPtr, written)));
    fs.writeFileSync(
      fullDrvMs,
      [
        'import { alloc, arenaInit, host_arg_count, host_arg_get, host_read_file, host_write_file } from "../stage0/arena";',
        'import { elaborateProgram } from "../stage0/elaborate";',
        'import { checkProgram } from "../stage0/checker";',
        'import { emitWasmTier1 } from "../src/wasm-emitter";',
        'import { lowerGlrCstToAst } from "../src/cst-to-ast";',
        'import { aotGlrLastArena, aotGlrNumProds, aotGlrNumStates, parseWithAotGlr } from "./tmp_full_ms_glr";',
        "",
        "export function drvNumStates(): i32 { return aotGlrNumStates(); }",
        "export function drvNumProds(): i32 { return aotGlrNumProds(); }",
        "export function main(): i32 {",
        "  arenaInit(32);",
        "  if (host_arg_count() < 2) return 1;",
        "  let inP: usize = alloc(256);",
        "  let inL: i32 = host_arg_get(0, inP, 256);",
        "  let outP: usize = alloc(256);",
        "  let outL: i32 = host_arg_get(1, outP, 256);",
        "  let src: usize = alloc(65536);",
        "  let srcL: i32 = host_read_file(inP, inL, src, 65536);",
        "  if (srcL <= 0) return 2;",
        "  let root: i32 = parseWithAotGlr(src, srcL);",
        "  if (root < 0) return 3;",
        "  let prog: usize = lowerGlrCstToAst(aotGlrLastArena(), root, src);",
        "  elaborateProgram(prog);",
        "  checkProgram(prog);",
        "  let wLenP: usize = alloc(4);",
        "  let wPtr: usize = emitWasmTier1(prog, wLenP);",
        "  host_write_file(outP, outL, wPtr, load<i32>(wLenP));",
        "  return 0;",
        "}",
        "",
      ].join("\n")
    );
    run("node", [runWasm, "dist/msx.wasm", "dist/tmp_full_driver.ms", "-o", "dist/tmp_full_driver.wasm"]);
    const drvMod = await WebAssembly.compile(fs.readFileSync(path.join(pkgDir, "dist/tmp_full_driver.wasm")));
    const drvInst = await WebAssembly.instantiate(drvMod, {
      env: { host_print() {}, host_eprint() {}, host_read_file() { return -1; }, host_write_file() { return 0; }, host_arg_count() { return 0; }, host_arg_get() { return 0; }, host_exit() {}, host_list_dir() { return 0; }, host_exec() { return -1; } },
    });
    const fullStates = drvInst.exports.drvNumStates();
    const fullProds = drvInst.exports.drvNumProds();
    assert.ok(fullStates > 50 && fullProds > 50);

    run("node", [runWasm, "dist/tmp_full_driver.wasm", "tests/sample.ms", "dist/tmp_full_sample.wasm"]);
    const sMod = await WebAssembly.compile(fs.readFileSync(path.join(pkgDir, "dist/tmp_full_sample.wasm")));
    const sInst = await WebAssembly.instantiate(sMod, {
      env: { host_print() {}, host_eprint() {}, host_read_file() { return -1; }, host_write_file() { return 0; }, host_arg_count() { return 0; }, host_arg_get() { return 0; }, host_exit() {}, host_list_dir() { return 0; }, host_exec() { return -1; } },
    });
    assert.equal(sInst.exports.main(), 55);

    run("node", [runWasm, "dist/tmp_full_driver.wasm", "tests/for-test.ms", "dist/tmp_full_for.wasm"]);
    const fMod = await WebAssembly.compile(fs.readFileSync(path.join(pkgDir, "dist/tmp_full_for.wasm")));
    const fInst = await WebAssembly.instantiate(fMod, {
      env: { host_print() {}, host_eprint() {}, host_read_file() { return -1; }, host_write_file() { return 0; }, host_arg_count() { return 0; }, host_arg_get() { return 0; }, host_exit() {}, host_list_dir() { return 0; }, host_exec() { return -1; } },
    });
    assert.equal(fInst.exports.main(), 42);

    fs.unlinkSync(fullGlrMs);
    fs.unlinkSync(fullDrvMs);
    fs.unlinkSync(path.join(pkgDir, "dist", "tmp_full_driver.wasm"));
    fs.unlinkSync(path.join(pkgDir, "dist", "tmp_full_sample.wasm"));
    fs.unlinkSync(path.join(pkgDir, "dist", "tmp_full_for.wasm"));
    console.log(`   OK: full 58-rule grammar AOT GLR (${fullStates} states, ${fullProds} prods, ${written}B .ms) -> WASM sample=55 & for=42`);
  }
  }

  if (shouldRun(70)) {
  console.log("70. Testing isolated i915 GEM context GPU writeback & --only=68 test runner filtering...");
  {
    const ctxOut = run("dist/xe-dispatch", ["--kernel", "dist/loop.xe", "--verify-writeback", "--compute-context"]).trim();
    const ctx = JSON.parse(ctxOut);
    assert.ok(ctx.kernelBytes > 0, `expected kernelBytes > 0, got ${ctxOut}`);
    if (!ctx.skipped) {
      assert.ok(ctx.ctxId > 0, `expected ctxId > 0, got ${ctxOut}`);
      assert.equal(ctx.execStatus, 0);
      assert.equal(ctx.waitStatus, 0);
      assert.equal(ctx.readback, "0x1337c0de");
    }
    if (!isFiltered) {
      const filtOut = execFileSync("node", ["tests/run-tests.mjs", "--only=68"], { cwd: pkgDir, encoding: "utf8" });
      assert.ok(filtOut.includes("68. Testing"), `expected --only=68 output, got:\n${filtOut}`);
      assert.ok(!filtOut.includes("Running 3-stage bootstrap"), "expected --only=68 to skip Stage 1");
    }
    console.log(`   OK: isolated GEM context (${ctxOut}) & --only=68 test filtering verified`);
  }
  }

  if (shouldRun(71)) {
  console.log("71. Testing checked-in src/generated-glr-table.ms parity & src/lsp.ms zero stage0/parser dependency...");
  {
    const lspSrc = fs.readFileSync(path.join(pkgDir, "src/lsp.ms"), "utf8");
    const lspCoreSrc = fs.readFileSync(path.join(pkgDir, "src/lsp-core.ms"), "utf8");
    assert.ok(!lspSrc.includes("../stage0/parser") && !lspCoreSrc.includes("../stage0/parser"), "src/lsp.ms and src/lsp-core.ms must not import stage0/parser");
    assert.ok(lspSrc.includes("./generated-glr-table") && lspSrc.includes("./lsp-core"));
    assert.ok(lspCoreSrc.includes("./cst-to-ast"));
    for (const cutFile of ["src/cli.ms", "src/pipeline.ms"]) {
      const srcText = fs.readFileSync(path.join(pkgDir, cutFile), "utf8");
      assert.ok(!srcText.includes("../stage0/parser"), `${cutFile} must not import stage0/parser`);
      assert.ok(!srcText.includes("../stage0/loader"), `${cutFile} must not import stage0/loader`);
      assert.ok(srcText.includes("./loader") && srcText.includes("loadEntryProgramGlr"), `${cutFile} must use GLR ./loader`);
    }

    const gramBytes = fs.readFileSync(path.join(pkgDir, "dist/ms_grammar.wasm"));
    let gMem = null;
    const dec = new TextDecoder();
    const { instance: gi } = await WebAssembly.instantiate(gramBytes, {
      env: { host_print() {}, host_eprint() {}, host_read_file() { return -1; }, host_write_file() { return 0; }, host_arg_count() { return 0; }, host_arg_get() { return 0; }, host_exit() {}, host_list_dir() { return 0; }, host_exec() { return -1; } },
    });
    gMem = gi.exports.memory;
    const cap = 4194304;
    const outPtr = gi.exports.language_allocBuf(cap);
    const written = gi.exports.language_emitGlrTables(gi.exports.__ms_sym_ptr(), gi.exports.__ms_sym_count(), outPtr, cap, 0);
    const regen = dec.decode(new Uint8Array(gMem.buffer, outPtr, written));
    const checkedIn = fs.readFileSync(path.join(pkgDir, "src/generated-glr-table.ms"), "utf8");
    assert.equal(regen, checkedIn, "src/generated-glr-table.ms must match language.emitGlrTables output byte-for-byte");
    console.log(`   OK: src/generated-glr-table.ms (${written}B) byte-for-byte parity & lsp.ms GLR cutover verified`);
  }
  }

  if (shouldRun(72)) {
  console.log("72. Testing Arrow Lake-P --compute-walker (STATE_BASE_ADDRESS + isolated GEM context)...");
  {
    const cwOut = run("dist/xe-dispatch", ["--kernel", "dist/loop.xe", "--compute-walker"]).trim();
    const cw = JSON.parse(cwOut);
    assert.ok(cw.kernelBytes > 0, `expected kernelBytes > 0, got ${cwOut}`);
    if (!cw.skipped) {
      assert.ok(cw.ctxId > 0, `expected ctxId > 0, got ${cwOut}`);
      assert.equal(cw.stateBaseAddr, "0x08000000");
      assert.equal(cw.execStatus, 0);
      assert.equal(cw.waitStatus, 0);
      assert.equal(cw.readback, "0x1337c0de");
    }
    console.log(`   OK: --compute-walker (${cwOut}) verified`);
  }
  }

  if (shouldRun(73)) {
  console.log("73. Testing GLR-backed multi-file src/loader.ms on import-test, switch-test, & ir-test...");
  {
    const ldrCli = path.join(pkgDir, "dist", "tmp_glr_loader_cli.ms");
    fs.writeFileSync(
      ldrCli,
      [
        'import { alloc, arenaInit, host_arg_count, host_arg_get, host_write_file } from "../stage0/arena";',
        'import { elaborateProgram } from "../stage0/elaborate";',
        'import { checkProgram } from "../stage0/checker";',
        'import { emitWasmTier1 } from "../src/wasm-emitter";',
        'import { loadEntryProgramGlr } from "../src/loader";',
        "",
        "export function main(): i32 {",
        "  arenaInit(32);",
        "  if (host_arg_count() < 2) return 1;",
        "  let inP: usize = alloc(256);",
        "  let inL: i32 = host_arg_get(0, inP, 256);",
        "  let outP: usize = alloc(256);",
        "  let outL: i32 = host_arg_get(1, outP, 256);",
        "  let prog: usize = loadEntryProgramGlr(inP, inL);",
        "  elaborateProgram(prog);",
        "  checkProgram(prog);",
        "  let wLenP: usize = alloc(4);",
        "  let wPtr: usize = emitWasmTier1(prog, wLenP);",
        "  host_write_file(outP, outL, wPtr, load<i32>(wLenP));",
        "  return 0;",
        "}",
        "",
      ].join("\n")
    );
    run("node", [runWasm, "dist/msx.wasm", "dist/tmp_glr_loader_cli.ms", "-o", "dist/tmp_glr_loader_cli.wasm"]);
    const swTmp = path.join(pkgDir, "dist", "tmp_glr_switch.ms");
    fs.writeFileSync(
      swTmp,
      [
        "function evalSwitch(x: i32): i32 {",
        "  let out: i32 = 0;",
        "  switch (x) {",
        "    case 1: out = 10;",
        "    case 2: out = 20;",
        "    default: out = 5;",
        "  }",
        "  return out;",
        "}",
        "export function main(): i32 { return evalSwitch(1) + evalSwitch(2) + evalSwitch(99); }",
        "",
      ].join("\n")
    );
    const cases = [
      ["tests/import-test.ms", 42],
      ["dist/tmp_glr_switch.ms", 35],
      ["tests/ir-test.ms", 48],
    ];
    for (const [srcFile, expected] of cases) {
      run("node", [runWasm, "dist/tmp_glr_loader_cli.wasm", srcFile, "dist/tmp_glr_case.wasm"]);
      const m = await WebAssembly.compile(fs.readFileSync(path.join(pkgDir, "dist/tmp_glr_case.wasm")));
      const inst = await WebAssembly.instantiate(m, {
        env: { host_print() {}, host_eprint() {}, host_read_file() { return -1; }, host_write_file() { return 0; }, host_arg_count() { return 0; }, host_arg_get() { return 0; }, host_exit() {}, host_list_dir() { return 0; }, host_exec() { return -1; } },
      });
      assert.equal(inst.exports.main(), expected, `expected ${srcFile} -> ${expected}`);
    }
    fs.unlinkSync(swTmp);
    fs.unlinkSync(ldrCli);
    fs.unlinkSync(path.join(pkgDir, "dist", "tmp_glr_loader_cli.wasm"));
    fs.unlinkSync(path.join(pkgDir, "dist", "tmp_glr_case.wasm"));
    console.log("   OK: src/loader.ms GLR pipeline passed import-test (42), switch-test (35), & ir-test (48)");
  }
  }

  if (shouldRun(74)) {
  console.log("74. Testing Arrow Lake-P --compute-walker with CFE_STATE + STATE_BASE_ADDRESS (112B batch)...");
  {
    const cwOut = run("dist/xe-dispatch", ["--kernel", "dist/loop.xe", "--compute-walker"]).trim();
    const cw = JSON.parse(cwOut);
    assert.ok(cw.kernelBytes > 0, `expected kernelBytes > 0, got ${cwOut}`);
    if (!cw.skipped) {
      assert.ok(cw.ctxId > 0, `expected ctxId > 0, got ${cwOut}`);
      assert.equal(cw.cfeState, true);
      assert.equal(cw.stateBaseAddr, "0x08000000");
      assert.equal(cw.submittedBytes, 112);
      assert.equal(cw.execStatus, 0);
      assert.equal(cw.waitStatus, 0);
      assert.equal(cw.readback, "0x1337c0de");
    }
    console.log(`   OK: --compute-walker CFE_STATE (${cwOut}) verified`);
  }
  }

  if (shouldRun(75)) {
  console.log("75. Testing GLR-backed src/loader.ms on meta/entity/sym/DAE (entity-test, sym-test, rc-circuit)...");
  {
    const ldrCli = path.join(pkgDir, "dist", "tmp_glr_sym_cli.ms");
    fs.writeFileSync(
      ldrCli,
      [
        'import { alloc, arenaInit, host_arg_count, host_arg_get, host_write_file } from "../stage0/arena";',
        'import { elaborateProgram } from "../stage0/elaborate";',
        'import { checkProgram } from "../stage0/checker";',
        'import { emitWasmTier1 } from "../src/wasm-emitter";',
        'import { loadEntryProgramGlr } from "../src/loader";',
        "",
        "export function main(): i32 {",
        "  arenaInit(32);",
        "  if (host_arg_count() < 2) return 1;",
        "  let inP: usize = alloc(256);",
        "  let inL: i32 = host_arg_get(0, inP, 256);",
        "  let outP: usize = alloc(256);",
        "  let outL: i32 = host_arg_get(1, outP, 256);",
        "  let prog: usize = loadEntryProgramGlr(inP, inL);",
        "  elaborateProgram(prog);",
        "  checkProgram(prog);",
        "  let wLenP: usize = alloc(4);",
        "  let wPtr: usize = emitWasmTier1(prog, wLenP);",
        "  host_write_file(outP, outL, wPtr, load<i32>(wLenP));",
        "  return 0;",
        "}",
        "",
      ].join("\n")
    );
    run("node", [runWasm, "dist/msx.wasm", "dist/tmp_glr_sym_cli.ms", "-o", "dist/tmp_glr_sym_cli.wasm"]);

    const noopEnv = {
      env: { host_print() {}, host_eprint() {}, host_read_file() { return -1; }, host_write_file() { return 0; }, host_arg_count() { return 0; }, host_arg_get() { return 0; }, host_exit() {}, host_list_dir() { return 0; }, host_exec() { return -1; } },
    };

    run("node", [runWasm, "dist/tmp_glr_sym_cli.wasm", "tests/entity-test.ms", "dist/tmp_glr_ent.wasm"]);
    const entInst = await WebAssembly.instantiate(await WebAssembly.compile(fs.readFileSync(path.join(pkgDir, "dist/tmp_glr_ent.wasm"))), noopEnv);
    assert.equal(entInst.exports.main(), 0);

    run("node", [runWasm, "dist/tmp_glr_sym_cli.wasm", "tests/sym-test.ms", "dist/tmp_glr_sym.wasm"]);
    const symInst = await WebAssembly.instantiate(await WebAssembly.compile(fs.readFileSync(path.join(pkgDir, "dist/tmp_glr_sym.wasm"))), noopEnv);
    assert.ok(symInst.exports.__ms_sym_count() >= 5, "Expected >= 5 symbolic blocks via GLR loader");

    run("node", [runWasm, "dist/tmp_glr_sym_cli.wasm", "tests/domains/rc-circuit.ms", "dist/tmp_glr_rc.wasm"]);
    const rcDae = await lowerWasmToDae(path.join(pkgDir, "dist/tmp_glr_rc.wasm"), "RCCircuit", { V_in: 5.0, R: 1000.0, C: 0.001 });
    assert.equal(rcDae.getEqCount(), 3, "Expected 3 DAE equations for GLR-compiled RCCircuit");

    fs.unlinkSync(ldrCli);
    fs.unlinkSync(path.join(pkgDir, "dist", "tmp_glr_sym_cli.wasm"));
    fs.unlinkSync(path.join(pkgDir, "dist", "tmp_glr_ent.wasm"));
    fs.unlinkSync(path.join(pkgDir, "dist", "tmp_glr_sym.wasm"));
    fs.unlinkSync(path.join(pkgDir, "dist", "tmp_glr_rc.wasm"));
    console.log("   OK: src/loader.ms GLR pipeline verified entity-test, sym-test, & rc-circuit DAE");
  }
  }

  if (shouldRun(76)) {
  console.log("76. Testing Arrow Lake-P IDD/Dynamic State BO + modularized --only=2 suite filtering...");
  {
    const cwOut = run("dist/xe-dispatch", ["--kernel", "dist/loop.xe", "--compute-walker"]).trim();
    const cw = JSON.parse(cwOut);
    assert.ok(cw.kernelBytes > 0, `expected kernelBytes > 0, got ${cwOut}`);
    if (!cw.skipped) {
      assert.equal(cw.dynamicStateBaseAddr, "0x09000000");
      assert.ok(cw.stateBoHandle > 0, `expected stateBoHandle > 0, got ${cwOut}`);
      assert.equal(cw.iddReady, true);
      assert.equal(cw.execStatus, 0);
      assert.equal(cw.waitStatus, 0);
      assert.equal(cw.readback, "0x1337c0de");
    }
    if (!isFiltered) {
      const only2Out = execFileSync("node", ["tests/run-tests.mjs", "--only=2"], { cwd: pkgDir, encoding: "utf8" });
      assert.ok(only2Out.includes("2. Testing tests/sample.ms"), `expected --only=2 Stage 2 output, got:\n${only2Out}`);
      assert.ok(!only2Out.includes("Running 3-stage bootstrap"), "expected --only=2 to skip Stage 1");
    }
    console.log(`   OK: IDD Dynamic State BO (${cwOut}) & --only=2 suite filtering verified`);
  }
  }

  if (shouldRun(77)) {
  console.log("77. Testing live QEMU RV32 (firmware.elf) & AArch64 (kernel8.img) UART + SPIR-V validation...");
  {
    execFileSync("spirv-val", [path.join(pkgDir, "dist/out.spv")], { encoding: "utf8" });
    execFileSync("spirv-val", [path.join(pkgDir, "dist/loop.spv")], { encoding: "utf8" });

    if (spawnSync("which", ["qemu-system-riscv32"], { encoding: "utf8" }).status === 0) {
      const rvLog = path.join(pkgDir, "dist", "tmp_rv32_uart.txt");
      if (fs.existsSync(rvLog)) fs.unlinkSync(rvLog);
      spawnSync(
        "timeout",
        ["2", "qemu-system-riscv32", "-M", "virt", "-bios", "none", "-kernel", "dist/firmware.elf", "-display", "none", "-serial", `file:${rvLog}`],
        { cwd: pkgDir, encoding: "utf8" }
      );
      const rvOut = fs.existsSync(rvLog) ? fs.readFileSync(rvLog, "utf8") : "";
      if (fs.existsSync(rvLog)) fs.unlinkSync(rvLog);
      assert.ok(rvOut.includes("RV32 MCU Ready!"), `Expected RV32 UART banner from QEMU, got: ${JSON.stringify(rvOut)}`);
    }

    if (spawnSync("which", ["qemu-system-aarch64"], { encoding: "utf8" }).status === 0) {
      const a64Log = path.join(pkgDir, "dist", "tmp_a64_uart.txt");
      if (fs.existsSync(a64Log)) fs.unlinkSync(a64Log);
      spawnSync(
        "timeout",
        ["2", "qemu-system-aarch64", "-M", "raspi3b", "-kernel", "dist/kernel8.img", "-display", "none", "-serial", `file:${a64Log}`],
        { cwd: pkgDir, encoding: "utf8" }
      );
      const a64Out = fs.existsSync(a64Log) ? fs.readFileSync(a64Log, "utf8") : "";
      if (fs.existsSync(a64Log)) fs.unlinkSync(a64Log);
      assert.ok(a64Out.includes("Pi AArch64 Ready!"), `Expected AArch64 UART banner from QEMU, got: ${JSON.stringify(a64Out)}`);
    }

    console.log("   OK: spirv-val (out.spv + loop.spv) & live QEMU RV32 + AArch64 UART banners verified");
  }
  }

  if (shouldRun(78)) {
  console.log("78. Testing GLR CLI syntax diagnostics, Xe --eu-exec batch packet, & msx dev server E2E...");
  {
    const badCliSrc = path.join(pkgDir, "dist", "tmp_cli_syntax_err.ms");
    fs.writeFileSync(badCliSrc, "function broken(a: i32): i32 error {\n  return a;\n}\n");
    const badRes = spawnSync("node", [runWasm, "dist/msx.wasm", "dist/tmp_cli_syntax_err.ms", "-o", "dist/tmp_cli_syntax_err.wasm"], {
      cwd: pkgDir,
      encoding: "utf8",
    });
    fs.unlinkSync(badCliSrc);
    assert.notEqual(badRes.status, 0, "Expected non-zero exit on syntax error");
    assert.ok(
      badRes.stderr.includes("tmp_cli_syntax_err.ms:1:") && badRes.stderr.includes(": error: unexpected 'error'"),
      `Expected file:line:col GLR syntax diagnostic on stderr, got: ${JSON.stringify(badRes.stderr)}`
    );

    const dumpOut = run("dist/xe-dispatch", ["--kernel", "dist/loop.xe", "--eu-exec", "--dump-batch"]).trim();
    const dumpJson = JSON.parse(dumpOut);
    assert.equal(dumpJson.dryRun, true);
    assert.equal(dumpJson.euExec, true);
    assert.equal(dumpJson.submittedBytes, 276);
    assert.equal(dumpJson.hasComputeWalker, true);
    assert.equal(dumpJson.walkerOpcode, "0x70070027");
    assert.equal(dumpJson.kernelBytes, 240);

    const port = 4199;
    const srv = spawn("node", ["host/dev-server.mjs", `--port=${port}`], { cwd: pkgDir, stdio: "ignore" });
    try {
      let pkgFiles = null;
      for (let attempt = 0; attempt < 30; attempt++) {
        try {
          const r = await fetch(`http://127.0.0.1:${port}/api/pkg-files`);
          if (r.ok) {
            pkgFiles = await r.json();
            break;
          }
        } catch {}
        await new Promise((res) => setTimeout(res, 100));
      }
      assert.ok(Array.isArray(pkgFiles) && pkgFiles.includes("src/main.ms"), "Expected dev-server /api/pkg-files to list src/main.ms");

      const endpoints = ["/", "/lsp-worker.js", "/pkg/src/main.ms"];
      for (const ep of endpoints) {
        const resp = await fetch(`http://127.0.0.1:${port}${ep}`);
        assert.equal(resp.status, 200, `Expected HTTP 200 for ${ep}`);
        const text = await resp.text();
        assert.ok(text.length > 0, `Expected non-empty response for ${ep}`);
      }
      for (const wasmEp of ["/dist/msx.wasm", "/dist/msx-lsp.wasm"]) {
        const resp = await fetch(`http://127.0.0.1:${port}${wasmEp}`);
        assert.equal(resp.status, 200, `Expected HTTP 200 for ${wasmEp}`);
        const bytes = new Uint8Array(await resp.arrayBuffer());
        assert.equal(bytes[0], 0x00);
        assert.equal(bytes[1], 0x61);
        assert.equal(bytes[2], 0x73);
        assert.equal(bytes[3], 0x6d);
      }
    } finally {
      srv.kill("SIGTERM");
    }

    console.log("   OK: GLR CLI diagnostics, Xe COMPUTE_WALKER (276B, 0x70070027), & msx dev E2E verified");
  }
  }

  if (shouldRun(79)) {
  console.log("79. Testing live Intel Arrow Lake-P GPU compute execution (Vulkan SPIR-V + i915 CCS0)...");
  {
    const vkBin = path.join(pkgDir, "dist", "vk-compute");
    if (!fs.existsSync(vkBin)) {
      execFileSync("cc", ["-O2", "-Wall", "-o", vkBin, path.join(pkgDir, "host/vk-compute.c"), "-ldl"], { cwd: pkgDir });
    }
    const r1 = JSON.parse(run("dist/vk-compute", ["dist/out.spv"]).trim());
    const r2 = JSON.parse(run("dist/vk-compute", ["dist/loop.spv"]).trim());
    if (!r1.skipped) assert.equal(r1.result, 55, `Expected Arrow Lake-P SPIR-V sample.ms === 55, got ${JSON.stringify(r1)}`);
    if (!r2.skipped) assert.equal(r2.result, 42, `Expected Arrow Lake-P SPIR-V for-test.ms === 42, got ${JSON.stringify(r2)}`);

    const ccsOut = run("dist/xe-dispatch", ["--kernel", "dist/loop.xe", "--compute-walker", "--ccs"]).trim();
    const ccs = JSON.parse(ccsOut);
    if (!ccs.skipped) {
      assert.equal(ccs.execStatus, 0);
      assert.equal(ccs.waitStatus, 0);
      assert.equal(ccs.readback, "0x1337c0de");
      assert.equal(ccs.engineClass, 4);
      assert.equal(ccs.engineName, "CCS0");
    }
    console.log(`   OK: live GPU SPIR-V (out=${r1.result ?? "skip"}, loop=${r2.result ?? "skip"}, ${r1.deviceName || "skip"}) & i915 ${ccs.engineName || "skip"} verified`);
  }
  }

  if (shouldRun(80)) {
  console.log("80. Testing msx dev headless Chromium Playwright DOM (WASM LSP Worker + Execution + DSL Playground)...");
  {
    const port = 4198;
    const srv = spawn("node", ["host/dev-server.mjs", `--port=${port}`], { cwd: pkgDir, stdio: "ignore" });
    let browser = null;
    try {
      for (let attempt = 0; attempt < 30; attempt++) {
        try {
          const r = await fetch(`http://127.0.0.1:${port}/api/pkg-files`);
          if (r.ok) break;
        } catch {}
        await new Promise((res) => setTimeout(res, 100));
      }
      const { chromium } = await import("playwright");
      const execPath = fs.existsSync("/usr/bin/chromium") ? "/usr/bin/chromium" : undefined;
      browser = await chromium.launch({ headless: true, ...(execPath ? { executablePath: execPath } : {}) });
      const page = await browser.newPage();
      await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: "domcontentloaded" });

      await page.waitForFunction(() => {
        const el = document.getElementById("sym-list");
        return el && el.textContent.includes("fib") && el.textContent.includes("main");
      }, { timeout: 15000 });

      await page.click("#run-btn");
      await page.waitForFunction(() => {
        const el = document.getElementById("run-output");
        return el && el.textContent.includes("55");
      }, { timeout: 15000 });

      await page.click('[data-tab="dsl"]');
      await page.waitForFunction(() => {
        const c = document.getElementById("dsl-compile-status")?.textContent || "";
        const p = document.getElementById("dsl-parse-status")?.textContent || "";
        return c.includes("Compiled (") && c.includes("TBLB") && p.includes("Parsed OK");
      }, { timeout: 20000 });

      console.log("   OK: headless Chromium verified WASM LSP symbols, main()->55 execution, & DSL Playground compilation");
    } finally {
      if (browser) await browser.close();
      srv.kill("SIGTERM");
    }
  }
  }

  if (shouldRun(140)) {
  console.log("140. Testing @kernel(32) + thread_id_x() + workgroup_barrier() across WGSL, SPIR-V, AMDGPU, & Intel Xe...");
  {
    const kernSrc = `
@kernel(32)
export function vec_kernel(): void {
  let tid: i32 = thread_id_x();
  let p: usize = 0 as usize;
  atomicAdd<i32>(p, tid, 3);
  fence(3);
  workgroup_barrier();
}
`;
    const kernPath = path.join(pkgDir, "dist/tmp_kernel.ms");
    const wgslPath = path.join(pkgDir, "dist/tmp_kernel.wgsl");
    const spvPath = path.join(pkgDir, "dist/tmp_kernel.spv");
    const amdPath = path.join(pkgDir, "dist/tmp_kernel.hsaco");
    const xePath = path.join(pkgDir, "dist/tmp_kernel.xe");
    fs.writeFileSync(kernPath, kernSrc);
    try {
      run("node", [runWasm, "dist/msx.wasm", "backends/wgsl/wgsl.ms", "-o", "dist/arch_wgsl.wasm"]);
      run("node", [runWasm, "dist/arch_wgsl.wasm", "dist/tmp_kernel.ms", "-o", "dist/tmp_kernel.wgsl"]);
      const wgslOut = fs.readFileSync(wgslPath, "utf8");
      assert.ok(wgslOut.includes("@compute @workgroup_size(32)"), `expected @workgroup_size(32) in WGSL:\n${wgslOut}`);
      assert.ok(wgslOut.includes("workgroupBarrier()"), `expected workgroupBarrier() in WGSL:\n${wgslOut}`);
      assert.ok(wgslOut.includes("atomicAdd("), `expected atomicAdd in WGSL:\n${wgslOut}`);

      run("node", [runWasm, "dist/msx.wasm", "backends/spirv/spirv.ms", "-o", "dist/arch_spirv.wasm"]);
      run("node", [runWasm, "dist/arch_spirv.wasm", "dist/tmp_kernel.ms", "-o", "dist/tmp_kernel.spv"]);
      const spv = fs.readFileSync(spvPath);
      assert.equal(spv.readUInt32LE(0), 0x07230203);
      const which = spawnSync("which", ["spirv-val"], { encoding: "utf8" });
      let spvMsg = "magic=0x07230203";
      if (which.status === 0) {
        execFileSync("spirv-val", [spvPath], { encoding: "utf8" });
        spvMsg = "spirv-val OK";
      }

      run("node", [runWasm, "dist/msx.wasm", "backends/amdgpu/amdgpu.ms", "-o", "dist/arch_amdgpu.wasm"]);
      run("node", [runWasm, "dist/arch_amdgpu.wasm", "dist/tmp_kernel.ms", "-o", "dist/tmp_kernel.hsaco"]);
      const amd = fs.readFileSync(amdPath);
      assert.equal(amd.subarray(0, 4).toString("latin1"), "\x7fELF");
      assert.equal(amd.readUInt16LE(18), 224);

      run("node", [runWasm, "dist/msx.wasm", "backends/intel_xe/intel_xe.ms", "-o", "dist/arch_intel_xe.wasm"]);
      run("node", [runWasm, "dist/arch_intel_xe.wasm", "dist/tmp_kernel.ms", "-o", "dist/tmp_kernel.xe"]);
      const probe = JSON.parse(execFileSync("node", ["host/xe-probe.mjs", "dist/tmp_kernel.xe"], { cwd: pkgDir, encoding: "utf8" }));
      assert.ok(probe.pipelineSelectCompute && probe.eotTerminated, `expected valid Xe batchbuffer: ${JSON.stringify(probe)}`);

      console.log(`   OK: @kernel(32) verified on WGSL, SPIR-V (${spvMsg}), AMDGPU ELF64, & Intel Xe`);
    } finally {
      for (const f of [kernPath, wgslPath, spvPath, amdPath, xePath]) {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      }
    }
  }
  }

  if (shouldRun(146)) {
  console.log("146. Testing GPU workgroup shared memory, typed @kernel ptr<T> bindings, & batched DAE GPU kernel...");
  {
    const wgSrc = `
@kernel(32)
export function wg_tile(out: ptr<f32>, inp: ptr<f32>, idxBuf: ptr<i32>): void {
  let lid: i32 = local_id_x();
  let gid: i32 = thread_id_x();
  let v: f32 = inp[gid];
  workgroupStoreF32(lid, v + 1.0);
  workgroup_barrier();
  let cached: f32 = workgroupLoadF32(lid);
  out[gid] = cached * 2.0;
  idxBuf[gid] = gid;
}
`;
    const msPath = path.join(pkgDir, "dist/tmp_wg145.ms");
    const wgslPath = path.join(pkgDir, "dist/tmp_wg145.wgsl");
    const spvPath = path.join(pkgDir, "dist/tmp_wg145.spv");
    const amdPath = path.join(pkgDir, "dist/tmp_wg145.hsaco");
    const xePath = path.join(pkgDir, "dist/tmp_wg145.xe");
    const daeGenMs = path.join(pkgDir, "dist/tmp_dae_gen145.ms");
    const daeGenWasm = path.join(pkgDir, "dist/tmp_dae_gen145.wasm");
    const daeKernMs = path.join(pkgDir, "dist/tmp_dae_kern145.ms");
    const daeWgsl = path.join(pkgDir, "dist/tmp_dae_kern145.wgsl");
    const daeSpv = path.join(pkgDir, "dist/tmp_dae_kern145.spv");
    fs.writeFileSync(msPath, wgSrc);
    try {
      run("node", [runWasm, "dist/msx.wasm", "backends/wgsl/wgsl.ms", "-o", "dist/arch_wgsl.wasm"]);
      run("node", [runWasm, "dist/arch_wgsl.wasm", "dist/tmp_wg145.ms", "-o", "dist/tmp_wg145.wgsl"]);
      const wgslText = fs.readFileSync(wgslPath, "utf8");
      assert.ok(wgslText.includes("var<workgroup> _ms_wg: array<f32, 256>;"), `missing _ms_wg in WGSL:\n${wgslText}`);
      assert.ok(wgslText.includes("var<storage, read_write> out: array<f32>;"), `missing typed ptr<f32> binding 'out':\n${wgslText}`);
      assert.ok(wgslText.includes("var<storage, read_write> inp: array<f32>;"), `missing typed ptr<f32> binding 'inp':\n${wgslText}`);
      assert.ok(wgslText.includes("var<storage, read_write> idxBuf: array<i32>;"), `missing typed ptr<i32> binding 'idxBuf':\n${wgslText}`);
      assert.ok(wgslText.includes("workgroupBarrier()"), `missing workgroupBarrier in WGSL:\n${wgslText}`);

      run("node", [runWasm, "dist/msx.wasm", "backends/spirv/spirv.ms", "-o", "dist/arch_spirv.wasm"]);
      run("node", [runWasm, "dist/arch_spirv.wasm", "dist/tmp_wg145.ms", "-o", "dist/tmp_wg145.spv"]);
      const spv = fs.readFileSync(spvPath);
      assert.equal(spv.readUInt32LE(0), 0x07230203);
      const which = spawnSync("which", ["spirv-val"], { encoding: "utf8" });
      let spvMsg = "magic=0x07230203";
      if (which.status === 0) {
        execFileSync("spirv-val", [spvPath], { encoding: "utf8" });
        spvMsg = "spirv-val OK";
      }

      run("node", [runWasm, "dist/msx.wasm", "backends/amdgpu/amdgpu.ms", "-o", "dist/arch_amdgpu.wasm"]);
      run("node", [runWasm, "dist/arch_amdgpu.wasm", "dist/tmp_wg145.ms", "-o", "dist/tmp_wg145.hsaco"]);
      const amd = fs.readFileSync(amdPath);
      assert.equal(amd.subarray(0, 4).toString("latin1"), "\x7fELF");
      assert.equal(amd.readUInt16LE(18), 224);

      run("node", [runWasm, "dist/msx.wasm", "backends/intel_xe/intel_xe.ms", "-o", "dist/arch_intel_xe.wasm"]);
      run("node", [runWasm, "dist/arch_intel_xe.wasm", "dist/tmp_wg145.ms", "-o", "dist/tmp_wg145.xe"]);
      const probe = JSON.parse(execFileSync("node", ["host/xe-probe.mjs", "dist/tmp_wg145.xe"], { cwd: pkgDir, encoding: "utf8" }));
      assert.ok(probe.pipelineSelectCompute && probe.eotTerminated, `expected valid Xe batchbuffer: ${JSON.stringify(probe)}`);

      // Part B: emitBatchedDaeGpuKernel -> WGSL + SPIR-V
      fs.writeFileSync(
        daeGenMs,
        [
          'import { alloc, arenaInit, host_print } from "../stage0/arena";',
          'import { emitBatchedDaeGpuKernel } from "../domains/dae-lowerer";',
          "export function genDaeKernel(): i32 {",
          "  arenaInit(32);",
          "  let buf: usize = alloc(4096);",
          "  let n: i32 = emitBatchedDaeGpuKernel(4, 0.01, 10, buf, 4096);",
          "  if (n <= 0) return 1;",
          "  host_print(buf, n);",
          "  return 0;",
          "}",
        ].join("\n")
      );
      run("node", [runWasm, "dist/msx.wasm", "dist/tmp_dae_gen145.ms", "-o", "dist/tmp_dae_gen145.wasm"]);
      let emittedShader = "";
      let dMem = null;
      const dDec = new TextDecoder();
      const dInst = await WebAssembly.instantiate(await WebAssembly.compile(fs.readFileSync(daeGenWasm)), {
        env: {
          host_print(p, l) { emittedShader += dDec.decode(new Uint8Array(dMem.buffer, p, l)); },
          host_eprint() {},
          host_read_file() { return -1; },
          host_write_file() { return 0; },
          host_arg_count() { return 0; },
          host_arg_get() { return 0; },
          host_exit() {},
          host_list_dir() { return 0; },
          host_exec() { return -1; },
          dae_add_var() { return 0; },
          dae_real() { return 0; },
          dae_var_expr() { return 0; },
          dae_neg() { return 0; },
          dae_bin() { return 0; },
          dae_der() { return 0; },
          dae_eq() {},
        },
      });
      dMem = dInst.exports.memory;
      assert.equal(dInst.exports.genDaeKernel(), 0);
      assert.ok(emittedShader.includes("@kernel(64)"), `expected @kernel(64) in emitted DAE kernel:\n${emittedShader}`);
      fs.writeFileSync(daeKernMs, emittedShader);
      run("node", [runWasm, "dist/arch_wgsl.wasm", "dist/tmp_dae_kern145.ms", "-o", "dist/tmp_dae_kern145.wgsl"]);
      const daeWgslText = fs.readFileSync(daeWgsl, "utf8");
      assert.ok(daeWgslText.includes("var<workgroup> _ms_wg: array<f32, 256>;"));
      run("node", [runWasm, "dist/arch_spirv.wasm", "dist/tmp_dae_kern145.ms", "-o", "dist/tmp_dae_kern145.spv"]);
      assert.equal(fs.readFileSync(daeSpv).readUInt32LE(0), 0x07230203);
      if (which.status === 0) {
        execFileSync("spirv-val", [daeSpv], { encoding: "utf8" });
      }

      console.log(`   OK: workgroup shared mem, typed @kernel ptr<T> bindings, & batched DAE GPU kernel verified (${spvMsg})`);
    } finally {
      for (const f of [msPath, wgslPath, spvPath, amdPath, xePath, daeGenMs, daeGenWasm, daeKernMs, daeWgsl, daeSpv]) {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      }
    }
  }
  }

  if (shouldRun(171)) {
  console.log("171. Testing std/gpu/collective.ms (wgReduceAddF32 + wgScanInclusiveF32 + wgScanExclusiveF32) on WGSL & SPIR-V...");
  {
    const colSrc = `
import { wgReduceAddF32, wgScanExclusiveF32, wgScanInclusiveF32 } from "../std/gpu/collective";

@kernel(32)
export function collective_kern(out: ptr<f32>, inp: ptr<f32>): void {
  let lid: i32 = local_id_x();
  let gid: i32 = thread_id_x();
  let x: f32 = inp[gid];
  let sumAll: f32 = wgReduceAddF32(lid, x, 32);
  let inc: f32 = wgScanInclusiveF32(lid, x, 32);
  let exc: f32 = wgScanExclusiveF32(lid, x, 32);
  out[gid] = sumAll + inc + exc;
}
`;
    const msPath = path.join(pkgDir, "dist/tmp_col162.ms");
    const wgslPath = path.join(pkgDir, "dist/tmp_col162.wgsl");
    const spvPath = path.join(pkgDir, "dist/tmp_col162.spv");
    fs.writeFileSync(msPath, colSrc);
    try {
      run("node", [runWasm, "dist/msx.wasm", "backends/wgsl/wgsl.ms", "-o", "dist/arch_wgsl.wasm"]);
      run("node", [runWasm, "dist/arch_wgsl.wasm", "dist/tmp_col162.ms", "-o", "dist/tmp_col162.wgsl"]);
      const wgslOut = fs.readFileSync(wgslPath, "utf8");
      assert.ok(wgslOut.includes("var<workgroup> _ms_wg: array<f32, 256>;"), `missing _ms_wg in WGSL:\n${wgslOut}`);
      assert.ok(wgslOut.includes("fn wgReduceAddF32("), `missing wgReduceAddF32 in WGSL:\n${wgslOut}`);
      assert.ok(wgslOut.includes("fn wgScanInclusiveF32("), `missing wgScanInclusiveF32 in WGSL:\n${wgslOut}`);
      assert.ok(wgslOut.includes("fn wgScanExclusiveF32("), `missing wgScanExclusiveF32 in WGSL:\n${wgslOut}`);
      assert.ok(wgslOut.includes("workgroupBarrier()"), `missing workgroupBarrier() in WGSL:\n${wgslOut}`);

      run("node", [runWasm, "dist/msx.wasm", "backends/spirv/spirv.ms", "-o", "dist/arch_spirv.wasm"]);
      run("node", [runWasm, "dist/arch_spirv.wasm", "dist/tmp_col162.ms", "-o", "dist/tmp_col162.spv"]);
      const spv = fs.readFileSync(spvPath);
      assert.equal(spv.readUInt32LE(0), 0x07230203);
      const which = spawnSync("which", ["spirv-val"], { encoding: "utf8" });
      let spvMsg = "magic=0x07230203";
      if (which.status === 0) {
        execFileSync("spirv-val", [spvPath], { encoding: "utf8" });
        spvMsg = "spirv-val OK";
      }
      console.log(`   OK: std/gpu/collective.ms verified on WGSL & SPIR-V (${spvMsg})`);
    } finally {
      for (const f of [msPath, wgslPath, spvPath]) {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      }
    }
  }
  }

  if (shouldRun(182)) {
  console.log("182. Testing GPU subgroup collectives (-37/-38/-53) on WGSL/SPIR-V (vulkan1.1) & host/run-gpu.mjs...");
  {
    const sgSrc = `
import { wgSubgroupReduceAddF32, subgroupReduceAddF32, subgroupShuffleF32, subgroupBallotMask } from "../std/gpu/collective";

@kernel(16)
export function sgKernel(
  inp: ptr<f32>,
  outRed: ptr<f32>,
  outShuf: ptr<f32>,
  outBallot: ptr<i32>,
  outWg: ptr<f32>
): void {
  let lid: i32 = local_id_x();
  let gid: i32 = thread_id_x();
  let sgId: i32 = lid / 8;
  let x: f32 = inp[gid];
  outRed[gid] = subgroupReduceAddF32(x);
  outShuf[gid] = subgroupShuffleF32(x, 0);
  outBallot[gid] = subgroupBallotMask(1 if lid < 8 else 0);
  outWg[gid] = wgSubgroupReduceAddF32(x, lid, sgId, 8, 16);
}
`;
    const msPath = path.join(pkgDir, "dist/tmp_sg182.ms");
    const wgslPath = path.join(pkgDir, "dist/tmp_sg182.wgsl");
    const spvPath = path.join(pkgDir, "dist/tmp_sg182.spv");
    fs.writeFileSync(msPath, sgSrc);
    try {
      run("node", [runWasm, "dist/msx.wasm", "backends/wgsl/wgsl.ms", "-o", "dist/arch_wgsl.wasm"]);
      run("node", [runWasm, "dist/arch_wgsl.wasm", "dist/tmp_sg182.ms", "-o", "dist/tmp_sg182.wgsl"]);
      const wgslOut = fs.readFileSync(wgslPath, "utf8");
      assert.ok(wgslOut.includes("enable subgroups;"), `expected enable subgroups; in WGSL:\n${wgslOut}`);
      assert.ok(wgslOut.includes("subgroupAdd("), `expected subgroupAdd in WGSL:\n${wgslOut}`);
      assert.ok(wgslOut.includes("subgroupShuffle("), `expected subgroupShuffle in WGSL:\n${wgslOut}`);
      assert.ok(wgslOut.includes("subgroupBallot("), `expected subgroupBallot in WGSL:\n${wgslOut}`);

      run("node", [runWasm, "dist/msx.wasm", "backends/spirv/spirv.ms", "-o", "dist/arch_spirv.wasm"]);
      run("node", [runWasm, "dist/arch_spirv.wasm", "dist/tmp_sg182.ms", "-o", "dist/tmp_sg182.spv"]);
      const spv = fs.readFileSync(spvPath);
      assert.equal(spv.readUInt32LE(0), 0x07230203);
      const which = spawnSync("which", ["spirv-val"], { encoding: "utf8" });
      let spvMsg = "magic=0x07230203";
      if (which.status === 0) {
        execFileSync("spirv-val", ["--target-env", "vulkan1.1", spvPath], { encoding: "utf8" });
        spvMsg = "spirv-val vulkan1.1 OK";
      }

      const { dispatchWgslKernel } = await import(path.join(pkgDir, "host/run-gpu.mjs"));
      const n = 32;
      const inp = new Float32Array(n);
      for (let i = 0; i < n; i++) inp[i] = (i % 16) + 1;
      const outRed = new Float32Array(n);
      const outShuf = new Float32Array(n);
      const outBallot = new Int32Array(n);
      const outWg = new Float32Array(n);
      const res = await dispatchWgslKernel({
        wgsl: wgslOut,
        workgroups: 2,
        wgSize: 16,
        subgroupSize: 8,
        buffers: {
          inp,
          outRed,
          outShuf,
          outBallot,
          outWg,
        },
      });
      assert.equal(res.buffers.outRed[0], 36, "expected subgroup 0 sum = 36");
      assert.equal(res.buffers.outRed[8], 100, "expected subgroup 1 sum = 100");
      assert.equal(res.buffers.outShuf[5], 1, "expected shuffle lane 0 in sg0 = 1");
      assert.equal(res.buffers.outShuf[12], 9, "expected shuffle lane 0 in sg1 = 9");
      assert.equal(res.buffers.outBallot[0], 0xff, "expected sg0 ballot = 0xff");
      assert.equal(res.buffers.outBallot[8], 0, "expected sg1 ballot = 0");
      assert.equal(res.buffers.outWg[7], 136, "expected workgroup sum = 136");
      assert.equal(res.buffers.outWg[31], 136, "expected workgroup 1 sum = 136");

      console.log(`   OK: GPU subgroup collectives & host/run-gpu.mjs SIMT execution verified (${spvMsg}, engine=${res.backend})`);
    } finally {
      for (const f of [msPath, wgslPath, spvPath]) {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      }
    }
  }
  }

  if (shouldRun(193)) {
  console.log("193. Testing AMDGPU (RDNA/GCN) & Intel Xe (EU SIMD) subgroup intrinsics (-37/-38/-53)...");
  {
    const kernSrc = `
@kernel(32)
export function gpuSubgroupKern(inp: ptr<f32>, out: ptr<f32>): void {
  let gid: i32 = thread_id_x();
  let x: f32 = inp[gid];
  let red: f32 = subgroup_reduce_add_f32(x);
  let shuf: f32 = subgroup_shuffle_f32(x, 0);
  let b: i32 = subgroup_ballot(gid & 1);
  out[gid] = red + shuf + (b as f32);
}
`;
    const msPath = path.join(pkgDir, "dist/tmp_gpu193.ms");
    const amdPath = path.join(pkgDir, "dist/tmp_gpu193.amd.elf");
    const xePath = path.join(pkgDir, "dist/tmp_gpu193.xe.bin");
    fs.writeFileSync(msPath, kernSrc);
    try {
      run("node", [runWasm, "dist/msx.wasm", "backends/amdgpu/amdgpu.ms", "-o", "dist/arch_amdgpu.wasm"]);
      run("node", [runWasm, "dist/arch_amdgpu.wasm", "dist/tmp_gpu193.ms", "-o", "dist/tmp_gpu193.amd.elf"]);
      const amdBuf = fs.readFileSync(amdPath);
      assert.equal(amdBuf.subarray(0, 4).toString("latin1"), "\x7fELF", "expected AMDGPU ELF magic");
      assert.equal(amdBuf.readUInt16LE(18), 224, "expected EM_AMDGPU=224");
      assert.ok(amdBuf.length > 256, `expected non-trivial AMDGPU ELF, got ${amdBuf.length}B`);

      run("node", [runWasm, "dist/msx.wasm", "backends/intel_xe/intel_xe.ms", "-o", "dist/arch_intel_xe.wasm"]);
      run("node", [runWasm, "dist/arch_intel_xe.wasm", "dist/tmp_gpu193.ms", "-o", "dist/tmp_gpu193.xe.bin"]);
      const xeProbeOut = execFileSync("node", ["host/xe-probe.mjs", "dist/tmp_gpu193.xe.bin"], { cwd: pkgDir, encoding: "utf8" });
      const xeInfo = JSON.parse(xeProbeOut);
      assert.equal(xeInfo.pipelineSelectCompute, true, "expected Intel Xe pipelineSelectCompute");
      assert.equal(xeInfo.batchBufferEnd, true, "expected Intel Xe batchBufferEnd");
      assert.equal(xeInfo.eotTerminated, true, "expected Intel Xe eotTerminated");
      assert.ok(xeInfo.euInsns >= 20, `expected >= 20 Intel Xe EU instructions with subgroups, got ${xeInfo.euInsns}`);

      console.log(`   OK: AMDGPU (EM=224, ${amdBuf.length}B) & Intel Xe (${xeInfo.euInsns} EU insns) subgroup intrinsics verified`);
    } finally {
      for (const f of [msPath, amdPath, xePath]) {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      }
    }
  }
  }

  if (shouldRun(200)) {
  console.log("200. Testing Tier 1-3 grammar + elaboration end-to-end (type alias, defaults, named args, destructuring, **, broadcasting, if/match exprs, .?)...");
  {
    const e2eSrc = `
import { arenaInit } from "../stage0/arena";
type Num = i32;

struct Box200 { v: i32; }
interface Val200 { get(): i32; }
extend Box200 implements Val200 { get(): i32 { return this.v; } }
struct InlineBox200 implements Val200 { v: i32; get(): i32 { return this.v; } }
extend i32 { isPos200(): i32 { return 1 if this > 0 else 0; } }

function readVal<T>(x: i32): i32 where T: Val200 {
  return x + 5;
}

macro function dblMac(q: i32): i32 {
  return quote { q + q; };
}

function calc200(a: Num, b: Num = 10, c: Num = 5): Num {
  return a * 100 + b * 10 + c;
}

function dbl200(x: i32): i32 {
  return x * 2;
}

function checkQ200(v: i32): i32 {
  let x = v.?;
  return x + 1;
}

export function main(): i32 {
  arenaInit(32);
  let r1 = calc200(c = 2, a = 3);
  let r2 = calc200(4);
  let (x, y) = (7, 8);
  let [u, v] = [3, 4];
  let p1 = 2 ** 3;
  let n = 2;
  let p2 = n ** 4;
  let br = (10 .+ 20) .* 2;
  let ba = dbl200.([1, 2, 3]);
  let iv = 10 if x > 0 else 20;
  let mv = switch (x) {
    7 => 11;
    _ => 0;
  };
  let q0 = checkQ200(0);
  let q1 = checkQ200(5);

  let forSum: i32 = 0;
  for ((k, val) in [(1, 10), (2, 20)]) {
    forSum = forSum + k + val;
  }
  let tup: (i32, f64) = (12, 2.5);
  let (ta, tb) = tup;
  let fnVal: (i32) => i32 = z => z + 3;
  let tbRes = readVal<Box200>(10);
  if (readVal<InlineBox200>(0) != 5) return -1;
  if (i32.isPos200(7) != 1) return -2;
  let bsum = ([1, 2, 3] .+ [10, 20, 30]) .* 2;
  let sl = [10, 20, 30, 40, 50, 60][0:6:2];
  let mat = [[1, 2], [3, 4]];
  let macRes = @dblMac(21);

  return r1 + r2 + x + y + u + v + p1 + p2 + br + ba[2] + iv + mv + q0 + q1 +
    forSum + ta + (tb as i32) + fnVal(4) + tbRes + bsum[1] + sl[2] + mat[1, 0] + macRes;
}
`;
    const msPath = path.join(pkgDir, "dist/tmp_t200.ms");
    const wasmPath = path.join(pkgDir, "dist/tmp_t200.wasm");
    fs.writeFileSync(msPath, e2eSrc);
    try {
      run("node", [runWasm, "dist/msx.wasm", "dist/tmp_t200.ms", "-o", "dist/tmp_t200.wasm"]);
      const { instance } = await WebAssembly.instantiate(fs.readFileSync(wasmPath), {
        env: { host_print() {}, host_eprint() {}, host_read_file() { return -1; }, host_write_file() { return 0; }, host_arg_count() { return 0; }, host_arg_get() { return 0; }, host_exit() {}, host_list_dir() { return 0; }, host_exec() { return -1; } },
      });
      const res = instance.exports.main();
      assert.equal(res, 1254, `Expected Tier 1-3 e2e result 1254, got ${res}`);
      console.log("   OK: Tier 1-3 grammar + elaboration e2e returned 1254");
    } finally {
      for (const f of [msPath, wasmPath]) {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      }
    }
  }
  }
}
