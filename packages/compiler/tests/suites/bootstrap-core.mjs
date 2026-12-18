// SPDX-License-Identifier: AGPL-3.0-or-later
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export async function runBootstrapCoreSuite({
  pkgDir,
  run,
  runExpectExit,
  runWasm,
  shouldRun,
  lowerWasmToDae,
  initBltWasm,
  simulateArenaAsync,
}) {
  if (shouldRun(1)) {
    console.log("1. Running 3-stage bootstrap (from 100% .ms sources)...");
    run("node", ["host/stage0-prep.mjs"]);
    run("npx", ["--no-install", "asc", "dist/stage0/main.ts", "--runtime", "stub", "-O", "-o", "dist/stage1.wasm"]);
    run("node", [runWasm, "dist/stage1.wasm", "stage0/main.ms", "-o", "dist/stage2.wasm"]);
    run("node", [runWasm, "dist/stage2.wasm", "stage0/main.ms", "-o", "dist/stage3.wasm"]);

    const h2 = crypto.createHash("sha256").update(fs.readFileSync(path.join(pkgDir, "dist/stage2.wasm"))).digest("hex");
    const h3 = crypto.createHash("sha256").update(fs.readFileSync(path.join(pkgDir, "dist/stage3.wasm"))).digest("hex");
    assert.equal(h2, h3, "stage2.wasm and stage3.wasm must be bit-identical!");
    fs.copyFileSync(path.join(pkgDir, "dist/stage2.wasm"), path.join(pkgDir, "dist/bootstrap.wasm"));
    run("node", [runWasm, "dist/bootstrap.wasm", "src/main.ms", "-o", "dist/msx.wasm"]);
    console.log(`   OK: Tier-0 fixed-point sha256=${h2.slice(0, 16)}... (+ dist/msx.wasm)`);
  }

  if (shouldRun(2)) {
    console.log("2. Testing tests/sample.ms & top-level statements...");
    run("node", [runWasm, "dist/msx.wasm", "tests/sample.ms", "-o", "dist/sample.wasm"]);
    runExpectExit("node", [runWasm, "dist/sample.wasm"], 55);

    const tlSrc = path.join(pkgDir, "dist/toplevel_test.ms");
    const tlWasm = path.join(pkgDir, "dist/toplevel_test.wasm");
    fs.writeFileSync(
      tlSrc,
      [
        "let base: i32 = 10;",
        "function add(a: i32, b: i32): i32 { return a + b; }",
        "let i: i32 = 0;",
        "while (i < 5) { base = add(base, i); i += 1; }",
        "if (base == 20) { return 42; }",
        "return 1;",
      ].join("\n"),
    );
    run("node", [runWasm, "dist/msx.wasm", tlSrc, "-o", tlWasm]);
    runExpectExit("node", [runWasm, tlWasm], 42);

    const tlVoidSrc = path.join(pkgDir, "dist/toplevel_void.ms");
    const tlVoidWasm = path.join(pkgDir, "dist/toplevel_void.wasm");
    fs.writeFileSync(tlVoidSrc, "let x: i32 = 1;\nx = x + 2;\n");
    run("node", [runWasm, "dist/msx.wasm", tlVoidSrc, "-o", tlVoidWasm]);
    runExpectExit("node", [runWasm, tlVoidWasm], 0);

    const tlConflictSrc = path.join(pkgDir, "dist/toplevel_conflict.ms");
    fs.writeFileSync(tlConflictSrc, "let x: i32 = 1;\nx = x + 1;\nexport function main(): i32 { return x; }\n");
    assert.throws(() => run("node", [runWasm, "dist/msx.wasm", tlConflictSrc, "-o", tlWasm], { stdio: "pipe" }));

    const tlImpLib = path.join(pkgDir, "dist/toplevel_imp_lib.ms");
    const tlImpEntry = path.join(pkgDir, "dist/toplevel_imp_entry.ms");
    fs.writeFileSync(tlImpLib, "export function helper(): i32 { return 7; }\nlet y: i32 = 0;\ny = 1;\n");
    fs.writeFileSync(tlImpEntry, 'import { helper } from "./toplevel_imp_lib";\nreturn helper();\n');
    assert.throws(() => run("node", [runWasm, "dist/msx.wasm", tlImpEntry, "-o", tlWasm], { stdio: "pipe" }));

    for (const f of [tlSrc, tlWasm, tlVoidSrc, tlVoidWasm, tlConflictSrc, tlImpLib, tlImpEntry]) {
      if (fs.existsSync(f)) fs.unlinkSync(f);
    }
    console.log("   OK: sample.ms exited with 55 & top-level statements verified");
  }

  if (shouldRun(3)) {
    console.log("3. Testing tests/f64-test.ms...");
    run("node", [runWasm, "dist/msx.wasm", "tests/f64-test.ms", "-o", "dist/f64_test.wasm"]);
    run("node", [runWasm, "dist/f64_test.wasm"]);
    console.log("   OK: f64-test.ms passed");
  }

  if (shouldRun(4)) {
    console.log("4. Testing tests/str-test.ms...");
    run("node", [runWasm, "dist/msx.wasm", "tests/str-test.ms", "-o", "dist/str_test.wasm"]);
    const out = run("node", [runWasm, "dist/str_test.wasm"]);
    assert.equal(out, "Hello from .ms!");
    console.log(`   OK: str-test.ms printed "${out}"`);
  }

  if (shouldRun(5)) {
    console.log("5. Testing tests/entity-test.ms (meta + deep-merge + JSONiq record)...");
    run("node", [runWasm, "dist/msx.wasm", "tests/entity-test.ms", "-o", "dist/entity_test.wasm"]);
    run("node", [runWasm, "dist/entity_test.wasm"]);
    console.log("   OK: entity-test.ms passed");
  }

  if (shouldRun(6)) {
    console.log("6. Testing tests/jsoniq-test.ms (pure JSONiq data file)...");
    run("node", [runWasm, "dist/msx.wasm", "tests/jsoniq-test.ms", "-o", "dist/jsoniq_test.wasm"]);
    console.log("   OK: jsoniq-test.ms compiled cleanly");
  }

  if (shouldRun(7)) {
    console.log("7. Testing tests/sym-test.ms (@symbolic blocks + inheritance + reified linear-memory AST)...");
    run("node", [runWasm, "dist/msx.wasm", "tests/sym-test.ms", "-o", "dist/sym_test.wasm"]);
    const symWasm = fs.readFileSync(path.join(pkgDir, "dist/sym_test.wasm"));
    const { instance } = await WebAssembly.instantiate(symWasm, {});
    const mem = instance.exports.memory;
    const dv = new DataView(mem.buffer);
    const readStr = (ptr, len) => Buffer.from(new Uint8Array(mem.buffer, ptr, len)).toString("utf8");

    const symPtr = instance.exports.__ms_sym_ptr();
    const symCount = instance.exports.__ms_sym_count();
    assert.ok(symCount >= 5, `Expected at least 5 symbolic blocks, got ${symCount}`);

    const blocks = [];
    for (let i = 0; i < symCount; i++) {
      const base = symPtr + i * 24;
      const entName = readStr(dv.getInt32(base, true), dv.getInt32(base + 4, true));
      const blkName = readStr(dv.getInt32(base + 8, true), dv.getInt32(base + 12, true));
      const firstExpr = dv.getInt32(base + 16, true);
      const exprCount = dv.getInt32(base + 20, true);
      blocks.push({ entName, blkName, firstExpr, exprCount });
    }
    const resistorEq = blocks.find((b) => b.entName === "Resistor" && b.blkName === "equation" && b.exprCount === 1);
    assert.ok(resistorEq, "Resistor.equation block should be reified");
    assert.equal(dv.getInt32(resistorEq.firstExpr, true), 36);
    assert.equal(dv.getInt32(resistorEq.firstExpr + 4, true), 55);
    console.log(`   OK: reified ${symCount} symbolic blocks in linear memory`);
  }

  if (shouldRun(8)) {
    console.log("8. Testing tests/domains/rc-circuit.ms -> .ms dae_lowerer.wasm -> DAEBuilder -> simulateArenaAsync...");
    run("node", [runWasm, "dist/msx.wasm", "domains/dae-lowerer.ms", "-o", "dist/dae_lowerer.wasm"]);
    run("node", [runWasm, "dist/msx.wasm", "tests/domains/rc-circuit.ms", "-o", "dist/rc_circuit.wasm"]);
    const dae = await lowerWasmToDae(
      path.join(pkgDir, "dist/rc_circuit.wasm"),
      "RCCircuit",
      { V_in: 5.0, R: 1000.0, C: 0.001 }
    );
    assert.equal(dae.getEqCount(), 3, "Expected 3 DAE equations for RCCircuit");
    await initBltWasm();
    const sim = await simulateArenaAsync(dae, { startTime: 0.0, stopTime: 1.0, stepSize: 0.01 });
    const lastRow = sim.y[sim.y.length - 1];
    const vcIdx = Array.isArray(sim.states) ? sim.states.indexOf("v_C") : -1;
    const vcFinal = Array.isArray(lastRow) ? lastRow[vcIdx] : lastRow?.v_C;
    const expected = 5.0 * (1.0 - Math.exp(-1.0));
    assert.ok(
      typeof vcFinal === "number" && Math.abs(vcFinal - expected) < 1e-2,
      `Expected v_C(1.0) ~= ${expected.toFixed(4)}, got ${vcFinal} (states: ${JSON.stringify(sim.states)}, lastRow: ${JSON.stringify(lastRow)})`
    );
    console.log(`   OK: RCCircuit v_C(1.0s) = ${vcFinal.toFixed(5)} V (analytical: ${expected.toFixed(5)} V)`);
  }

  if (shouldRun(9)) {
    console.log("9. Testing pure-.ms interpreter (backends/interp/interp.ms -> dist/interp.wasm)...");
    run("node", [runWasm, "dist/msx.wasm", "backends/interp/interp.ms", "-o", "dist/interp.wasm"]);
    runExpectExit("node", [runWasm, "dist/interp.wasm", "tests/sample.ms"], 55);
    run("node", [runWasm, "dist/interp.wasm", "tests/f64-test.ms"]);
    assert.equal(run("node", [runWasm, "dist/interp.wasm", "tests/str-test.ms"]), "Hello from .ms!");
    run("node", [runWasm, "dist/interp.wasm", "tests/entity-test.ms"]);
    console.log("   OK: interp.wasm passed sample, f64, str, and entity tests");
  }

  if (shouldRun(10)) {
    console.log("10. Testing pure-.ms C99 native compiler (backends/c99/c-emitter.ms -> cc -O2)...");
    run("node", [runWasm, "dist/msx.wasm", "backends/c99/c-emitter.ms", "-o", "dist/c_emitter.wasm"]);
    run("node", [runWasm, "dist/c_emitter.wasm", "tests/sample.ms", "-o", "dist/sample.c"]);
    run("cc", ["-O2", "dist/sample.c", "-o", "dist/sample.bin"]);
    runExpectExit("./dist/sample.bin", [], 55);

    run("node", [runWasm, "dist/c_emitter.wasm", "tests/f64-test.ms", "-o", "dist/f64.c"]);
    run("cc", ["-O2", "dist/f64.c", "-o", "dist/f64.bin"]);
    run("./dist/f64.bin", []);

    run("node", [runWasm, "dist/c_emitter.wasm", "tests/str-test.ms", "-o", "dist/str.c"]);
    run("cc", ["-O2", "dist/str.c", "-o", "dist/str.bin"]);
    assert.equal(run("./dist/str.bin", []), "Hello from .ms!");

    run("node", [runWasm, "dist/c_emitter.wasm", "tests/entity-test.ms", "-o", "dist/entity.c"]);
    run("cc", ["-O2", "dist/entity.c", "-o", "dist/entity.bin"]);
    run("./dist/entity.bin", []);
    console.log("   OK: native binaries passed sample, f64, str, and entity tests");
  }

  if (shouldRun(11)) {
    console.log("11. Testing for-loop (continue/break) & `as` struct cast across WASM, interp, native...");
    run("node", [runWasm, "dist/msx.wasm", "tests/for-test.ms", "-o", "dist/for_test.wasm"]);
    runExpectExit("node", [runWasm, "dist/for_test.wasm"], 42);
    runExpectExit("node", [runWasm, "dist/interp.wasm", "tests/for-test.ms"], 42);
    run("node", [runWasm, "dist/c_emitter.wasm", "tests/for-test.ms", "-o", "dist/for_test.c"]);
    run("cc", ["-O2", "dist/for_test.c", "-o", "dist/for_test.bin"]);
    runExpectExit("./dist/for_test.bin", [], 42);
    console.log("   OK: for-test.ms returned 42 on WASM, interp, and native");
  }

  if (shouldRun(12)) {
    console.log("12. Testing negative type/arity/syntax checks...");
    const negCases = [
      ["type_mismatch.ms", "export function main(): i32 { let x: i32 = 3.14; return x; }"],
      ["arity_mismatch.ms", "function add(a: i32, b: i32): i32 { return a + b; } export function main(): i32 { return add(1); }"],
      ["undef_var.ms", "export function main(): i32 { return missing_var; }"],
      ["syntax_err.ms", "export function main( { return 0; }"],
      ["void_ret.ms", "function f(): void { return 1; } export function main(): i32 { f(); return 0; }"],
      ["ssa_reassign.ms", "export ir(ssa) main(): i32 { entry: let x: i32 = 1; x = 2; return x; }"],
      ["ssa_dom_err.ms", "export ir(ssa) main(): i32 { entry: jump b1 if 1 == 1 else b2; b1: let x: i32 = 5; jump b2; b2: return x; }"],
      ["bad_jump.ms", "export ir main(): i32 { entry: jump nope; }"],
      ["bad_block_arity.ms", "export ir(ssa) main(): i32 { entry: jump done; done(x: i32): return x; }"],
      ["f64_bitop.ms", "export function main(): i32 { let a: f64 = 1.5; let b: f64 = 2.0; return (a & b) as i32; }"],
      ["bad_lvalue.ms", "export function main(): i32 { 5 = 10; return 0; }"],
      ["bad_require.ms", "entity BadR { R: f64 = -10.0; require { R > 0.0; } } export function main(): i32 { return 0; }"],
      ["int_plus_str.ms", 'export function main(): i32 { let x = 10 + "abc"; return x + 1; }'],
      ["int_plus_str_var.ms", 'export function main(): i32 { let s = "abc"; let x = 10 + s; return x + 1; }'],
      ["str_plus_int.ms", 'export function main(): i32 { let x = "abc" + 10; return 0; }'],
      ["int_eq_str.ms", 'export function main(): i32 { return (10 == "abc") ? 1 : 0; }'],
      ["int_lt_str.ms", 'export function main(): i32 { return (10 < "abc") ? 1 : 0; }'],
      ["i32_from_str.ms", 'export function main(): i32 { let x: i32 = "abc"; return x; }'],
      ["int_plus_bool.ms", "export function main(): i32 { let x = 10 + true; return x; }"],
      ["neg_str.ms", 'export function main(): i32 { let x = -"abc"; return 0; }'],
      ["deref_int.ms", "export function main(): i32 { let x = *10; return x; }"],
      ["ternary_mismatch.ms", 'export function main(): i32 { let x = 1 ? 10 : "abc"; return 0; }'],
      ["void_cond.ms", "function v(): void {} export function main(): i32 { if (v()) { return 1; } return 0; }"],
      ["newtype_binop.ms", "type A = i32; type B = i32; export function main(): i32 { let a: A = 1 as A; let b: B = 2 as B; return (a + b) as i32; }"],
      ["str_var_plus_int.ms", 'export function main(): i32 { let s = "abc"; let x = s + 1; return 0; }'],
      ["i32_from_bool.ms", "export function main(): i32 { let x: i32 = true; return x; }"],
      ["bool_from_i32.ms", "export function main(): i32 { let b: bool = 42; return 0; }"],
      ["str_cond.ms", 'export function main(): i32 { if ("abc") { return 1; } return 0; }'],
      ["struct_cond.ms", "struct S { a: i32; } export function main(): i32 { let s: S = 0 as S; if (s) { return 1; } return 0; }"],
      ["bad_index_str.ms", 'export function main(): i32 { let a = [1, 2]; return a["abc"]; }'],
      ["bad_index_f64.ms", "export function main(): i32 { let a = [1, 2]; return a[1.5]; }"],
      ["mixed_array_lit.ms", 'export function main(): i32 { let a = [1, "abc"]; return 0; }'],
      ["for_str_cond.ms", 'export function main(): i32 { for (let i = 0; "abc"; i += 1) { break; } return 0; }'],
      ["break_outside_loop.ms", "export function main(): i32 { break; return 0; }"],
      ["continue_outside_loop.ms", "export function main(): i32 { continue; return 0; }"],
      ["int_plus_usize.ms", "export function main(): i32 { let u: usize = 10 as usize; let x = 10 + u; return x; }"],
      ["div_by_zero.ms", "export function main(): i32 { return 10 / 0; }"],
      ["mod_by_zero.ms", "export function main(): i32 { return 10 % 0; }"],
      ["uninit_var.ms", "export function main(): i32 { let x: i32; return x; }"],
      ["oct_div_zero.ms", "export function main(): i32 { let d: i32 = 0; return 10 / d; }"],
      ["oct_neg_index.ms", "export function main(): i32 { let a = [1, 2]; let i: i32 = -1; return a[i]; }"],
      ["oct_null_deref.ms", "export function main(): i32 { let p: usize = 0; if (p == 0) { return *(p as ptr<i32>); } return 0; }"],
      ["oct_null_index.ms", "export function main(): i32 { let p: usize = 0; return (p as ptr<i32>)[0]; }"],
      ["bad_shift_oob.ms", "export function main(): i32 { return 1 << 32; }"],
      ["bad_shift_neg.ms", "export function main(): i32 { return 1 >> -1; }"],
      ["oct_shift_oob.ms", "export function main(): i32 { let s: i32 = 33; return 1 << s; }"],
      ["iv_f64_div_zero.ms", "export function main(): i32 { let x: f64 = 1.0 / (2.0 - 2.0); return 0; }"],
      ["loop_oct_div_zero.ms", "function f(d: i32): i32 { while (d == 0) { return 10 / d; } return 0; } export function main(): i32 { return f(1); }"],
      ["dpll_t_conj_unsat.ms", "entity E { x: i32 = 0; require { x > 5 && x < 2; } } export function main(): i32 { return 0; }"],
      ["dae_overdetermined.ms", "entity Over { x: f64 = 0.0; equation { x = 1.0; x = 2.0; } } export function main(): i32 { return 0; }"],
      ["dae_singular.ms", "entity Sing { x: f64 = 0.0; y: f64 = 0.0; equation { x = 1.0; x = 2.0; } } export function main(): i32 { return 0; }"],
      ["shacl_missing_field.ms", "meta M { mass: f64; } M E { v: f64 = 1.0; } export function main(): i32 { return 0; }"],
    ];
    for (const [name, src] of negCases) {
      const p = path.join(pkgDir, "dist", name);
      fs.writeFileSync(p, src);
      runExpectExit("node", [runWasm, "dist/msx.wasm", p, "-o", path.join(pkgDir, "dist", "neg.wasm")], 1);
    }
    console.log(`   OK: all ${negCases.length} negative diagnostic cases rejected cleanly`);
  }
}
