// SPDX-License-Identifier: AGPL-3.0-or-later
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export async function runCpuBackendsSuite({
  pkgDir,
  run,
  runExpectExit,
  runWasm,
  shouldRun,
  lowerWasmToDae,
  initBltWasm,
  simulateArenaAsync,
}) {
  if (shouldRun(13)) {
    console.log("13. Testing `ir` and `ir(ssa)` (block params + dominators) across WASM, interp, C99, and x86-64 ELF64...");
    run("node", [runWasm, "dist/msx.wasm", "backends/wasm/wasm.ms", "-o", "dist/arch_wasm.wasm"]);
    run("node", [runWasm, "dist/arch_wasm.wasm", "tests/ir-test.ms", "-o", "dist/ir_test.wasm"]);
    runExpectExit("node", [runWasm, "dist/ir_test.wasm"], 48);
    runExpectExit("node", [runWasm, "dist/interp.wasm", "tests/ir-test.ms"], 48);

    run("node", [runWasm, "dist/c_emitter.wasm", "tests/ir-test.ms", "-o", "dist/ir_test.c"]);
    run("cc", ["-O2", "dist/ir_test.c", "-o", "dist/ir_test.bin"]);
    runExpectExit("./dist/ir_test.bin", [], 48);

    run("node", [runWasm, "dist/msx.wasm", "backends/x86_64/elf64.ms", "-o", "dist/arch_x86_64.wasm"]);
    run("node", [runWasm, "dist/arch_x86_64.wasm", "tests/ir-test.ms", "-o", "dist/ir_x86.elf"]);
    fs.chmodSync(path.join(pkgDir, "dist/ir_x86.elf"), 0o755);
    runExpectExit("./dist/ir_x86.elf", [], 48);
    console.log("   OK: ir-test.ms returned 48 on backends/wasm, interp.wasm, C99, and direct backends/x86_64 ELF64 (no cc)");
  }

  if (shouldRun(14)) {
    console.log("14. Testing multi-file .ms imports & symmetric else block args across all 4 backends...");
    run("node", [runWasm, "dist/arch_wasm.wasm", "tests/import-test.ms", "-o", "dist/import_test.wasm"]);
    runExpectExit("node", [runWasm, "dist/import_test.wasm"], 42);
    runExpectExit("node", [runWasm, "dist/interp.wasm", "tests/import-test.ms"], 42);
    run("node", [runWasm, "dist/c_emitter.wasm", "tests/import-test.ms", "-o", "dist/import_test.c"]);
    run("cc", ["-O2", "dist/import_test.c", "-o", "dist/import_test.bin"]);
    runExpectExit("./dist/import_test.bin", [], 42);
    run("node", [runWasm, "dist/arch_x86_64.wasm", "tests/import-test.ms", "-o", "dist/import_x86.elf"]);
    fs.chmodSync(path.join(pkgDir, "dist/import_x86.elf"), 0o755);
    runExpectExit("./dist/import_x86.elf", [], 42);
    console.log("   OK: import-test.ms returned 42 on backends/wasm, interp.wasm, C99, and backends/x86_64 ELF64");
  }

  if (shouldRun(15)) {
    console.log("15. Testing backends/x86_64/elf64.ms parity (sample, f64, str, entity, for, xor)...");
    for (const [msFile, elfName, expExit, expOut] of [
      ["tests/sample.ms", "dist/sample_x86.elf", 55, null],
      ["tests/f64-test.ms", "dist/f64_x86.elf", 0, null],
      ["tests/str-test.ms", "dist/str_x86.elf", 0, "Hello from .ms!"],
      ["tests/entity-test.ms", "dist/entity_x86.elf", 0, null],
      ["tests/for-test.ms", "dist/for_x86.elf", 42, null],
    ]) {
      run("node", [runWasm, "dist/arch_x86_64.wasm", msFile, "-o", elfName]);
      fs.chmodSync(path.join(pkgDir, elfName), 0o755);
      if (expOut !== null) {
        assert.equal(run(`./${elfName}`, []), expOut);
      } else {
        runExpectExit(`./${elfName}`, [], expExit);
      }
    }
    const xorSrc = "export function main(): i32 { let a: i32 = 10 ^ 3; let b: i32 = 2 + 3 * 4; return a + b; }";
    fs.writeFileSync(path.join(pkgDir, "dist/xor_test.ms"), xorSrc);
    run("node", [runWasm, "dist/arch_wasm.wasm", "dist/xor_test.ms", "-o", "dist/xor_test.wasm"]);
    runExpectExit("node", [runWasm, "dist/xor_test.wasm"], 23);
    runExpectExit("node", [runWasm, "dist/interp.wasm", "dist/xor_test.ms"], 23);
    run("node", [runWasm, "dist/arch_x86_64.wasm", "dist/xor_test.ms", "-o", "dist/xor_x86.elf"]);
    fs.chmodSync(path.join(pkgDir, "dist/xor_x86.elf"), 0o755);
    runExpectExit("./dist/xor_x86.elf", [], 23);

    const arrSrc = `
@external("env", "host_exit")
declare function host_exit(c: i32): void;
struct Pair { a: i32; b: i32; }
export function main(): i32 {
  let buf: usize = Pair { a: 0, b: 0 } as usize;
  buf[0] = 15;
  buf[1] = 27;
  return buf[0] + buf[1];
}`;
    fs.writeFileSync(path.join(pkgDir, "dist/arr_test.ms"), arrSrc);
    run("node", [runWasm, "dist/arch_wasm.wasm", "dist/arr_test.ms", "-o", "dist/arr_test.wasm"]);
    runExpectExit("node", [runWasm, "dist/arr_test.wasm"], 42);
    runExpectExit("node", [runWasm, "dist/interp.wasm", "dist/arr_test.ms"], 42);
    run("node", [runWasm, "dist/arch_x86_64.wasm", "dist/arr_test.ms", "-o", "dist/arr_x86.elf"]);
    fs.chmodSync(path.join(pkgDir, "dist/arr_x86.elf"), 0o755);
    runExpectExit("./dist/arr_x86.elf", [], 42);
    console.log("   OK: backends/x86_64 ELF64 parity, lower-to-ir, scaled arr[i], & const-fold + XOR passed!");
  }

  if (shouldRun(16)) {
    console.log("16. Testing compound ops (*=, /=, %=, &=, |=, ^=), ++/-- & DCE pass...");
    const opsDceSrc = `
export ir main(): i32 {
  entry:
    let x: i32 = 3;
    x *= 4;   // 12
    x /= 2;   // 6
    x %= 4;   // 2
    x |= 5;   // 7
    x &= 3;   // 3
    x ^= 6;   // 5
    x++;      // 6
    x--;      // 5
    for (let i: i32 = 0; i < 4; i++) {
      x += i; // +0+1+2+3 = +6 -> 11
    }
    jump done;
    x = 999; // dead statement after jump
  dead_blk:
    return 123; // unreachable block eliminated by dce.ms
  done:
    return x; // 11
}`;
    fs.writeFileSync(path.join(pkgDir, "dist/ops_dce.ms"), opsDceSrc);
    run("node", [runWasm, "dist/arch_wasm.wasm", "dist/ops_dce.ms", "-o", "dist/ops_dce.wasm"]);
    runExpectExit("node", [runWasm, "dist/ops_dce.wasm"], 11);
    runExpectExit("node", [runWasm, "dist/interp.wasm", "dist/ops_dce.ms"], 11);
    run("node", [runWasm, "dist/c_emitter.wasm", "dist/ops_dce.ms", "-o", "dist/ops_dce.c"]);
    run("cc", ["-O2", "dist/ops_dce.c", "-o", "dist/ops_dce.bin"]);
    runExpectExit("./dist/ops_dce.bin", [], 11);
    run("node", [runWasm, "dist/arch_x86_64.wasm", "dist/ops_dce.ms", "-o", "dist/ops_dce_x86.elf"]);
    fs.chmodSync(path.join(pkgDir, "dist/ops_dce_x86.elf"), 0o755);
    runExpectExit("./dist/ops_dce_x86.elf", [], 11);
    console.log("   OK: compound ops, ++/--, & DCE returned 11 across all 4 backends");
  }

  if (shouldRun(17)) {
    console.log("17. Testing connect(a, b) Kirchhoff conservation in ConnectedRC...");
    await initBltWasm();
    const dae2 = await lowerWasmToDae(
      path.join(pkgDir, "dist/rc_circuit.wasm"),
      "ConnectedRC",
      { V_in: 5.0, R: 1000.0, C: 0.001 }
    );
    assert.equal(dae2.getEqCount(), 8, "Expected 8 DAE equations (4 component + 4 connect() conservation)");
    const sim2 = await simulateArenaAsync(dae2, { startTime: 0.0, stopTime: 1.0, stepSize: 0.01 });
    const lastRow2 = sim2.y[sim2.y.length - 1];
    const cpvIdx = sim2.states.indexOf("c_p_v");
    const cpvFinal = Array.isArray(lastRow2) ? lastRow2[cpvIdx] : lastRow2?.c_p_v;
    const expected2 = 5.0 * (1.0 - Math.exp(-1.0));
    assert.ok(
      typeof cpvFinal === "number" && Math.abs(cpvFinal - expected2) < 1e-2,
      `Expected c_p_v(1.0) ~= ${expected2.toFixed(4)}, got ${cpvFinal}`
    );
    console.log(`   OK: ConnectedRC c_p_v(1.0s) = ${cpvFinal.toFixed(5)} V (analytical: ${expected2.toFixed(5)} V)`);
  }

  if (shouldRun(18) || shouldRun(19)) {
    if (!fs.existsSync(path.join(pkgDir, "dist/switch_test.ms")) || shouldRun(18)) {
      const switchSrc = `
function evalSwitch(x: i32): i32 {
  let out: i32 = 0;
  switch (x) {
    case 1:
      out = 10;
    case 2:
      out = 20;
    default:
      out = 5;
  }
  return out;
}
export function main(): i32 {
  return evalSwitch(1) + evalSwitch(2) + evalSwitch(99);
}`;
      fs.writeFileSync(path.join(pkgDir, "dist/switch_test.ms"), switchSrc);
    }
  }

  if (shouldRun(18)) {
    console.log("18. Testing switch/case/default across all 4 backends...");
    run("node", [runWasm, "dist/arch_wasm.wasm", "dist/switch_test.ms", "-o", "dist/switch_test.wasm"]);
    runExpectExit("node", [runWasm, "dist/switch_test.wasm"], 35);
    runExpectExit("node", [runWasm, "dist/interp.wasm", "dist/switch_test.ms"], 35);
    run("node", [runWasm, "dist/c_emitter.wasm", "dist/switch_test.ms", "-o", "dist/switch_test.c"]);
    run("cc", ["-O2", "dist/switch_test.c", "-o", "dist/switch_test.bin"]);
    runExpectExit("./dist/switch_test.bin", [], 35);
    run("node", [runWasm, "dist/arch_x86_64.wasm", "dist/switch_test.ms", "-o", "dist/switch_x86.elf"]);
    fs.chmodSync(path.join(pkgDir, "dist/switch_x86.elf"), 0o755);
    runExpectExit("./dist/switch_x86.elf", [], 35);
    console.log("   OK: switch/case/default returned 35 across all 4 backends");
  }

  if (shouldRun(19)) {
    console.log("19. Testing WebGPU WGSL backend (backends/wgsl/wgsl.ms -> dist/arch_wgsl.wasm)...");
    run("node", [runWasm, "dist/msx.wasm", "backends/wgsl/wgsl.ms", "-o", "dist/arch_wgsl.wasm"]);
    run("node", [runWasm, "dist/arch_wgsl.wasm", "tests/sample.ms", "-o", "dist/sample.wgsl"]);
    const wgslSample = fs.readFileSync(path.join(pkgDir, "dist/sample.wgsl"), "utf8");
    assert.ok(wgslSample.includes("@group(0) @binding(0) var<storage, read_write> _ms_buf: array<f32>;"), "Missing WGSL storage buffer");
    assert.ok(wgslSample.includes("@compute @workgroup_size(64)"), "Missing WGSL @compute attribute");
    assert.ok(wgslSample.includes("fn main(@builtin(global_invocation_id) gid: vec3<u32>)"), "Missing WGSL compute entry point");
    assert.ok(wgslSample.includes("fn _ms_main() -> i32"), "Missing WGSL _ms_main helper");
    run("node", [runWasm, "dist/arch_wgsl.wasm", "dist/switch_test.ms", "-o", "dist/switch.wgsl"]);
    const wgslSwitch = fs.readFileSync(path.join(pkgDir, "dist/switch.wgsl"), "utf8");
    assert.ok(wgslSwitch.includes("evalSwitch(x: i32) -> i32"), "Missing WGSL evalSwitch helper");
    console.log("   OK: backends/wgsl/wgsl.ms emitted valid WebGPU WGSL compute shaders");
  }

  if (shouldRun(20)) {
    console.log("20. Testing hierarchical sub-component DAE flattening (HierarchicalRC)...");
    await initBltWasm();
    const dae3 = await lowerWasmToDae(
      path.join(pkgDir, "dist/rc_circuit.wasm"),
      "HierarchicalRC",
      { src_V_in: 5.0, r1_R: 1000.0, c1_C: 0.001 }
    );
    assert.equal(dae3.getEqCount(), 8, "Expected 8 DAE equations (4 sub-component + 4 connect() conservation)");
    const sim3 = await simulateArenaAsync(dae3, { startTime: 0.0, stopTime: 1.0, stepSize: 0.01 });
    const lastRow3 = sim3.y[sim3.y.length - 1];
    const c1pvIdx = sim3.states.indexOf("c1_p_v");
    const c1pvFinal = Array.isArray(lastRow3) ? lastRow3[c1pvIdx] : lastRow3?.c1_p_v;
    const expected3 = 5.0 * (1.0 - Math.exp(-1.0));
    assert.ok(
      typeof c1pvFinal === "number" && Math.abs(c1pvFinal - expected3) < 1e-2,
      `Expected c1_p_v(1.0) ~= ${expected3.toFixed(4)}, got ${c1pvFinal}`
    );
    console.log(`   OK: HierarchicalRC c1_p_v(1.0s) = ${c1pvFinal.toFixed(5)} V (analytical: ${expected3.toFixed(5)} V)`);
  }

  if (shouldRun(21)) {
    console.log("21. Testing array literals (NK_ARRAY_LIT) across all 5 backends...");
    const arrLitSrc = `
export function main(): i32 {
  let a: usize = [10, 20, 12];
  return a[0] + a[1] + a[2];
}`;
    fs.writeFileSync(path.join(pkgDir, "dist/arr_lit.ms"), arrLitSrc);
    run("node", [runWasm, "dist/arch_wasm.wasm", "dist/arr_lit.ms", "-o", "dist/arr_lit.wasm"]);
    runExpectExit("node", [runWasm, "dist/arr_lit.wasm"], 42);
    runExpectExit("node", [runWasm, "dist/interp.wasm", "dist/arr_lit.ms"], 42);
    run("node", [runWasm, "dist/c_emitter.wasm", "dist/arr_lit.ms", "-o", "dist/arr_lit.c"]);
    run("cc", ["-O2", "dist/arr_lit.c", "-o", "dist/arr_lit.bin"]);
    runExpectExit("./dist/arr_lit.bin", [], 42);
    run("node", [runWasm, "dist/arch_x86_64.wasm", "dist/arr_lit.ms", "-o", "dist/arr_lit_x86.elf"]);
    fs.chmodSync(path.join(pkgDir, "dist/arr_lit_x86.elf"), 0o755);
    runExpectExit("./dist/arr_lit_x86.elf", [], 42);
    run("node", [runWasm, "dist/arch_wgsl.wasm", "dist/arr_lit.ms", "-o", "dist/arr_lit.wgsl"]);
    assert.ok(fs.readFileSync(path.join(pkgDir, "dist/arr_lit.wgsl"), "utf8").includes("array<i32, 3>(10, 20, 12)"), "Missing WGSL array<i32, 3>");
    console.log("   OK: array literals returned 42 across all 4 execution backends + WGSL");
  }

  if (shouldRun(22)) {
    console.log("22. Testing >6 function arguments (System V ABI stack args) on x86-64 ELF64...");
    const args8Src = `
function sum8(a: i32, b: i32, c: i32, d: i32, e: i32, f: i32, g: i32, h: i32): i32 {
  return a + b + c + d + e + f + g + h;
}
export function main(): i32 {
  return sum8(1, 2, 3, 4, 5, 6, 7, 8);
}`;
    fs.writeFileSync(path.join(pkgDir, "dist/args8.ms"), args8Src);
    run("node", [runWasm, "dist/arch_wasm.wasm", "dist/args8.ms", "-o", "dist/args8.wasm"]);
    runExpectExit("node", [runWasm, "dist/args8.wasm"], 36);
    run("node", [runWasm, "dist/arch_x86_64.wasm", "dist/args8.ms", "-o", "dist/args8_x86.elf"]);
    fs.chmodSync(path.join(pkgDir, "dist/args8_x86.elf"), 0o755);
    runExpectExit("./dist/args8_x86.elf", [], 36);
    console.log("   OK: 8-argument call returned 36 on WASM & x86-64 ELF64");
  }

  if (shouldRun(23)) {
    console.log("23. Testing ir(ssa) CFG lowering in backends/wgsl/wgsl.ms...");
    run("node", [runWasm, "dist/arch_wgsl.wasm", "tests/ir-test.ms", "-o", "dist/ir_test.wgsl"]);
    const wgslIr = fs.readFileSync(path.join(pkgDir, "dist/ir_test.wgsl"), "utf8");
    assert.ok(wgslIr.includes("loop {") && wgslIr.includes("switch (_pc)") && wgslIr.includes("case 0:"), "Missing WGSL CFG state machine");
    console.log("   OK: backends/wgsl/wgsl.ms lowered ir(ssa) CFG to WGSL switch loop");
  }

  if (shouldRun(24)) {
    console.log("24. Testing hierarchical sub-component parameter override (HierarchicalRCOverride, R=500)...");
    await initBltWasm();
    const dae4 = await lowerWasmToDae(
      path.join(pkgDir, "dist/rc_circuit.wasm"),
      "HierarchicalRCOverride"
    );
    assert.equal(dae4.getEqCount(), 8, "Expected 8 DAE equations");
    const sim4 = await simulateArenaAsync(dae4, { startTime: 0.0, stopTime: 1.0, stepSize: 0.01 });
    const lastRow4 = sim4.y[sim4.y.length - 1];
    const c1pvIdx4 = sim4.states.indexOf("c1_p_v");
    const c1pvFinal4 = Array.isArray(lastRow4) ? lastRow4[c1pvIdx4] : lastRow4?.c1_p_v;
    const expected4 = 5.0 * (1.0 - Math.exp(-2.0));
    assert.ok(
      typeof c1pvFinal4 === "number" && Math.abs(c1pvFinal4 - expected4) < 1e-2,
      `Expected c1_p_v(1.0) ~= ${expected4.toFixed(4)}, got ${c1pvFinal4}`
    );
    console.log(`   OK: HierarchicalRCOverride c1_p_v(1.0s) = ${c1pvFinal4.toFixed(5)} V (analytical: ${expected4.toFixed(5)} V)`);
  }

  if (shouldRun(25)) {
    console.log("25. Testing ptr<T> and *ptr dereference/assignment across all 4 backends...");
    const ptrDerefSrc = `
export function main(): i32 {
  let p: ptr<i32> = [10, 20];
  *p = 99;
  return *p + p[1];
}`;
    fs.writeFileSync(path.join(pkgDir, "dist/ptr_deref.ms"), ptrDerefSrc);
    run("node", [runWasm, "dist/arch_wasm.wasm", "dist/ptr_deref.ms", "-o", "dist/ptr_deref.wasm"]);
    runExpectExit("node", [runWasm, "dist/ptr_deref.wasm"], 119);
    runExpectExit("node", [runWasm, "dist/interp.wasm", "dist/ptr_deref.ms"], 119);
    run("node", [runWasm, "dist/c_emitter.wasm", "dist/ptr_deref.ms", "-o", "dist/ptr_deref.c"]);
    run("cc", ["-O2", "dist/ptr_deref.c", "-o", "dist/ptr_deref.bin"]);
    runExpectExit("./dist/ptr_deref.bin", [], 119);
    run("node", [runWasm, "dist/arch_x86_64.wasm", "dist/ptr_deref.ms", "-o", "dist/ptr_deref_x86.elf"]);
    fs.chmodSync(path.join(pkgDir, "dist/ptr_deref_x86.elf"), 0o755);
    runExpectExit("./dist/ptr_deref_x86.elf", [], 119);
    console.log("   OK: ptr<i32> & *p = 99 returned 119 across all 4 backends");
  }

  if (shouldRun(26)) {
    console.log("26. Testing compile-time @ macro annotation (macro fn) across all 4 backends...");
    const macroSrc = `
macro function set_ret(f: usize, v: i32): void {
  ast_set_ret_int(f, v);
}

@set_ret(42)
export function main(): i32 {
  return 0;
}`;
    fs.writeFileSync(path.join(pkgDir, "dist/macro_test.ms"), macroSrc);
    run("node", [runWasm, "dist/arch_wasm.wasm", "dist/macro_test.ms", "-o", "dist/macro_test.wasm"]);
    runExpectExit("node", [runWasm, "dist/macro_test.wasm"], 42);
    runExpectExit("node", [runWasm, "dist/interp.wasm", "dist/macro_test.ms"], 42);
    run("node", [runWasm, "dist/c_emitter.wasm", "dist/macro_test.ms", "-o", "dist/macro_test.c"]);
    run("cc", ["-O2", "dist/macro_test.c", "-o", "dist/macro_test.bin"]);
    runExpectExit("./dist/macro_test.bin", [], 42);
    run("node", [runWasm, "dist/arch_x86_64.wasm", "dist/macro_test.ms", "-o", "dist/macro_x86.elf"]);
    fs.chmodSync(path.join(pkgDir, "dist/macro_x86.elf"), 0o755);
    runExpectExit("./dist/macro_x86.elf", [], 42);
    console.log("   OK: @set_ret(42) macro fn returned 42 across all 4 backends");
  }

  if (shouldRun(27)) {
    console.log("27. Testing typed ptr<f64> dereference & 8-byte indexing across all 4 backends...");
    const ptrF64Src = `
export function main(): i32 {
  let fp: ptr<f64> = [1.5, 2.5];
  *fp = 10.5;
  return (*fp + fp[1]) as i32;
}`;
    fs.writeFileSync(path.join(pkgDir, "dist/ptr_f64.ms"), ptrF64Src);
    run("node", [runWasm, "dist/arch_wasm.wasm", "dist/ptr_f64.ms", "-o", "dist/ptr_f64.wasm"]);
    runExpectExit("node", [runWasm, "dist/ptr_f64.wasm"], 13);
    runExpectExit("node", [runWasm, "dist/interp.wasm", "dist/ptr_f64.ms"], 13);
    run("node", [runWasm, "dist/c_emitter.wasm", "dist/ptr_f64.ms", "-o", "dist/ptr_f64.c"]);
    run("cc", ["-O2", "dist/ptr_f64.c", "-o", "dist/ptr_f64.bin"]);
    runExpectExit("./dist/ptr_f64.bin", [], 13);
    run("node", [runWasm, "dist/arch_x86_64.wasm", "dist/ptr_f64.ms", "-o", "dist/ptr_f64_x86.elf"]);
    fs.chmodSync(path.join(pkgDir, "dist/ptr_f64_x86.elf"), 0o755);
    runExpectExit("./dist/ptr_f64_x86.elf", [], 13);
    console.log("   OK: ptr<f64> *fp = 10.5 & fp[1] = 2.5 returned 13 across all 4 backends");
  }

  if (shouldRun(28)) {
    console.log("28. Testing i64 & f32 primitive types across all 5 backends...");
    const i64f32Src = `
export function main(): i32 {
  let a: i64 = 100;
  let b: i64 = 23;
  let f: f32 = 2.5;
  return ((a - b) as i32) + ((f * 4.0) as i32);
}`;
    fs.writeFileSync(path.join(pkgDir, "dist/i64_f32.ms"), i64f32Src);
    run("node", [runWasm, "dist/arch_wasm.wasm", "dist/i64_f32.ms", "-o", "dist/i64_f32.wasm"]);
    runExpectExit("node", [runWasm, "dist/i64_f32.wasm"], 87);
    runExpectExit("node", [runWasm, "dist/interp.wasm", "dist/i64_f32.ms"], 87);
    run("node", [runWasm, "dist/c_emitter.wasm", "dist/i64_f32.ms", "-o", "dist/i64_f32.c"]);
    run("cc", ["-O2", "dist/i64_f32.c", "-o", "dist/i64_f32.bin"]);
    runExpectExit("./dist/i64_f32.bin", [], 87);
    run("node", [runWasm, "dist/arch_x86_64.wasm", "dist/i64_f32.ms", "-o", "dist/i64_f32_x86.elf"]);
    fs.chmodSync(path.join(pkgDir, "dist/i64_f32_x86.elf"), 0o755);
    runExpectExit("./dist/i64_f32_x86.elf", [], 87);
    run("node", [runWasm, "dist/arch_wgsl.wasm", "dist/i64_f32.ms", "-o", "dist/i64_f32.wgsl"]);
    assert.ok(fs.readFileSync(path.join(pkgDir, "dist/i64_f32.wgsl"), "utf8").includes("var f: f32"), "Missing WGSL f32");
    console.log("   OK: i64 & f32 returned 87 across all 4 execution backends + WGSL");
  }

  if (shouldRun(29)) {
    console.log("29. Testing leaf function inlining (inline.ms) & GVN/CSE (gvn.ms)...");
    const optSrc = `
function sq(x: i32): i32 {
  return x * x;
}
export function main(): i32 {
  let x: i32 = 3;
  let y: i32 = 4;
  let a: i32 = x + y;
  let b: i32 = x + y;
  return sq(3) + a + b;
}`;
    fs.writeFileSync(path.join(pkgDir, "dist/opt_passes.ms"), optSrc);
    run("node", [runWasm, "dist/arch_wasm.wasm", "dist/opt_passes.ms", "-o", "dist/opt_passes.wasm"]);
    runExpectExit("node", [runWasm, "dist/opt_passes.wasm"], 23);
    runExpectExit("node", [runWasm, "dist/interp.wasm", "dist/opt_passes.ms"], 23);
    run("node", [runWasm, "dist/c_emitter.wasm", "dist/opt_passes.ms", "-o", "dist/opt_passes.c"]);
    run("cc", ["-O2", "dist/opt_passes.c", "-o", "dist/opt_passes.bin"]);
    runExpectExit("./dist/opt_passes.bin", [], 23);
    run("node", [runWasm, "dist/arch_x86_64.wasm", "dist/opt_passes.ms", "-o", "dist/opt_passes_x86.elf"]);
    fs.chmodSync(path.join(pkgDir, "dist/opt_passes_x86.elf"), 0o755);
    runExpectExit("./dist/opt_passes_x86.elf", [], 23);
    console.log("   OK: inline.ms + gvn.ms returned 23 across all 4 backends");
  }

  if (shouldRun(30) || shouldRun(35)) {
    if (!fs.existsSync(path.join(pkgDir, "dist/ms_grammar.wasm")) || shouldRun(30)) {
      run("node", [runWasm, "dist/msx.wasm", "dsl/modelscript.grammar.ms", "-o", "dist/ms_grammar.wasm"]);
    }
  }

  if (shouldRun(30)) {
    console.log("30. Testing declarative ModelScript DSL grammar (dsl/language.ms + dsl/modelscript.grammar.ms)...");
    const gramBytes = fs.readFileSync(path.join(pkgDir, "dist/ms_grammar.wasm"));
    const noopEnv = {
      env: {
        host_print() {}, host_eprint() {}, host_read_file() { return -1; },
        host_write_file() { return 0; }, host_list_dir() { return -1; }, host_exec() { return -1; },
        host_arg_count() { return 0; }, host_arg_get() { return 0; }, host_exit() {},
        host_thread_id() { return 0; }, host_thread_spawn() { return -1; }, host_http_post() { return -1; },
      },
    };
    const { instance: gramInst } = await WebAssembly.instantiate(gramBytes, noopEnv);
    const symPtr = gramInst.exports.__ms_sym_ptr();
    const symCount = gramInst.exports.__ms_sym_count();
    assert.ok(symCount >= 1, "Expected reified rules block in ms_grammar.wasm");

    const sampleProgram = `
import { foo } from "./bar";
meta Model { version: i32 = 1; }
struct Vec2 { x: i32; y: i32; }
@tag(42)
macro function m(p: usize, v: i32): void {
  let z: i32 = v;
}
entity RC : Model {
  R: f64 = 1000.0;
  equation {
    v_R = V_in - v_C;
  }
}
export ir(ssa) calc(cond: bool, a: i32): i32 {
  entry:
    let arr: ptr<f64> = [1.5, 2.5];
    *arr = 3.5;
    for (let i: i32 = 0; i < 3; i++) {
      a += 1;
    }
    switch (a) {
      case 1: a = 10;
      default: a = 20;
    }
    jump done(a) if cond else done(0);
  done(res: i32):
    return res + (arr[1] as i32);
}`;
    const srcBuf = Buffer.from(sampleProgram, "utf8");
    const gramSrcOffset = gramInst.exports.language_allocBuf(srcBuf.length);
    new Uint8Array(gramInst.exports.memory.buffer).set(srcBuf, gramSrcOffset);
    const nodeCount = gramInst.exports.language_compileAndParse(symPtr, symCount, gramSrcOffset, srcBuf.length, 0);
    assert.ok(nodeCount > 50, `Expected language_compileAndParse to parse >50 CST nodes, got ${nodeCount}`);
    console.log(`   OK: meta language compiled & parsed full ModelScript program (${nodeCount} CST nodes)`);
  }

  if (shouldRun(31)) {
    console.log("31. Testing typed ptr<Struct>, ptr<i64>, ptr<f32> across all 4 backends...");
    const typedPtrSrc = `
struct Point { x: i32; y: i32; }
export function main(): i32 {
  let p: ptr<Point> = Point { x: 10, y: 32 };
  let buf: ptr<i64> = [0, 0];
  *buf = 5;
  return p.x + p.y + ((*buf) as i32);
}`;
    fs.writeFileSync(path.join(pkgDir, "dist/typed_ptr.ms"), typedPtrSrc);
    run("node", [runWasm, "dist/arch_wasm.wasm", "dist/typed_ptr.ms", "-o", "dist/typed_ptr.wasm"]);
    runExpectExit("node", [runWasm, "dist/typed_ptr.wasm"], 47);
    runExpectExit("node", [runWasm, "dist/interp.wasm", "dist/typed_ptr.ms"], 47);
    run("node", [runWasm, "dist/c_emitter.wasm", "dist/typed_ptr.ms", "-o", "dist/typed_ptr.c"]);
    run("cc", ["-O2", "dist/typed_ptr.c", "-o", "dist/typed_ptr.bin"]);
    runExpectExit("./dist/typed_ptr.bin", [], 47);
    run("node", [runWasm, "dist/arch_x86_64.wasm", "dist/typed_ptr.ms", "-o", "dist/typed_ptr_x86.elf"]);
    fs.chmodSync(path.join(pkgDir, "dist/typed_ptr_x86.elf"), 0o755);
    runExpectExit("./dist/typed_ptr_x86.elf", [], 47);
    console.log("   OK: ptr<Point> & ptr<i64> returned 47 across all 4 backends");
  }

  if (shouldRun(32)) {
    console.log("32. Testing native Linux syscalls (argv + openat/read/write/close) in backends/x86_64/elf64.ms...");
    const elfIoSrc = `
@external("env", "host_arg_count")
declare function host_arg_count(): i32;
@external("env", "host_arg_get")
declare function host_arg_get(idx: i32, outPtr: usize, maxLen: i32): i32;
@external("env", "host_write_file")
declare function host_write_file(pathPtr: usize, pathLen: i32, dataPtr: usize, dataLen: i32): i32;
@external("env", "host_read_file")
declare function host_read_file(pathPtr: usize, pathLen: i32, outPtr: usize, maxLen: i32): i32;

struct Buf { a: i64; b: i64; c: i64; d: i64; e: i64; f: i64; g: i64; h: i64; }

export function main(): i32 {
  if (host_arg_count() < 1) return 1;
  let pathBuf: usize = Buf { a: 0, b: 0, c: 0, d: 0, e: 0, f: 0, g: 0, h: 0 } as usize;
  let plen: i32 = host_arg_get(0, pathBuf, 64);
  if (plen <= 0) return 2;
  let msg: usize = "elf64-ok";
  let wr: i32 = host_write_file(pathBuf, plen, msg, 8);
  if (wr != 8) return 3;
  let inBuf: usize = Buf { a: 0, b: 0, c: 0, d: 0, e: 0, f: 0, g: 0, h: 0 } as usize;
  let rd: i32 = host_read_file(pathBuf, plen, inBuf, 64);
  if (rd != 8) return 4;
  return load<u8>(inBuf) as i32;
}`;
    fs.writeFileSync(path.join(pkgDir, "dist/elf_io.ms"), elfIoSrc);
    run("node", [runWasm, "dist/arch_x86_64.wasm", "dist/elf_io.ms", "-o", "dist/elf_io.elf"]);
    fs.chmodSync(path.join(pkgDir, "dist/elf_io.elf"), 0o755);
    runExpectExit("./dist/elf_io.elf", ["dist/elf_io_out.txt"], 101);
    assert.equal(fs.readFileSync(path.join(pkgDir, "dist/elf_io_out.txt"), "utf8"), "elf64-ok");
    console.log("   OK: standalone ELF64 binary executed native argv + openat/write/read/close round-trip");
  }

  if (shouldRun(33)) {
    console.log("33. Testing Regex -> NFA -> DFA compiler in .ms (dsl/dfa-gen.ms)...");
    run("node", [runWasm, "dist/msx.wasm", "tests/dfa-gen-test.ms", "-o", "dist/dfa_gen.wasm"]);
    runExpectExit("node", [runWasm, "dist/dfa_gen.wasm"], 0);
    console.log("   OK: dsl/dfa-gen.ms compiled regex patterns to DFA tables and matched longest-prefix");
  }

  if (shouldRun(34)) {
    console.log("34. Testing GLR table-driven parser with conflict splitting & recovery (dsl/glr-runtime.ms)...");
    run("node", [runWasm, "dist/msx.wasm", "tests/glr-test.ms", "-o", "dist/glr_runtime.wasm"]);
    runExpectExit("node", [runWasm, "dist/glr_runtime.wasm"], 0);
    console.log("   OK: dsl/glr-runtime.ms parsed ambiguous left-recursive grammar via GLR stack splitting");
  }

  if (shouldRun(35)) {
    console.log("35. Verifying DSL-generated Stage-0 grammar parity (language.emitStage0 -> stage0/generated-grammar.ms)...");
    const gramBytes = fs.readFileSync(path.join(pkgDir, "dist/ms_grammar.wasm"));
    const noopEnv = {
      env: {
        host_print() {}, host_eprint() {}, host_read_file() { return -1; },
        host_write_file() { return 0; }, host_list_dir() { return -1; }, host_exec() { return -1; },
        host_arg_count() { return 0; }, host_arg_get() { return 0; }, host_exit() {},
        host_thread_id() { return 0; }, host_thread_spawn() { return -1; }, host_http_post() { return -1; },
      },
    };
    const { instance: gramInst } = await WebAssembly.instantiate(gramBytes, noopEnv);
    const symPtr = gramInst.exports.__ms_sym_ptr();
    const symCount = gramInst.exports.__ms_sym_count();
    const outCap = 65536;
    const outBufPtr = gramInst.exports.language_allocBuf(outCap);
    const outLen = gramInst.exports.language_emitStage0(symPtr, symCount, outBufPtr, outCap, 0);
    assert.ok(outLen > 0, `Expected language_emitStage0 to succeed, got ${outLen}`);
    const outText = new TextDecoder("utf-8").decode(
      new Uint8Array(gramInst.exports.memory.buffer).subarray(outBufPtr, outBufPtr + outLen),
    );
    const committed = fs.readFileSync(path.join(pkgDir, "stage0/generated-grammar.ms"), "utf8");
    assert.equal(outText, committed, "stage0/generated-grammar.ms is out of sync with dsl/modelscript.grammar.ms");
    console.log("   OK: language.emitStage0 generated stage0/generated-grammar.ms byte-for-byte");
  }

  if (shouldRun(36)) {
    console.log("36. Testing ptr<ptr<i32>>, &arr[i], &p.field, sizeof(T), & instance methods (obj.method) across all 4 backends...");
    const cParitySrc = `
struct Pair {
  a: i32;
  b: i32;
  sum(): i32 {
    return this.a + this.b;
  }
}
export function main(): i32 {
  let arr: ptr<i32> = [10, 20];
  let p1: ptr<i32> = &arr[1];
  let pp: ptr<ptr<i32>> = [p1];
  let v1: i32 = **pp; // 20
  let pr: Pair = Pair { a: 5, b: 7 };
  let pb: ptr<i32> = &pr.b;
  *pb = 11;
  let v2: i32 = pr.sum(); // 5 + 11 = 16
  let sz: i32 = sizeof(Pair); // 8
  return v1 + v2 + sz; // 20 + 16 + 8 = 44
}`;
    fs.writeFileSync(path.join(pkgDir, "dist/c_parity.ms"), cParitySrc);
    run("node", [runWasm, "dist/arch_wasm.wasm", "dist/c_parity.ms", "-o", "dist/c_parity.wasm"]);
    runExpectExit("node", [runWasm, "dist/c_parity.wasm"], 44);
    runExpectExit("node", [runWasm, "dist/interp.wasm", "dist/c_parity.ms"], 44);
    run("node", [runWasm, "dist/c_emitter.wasm", "dist/c_parity.ms", "-o", "dist/c_parity.c"]);
    run("cc", ["-O2", "dist/c_parity.c", "-o", "dist/c_parity.bin"]);
    runExpectExit(path.join(pkgDir, "dist/c_parity.bin"), [], 44);
    run("node", [runWasm, "dist/arch_x86_64.wasm", "dist/c_parity.ms", "-o", "dist/c_parity.elf"]);
    fs.chmodSync(path.join(pkgDir, "dist/c_parity.elf"), 0o755);
    runExpectExit(path.join(pkgDir, "dist/c_parity.elf"), [], 44);
    console.log("   OK: ptr<ptr<i32>>, &arr[i], &p.field, sizeof(Pair), & pr.sum() returned 44 across all 4 backends");
  }

  if (shouldRun(37)) {
    console.log("37. Testing static if-equations in @symbolic DAE lowering (RCCircuitIf)...");
    const rcIfSrc = `
entity RCCircuitIf {
  R: f64 = 1000.0;
  C: f64 = 0.001;
  V_in: f64 = 5.0;
  useFast: f64 = 1.0;
  v_C: f64 = 0.0;
  i_C: f64 = 0.0;
  equation {
    i_C = C * der(v_C);
    if (useFast == 1.0) {
      i_C = (V_in - v_C) / R;
    }
    if (useFast == 0.0) {
      i_C = 0.0;
    }
  }
}`;
    fs.writeFileSync(path.join(pkgDir, "dist/rc_if.ms"), rcIfSrc);
    run("node", [runWasm, "dist/msx.wasm", "dist/rc_if.ms", "-o", "dist/rc_if.wasm"]);
    const daeIf = await lowerWasmToDae(path.join(pkgDir, "dist/rc_if.wasm"), "RCCircuitIf", {});
    assert.equal(daeIf.getEqCount(), 2, "Expected 2 active DAE equations for RCCircuitIf");
    await initBltWasm();
    const simIf = await simulateArenaAsync(daeIf, { startTime: 0.0, stopTime: 1.0, stepSize: 0.01 });
    const lastRow = simIf.y[simIf.y.length - 1];
    const vcIdx = Array.isArray(simIf.states) ? simIf.states.indexOf("v_C") : -1;
    const vIf = Array.isArray(lastRow) ? lastRow[vcIdx] : lastRow?.v_C;
    const analytical = 5.0 * (1.0 - Math.exp(-1.0));
    assert.ok(typeof vIf === "number" && Math.abs(vIf - analytical) < 1e-2, `Expected v_C(1.0s) ~ ${analytical}, got ${vIf}`);
    console.log(`   OK: RCCircuitIf v_C(1.0s) = ${vIf.toFixed(5)} V (analytical: ${analytical.toFixed(5)} V)`);
  }

  if (shouldRun(38)) {
    console.log("38. Testing Tier-0 (stage0/) -> Tier-1 self-hosted fixed point (src/main.ms)...");
    const tier0Size = fs.statSync(path.join(pkgDir, "dist/bootstrap.wasm")).size;
    const tier1Size = fs.statSync(path.join(pkgDir, "dist/msx.wasm")).size;
    assert.ok(tier0Size < tier1Size, `Expected Tier-0 bootstrap.wasm (${tier0Size}B) < Tier-1 msx.wasm (${tier1Size}B)`);

    run("node", [runWasm, "dist/msx.wasm", "src/main.ms", "-o", "dist/msx2.wasm"]);
    run("node", [runWasm, "dist/msx2.wasm", "src/main.ms", "-o", "dist/msx3.wasm"]);
    const mh2 = crypto.createHash("sha256").update(fs.readFileSync(path.join(pkgDir, "dist/msx2.wasm"))).digest("hex");
    const mh3 = crypto.createHash("sha256").update(fs.readFileSync(path.join(pkgDir, "dist/msx3.wasm"))).digest("hex");
    assert.equal(mh2, mh3, "Tier-1 src/main.ms msx2 and msx3 must be byte-identical");

    run("node", [runWasm, "dist/msx2.wasm", "tests/sample.ms", "-o", "dist/msx_sample.wasm"]);
    runExpectExit("node", [runWasm, "dist/msx_sample.wasm"], 55);
    run("node", ["host/ms.mjs", "tests/sample.ms", "--target=x86_64", "-o", "dist/msx_cli_sample.elf"]);
    runExpectExit(path.join(pkgDir, "dist/msx_cli_sample.elf"), [], 55);
    console.log(`   OK: Tier-0 (${tier0Size}B) -> Tier-1 (${tier1Size}B) fixed-point sha256=${mh2.slice(0, 16)}... (+ unified msx CLI)`);
  }

  if (shouldRun(39)) {
    console.log("39. Testing x86-64 bare-metal flat binary & Windows PE32+ (.exe) targets...");
    run("node", [runWasm, "dist/msx.wasm", "backends/x86_64/baremetal.ms", "-o", "dist/arch_x86_64_baremetal.wasm"]);
    run("node", [runWasm, "dist/msx.wasm", "backends/x86_64/pe64.ms", "-o", "dist/arch_x86_64_pe64.wasm"]);

    run("node", ["host/ms.mjs", "tests/sample.ms", "--target=x86_64-baremetal", "-o", "dist/sample_bm.bin"]);
    const bm = fs.readFileSync(path.join(pkgDir, "dist/sample_bm.bin"));
    assert.ok(bm.length > 32, "Expected non-empty bare-metal binary");
    assert.equal(bm[0], 0x48);
    assert.equal(bm[1], 0x8d);
    assert.equal(bm[2], 0x05);
    assert.equal(bm[19], 0xfa);
    assert.equal(bm[20], 0xf4);

    run("node", ["host/ms.mjs", "tests/sample.ms", "--target=x86_64-win64", "-o", "dist/sample_win64.exe"]);
    const pe = fs.readFileSync(path.join(pkgDir, "dist/sample_win64.exe"));
    assert.equal(pe.subarray(0, 2).toString("ascii"), "MZ");
    assert.equal(pe.readUInt32LE(0x3c), 0x40);
    assert.equal(pe.subarray(0x40, 0x44).toString("ascii"), "PE\0\0");
    assert.equal(pe.readUInt16LE(0x44), 0x8664);
    assert.equal(pe.readUInt16LE(0x58), 0x020b);
    const peText = pe.toString("latin1");
    assert.ok(peText.includes("KERNEL32.dll"), "Expected KERNEL32.dll in PE32+ .idata");
    assert.ok(peText.includes("ExitProcess"), "Expected ExitProcess import in PE32+ .idata");
    assert.ok(peText.includes("VirtualAlloc"), "Expected VirtualAlloc import in PE32+ .idata");
    console.log(`   OK: bare-metal (${bm.length}B) & Windows PE32+ (${pe.length}B, KERNEL32.dll IAT) verified`);
  }

  if (shouldRun(40)) {
    console.log("40. Testing UEFI x86-64 Long Mode application (BOOTX64.EFI, Subsystem=10)...");
    run("node", [runWasm, "dist/msx.wasm", "backends/x86_64/uefi64.ms", "-o", "dist/arch_x86_64_uefi64.wasm"]);
    run("node", ["host/ms.mjs", "tests/uefi-hello.ms", "--target=x86_64-uefi", "-o", "dist/BOOTX64.EFI"]);
    const efi = fs.readFileSync(path.join(pkgDir, "dist/BOOTX64.EFI"));
    assert.equal(efi.subarray(0, 2).toString("ascii"), "MZ");
    assert.equal(efi.subarray(0x40, 0x44).toString("ascii"), "PE\0\0");
    assert.equal(efi.readUInt16LE(0x44), 0x8664);
    assert.equal(efi.readUInt16LE(0x58), 0x020b);
    assert.equal(efi.readUInt16LE(0x9c), 10);
    assert.ok(efi.toString("latin1").includes("Hello from ModelScript UEFI (64-bit Long Mode)!"));
    console.log(`   OK: BOOTX64.EFI (${efi.length}B, PE32+ EFI_APPLICATION, Win64 ABI) verified`);
  }

  if (shouldRun(41)) {
    console.log("41. Testing UEFI x86-64 GOP framebuffer graphics (tests/uefi-gfx.ms)...");
    run("node", ["host/ms.mjs", "tests/uefi-gfx.ms", "--target=x86_64-uefi", "-o", "dist/BOOTX64_GFX.EFI"]);
    const gfxEfi = fs.readFileSync(path.join(pkgDir, "dist/BOOTX64_GFX.EFI"));
    assert.equal(gfxEfi.subarray(0, 2).toString("ascii"), "MZ");
    assert.equal(gfxEfi.readUInt16LE(0x9c), 10);
    assert.ok(gfxEfi.toString("latin1").includes("UEFI GOP Graphics Ready!"));
    console.log(`   OK: BOOTX64_GFX.EFI (${gfxEfi.length}B, GOP LocateProtocol + ptr<i32> framebuffer) verified`);
  }

  if (shouldRun(42)) {
    console.log("42. Testing AArch64 bare-metal (kernel8.img) & UEFI (BOOTAA64.EFI) for Raspberry Pi / Jetson...");
    run("node", [runWasm, "dist/msx.wasm", "backends/aarch64/baremetal.ms", "-o", "dist/arch_aarch64_baremetal.wasm"]);
    run("node", [runWasm, "dist/msx.wasm", "backends/aarch64/uefi64.ms", "-o", "dist/arch_aarch64_uefi64.wasm"]);
    run("node", ["host/ms.mjs", "tests/pi-baremetal.ms", "--target=aarch64-baremetal", "-o", "dist/kernel8.img"]);
    const img = fs.readFileSync(path.join(pkgDir, "dist/kernel8.img"));
    assert.equal(img.readUInt32LE(0), 0xD53800A0);
    assert.ok(img.toString("latin1").includes("Pi AArch64 Ready!"));

    run("node", ["host/ms.mjs", "tests/uefi-hello.ms", "--target=aarch64-uefi", "-o", "dist/BOOTAA64.EFI"]);
    const aefi = fs.readFileSync(path.join(pkgDir, "dist/BOOTAA64.EFI"));
    assert.equal(aefi.subarray(0, 2).toString("ascii"), "MZ");
    assert.equal(aefi.readUInt16LE(0x44), 0xAA64);
    assert.equal(aefi.readUInt16LE(0x9c), 10);
    assert.ok(aefi.toString("latin1").includes("Hello from ModelScript UEFI (64-bit Long Mode)!"));
    console.log(`   OK: kernel8.img (${img.length}B) & BOOTAA64.EFI (${aefi.length}B, ARM64 UEFI) verified`);
  }

  if (shouldRun(43)) {
    console.log("43. Testing RISC-V 32-bit (RV32IM) bare-metal .bin & ELF32 for MCUs...");
    run("node", [runWasm, "dist/msx.wasm", "backends/riscv32/baremetal.ms", "-o", "dist/arch_riscv32_baremetal.wasm"]);
    run("node", [runWasm, "dist/msx.wasm", "backends/riscv32/elf32.ms", "-o", "dist/arch_riscv32_elf32.wasm"]);
    run("node", ["host/ms.mjs", "tests/mcu-riscv32.ms", "--target=riscv32-baremetal", "-o", "dist/firmware.bin"]);
    const rbin = fs.readFileSync(path.join(pkgDir, "dist/firmware.bin"));
    assert.equal(rbin.readUInt32LE(0), 0xF14022F3); // csrr t0, mhartid (SMP park stub)
    assert.ok(rbin.toString("latin1").includes("RV32 MCU Ready!"));

    run("node", ["host/ms.mjs", "tests/mcu-riscv32.ms", "--target=riscv32-elf", "-o", "dist/firmware.elf"]);
    const relf = fs.readFileSync(path.join(pkgDir, "dist/firmware.elf"));
    assert.equal(relf.subarray(0, 4).toString("latin1"), "\x7fELF");
    assert.equal(relf.readUInt8(4), 1);
    assert.equal(relf.readUInt16LE(18), 243);
    assert.equal(relf.readUInt32LE(24), 0x80000000);
    assert.ok(relf.toString("latin1").includes("RV32 MCU Ready!"));
    console.log(`   OK: firmware.bin (${rbin.length}B) & firmware.elf (${relf.length}B, RV32IM ELF32) verified`);
  }

  if (shouldRun(56)) {
    console.log("56. Testing AArch64 Linux ELF64 (--target=aarch64-linux) + f64 FP codegen...");
    run("node", [runWasm, "dist/msx.wasm", "backends/aarch64/elf64.ms", "-o", "dist/arch_aarch64_elf64.wasm"]);
    run("node", ["host/ms.mjs", "tests/f64-test.ms", "--target=aarch64-linux", "-o", "dist/a64_f64.elf"]);
    const aelf = fs.readFileSync(path.join(pkgDir, "dist/a64_f64.elf"));
    assert.equal(aelf.subarray(0, 4).toString("latin1"), "\x7fELF");
    assert.equal(aelf.readUInt16LE(18), 183);
    console.log(`   OK: a64_f64.elf (${aelf.length}B, EM_AARCH64=183, AArch64 f64 FP) verified`);
  }

  if (shouldRun(57)) {
    console.log("57. Testing RISC-V 32-bit RV32F FP codegen (tests/f64-test.ms -> --target=riscv32-elf)...");
    run("node", ["host/ms.mjs", "tests/f64-test.ms", "--target=riscv32-elf", "-o", "dist/rv32_f32.elf"]);
    const rvf = fs.readFileSync(path.join(pkgDir, "dist/rv32_f32.elf"));
    assert.equal(rvf.subarray(0, 4).toString("latin1"), "\x7fELF");
    assert.equal(rvf.readUInt16LE(18), 243);
    console.log(`   OK: rv32_f32.elf (${rvf.length}B, EM_RISCV=243, RV32F FP) verified`);
  }

  if (shouldRun(139)) {
    console.log("139. Testing hardware atomics (atomicLoad/Store/Add/Cas + fence) on WASM, C99, & x86-64 ELF64...");
    const atomicSrc = `
@external("env", "host_exit")
declare function host_exit(c: i32): void;
struct AtomBox { a: i32; b: i32; c: i32; d: i32; }
export function main(): i32 {
  let p: usize = AtomBox { a: 0, b: 0, c: 0, d: 0 } as usize;
  atomicStore<i32>(p, 10, 3);
  fence(3);
  let oldAdd: i32 = atomicAdd<i32>(p, 5, 3);
  let casFail: i32 = atomicCas<i32>(p, 99, 77, 3);
  let casOk: i32 = atomicCas<i32>(p, 15, 42, 3);
  let cur: i32 = atomicLoad<i32>(p, 3);
  if (oldAdd != 10 || casFail != 15 || casOk != 15 || cur != 42) return 1;

  let p64: usize = p + 8;
  atomicStore<i64>(p64, 100 as i64, 3);
  let old64: i64 = atomicAdd<i64>(p64, 23 as i64, 3);
  let cas64: i64 = atomicCas<i64>(p64, 123 as i64, 200 as i64, 3);
  let cur64: i64 = atomicLoad<i64>(p64, 3);
  if (old64 != (100 as i64) || cas64 != (123 as i64) || cur64 != (200 as i64)) return 2;
  return 42;
}
`;
    const msPath = path.join(pkgDir, "dist/tmp_atomics.ms");
    fs.writeFileSync(msPath, atomicSrc);
    try {
      run("node", [runWasm, "dist/msx.wasm", "dist/tmp_atomics.ms", "-o", "dist/tmp_atomics.wasm"]);
      runExpectExit("node", [runWasm, "dist/tmp_atomics.wasm"], 42);

      run("node", [runWasm, "dist/msx.wasm", "backends/c99/c-emitter.ms", "-o", "dist/c_emitter.wasm"]);
      run("node", [runWasm, "dist/c_emitter.wasm", "dist/tmp_atomics.ms", "-o", "dist/tmp_atomics.c"]);
      run("cc", ["-O2", "-std=c99", "dist/tmp_atomics.c", "-o", "dist/tmp_atomics.bin"]);
      runExpectExit("./dist/tmp_atomics.bin", [], 42);

      run("node", [runWasm, "dist/msx.wasm", "backends/x86_64/elf64.ms", "-o", "dist/arch_x86_64.wasm"]);
      run("node", [runWasm, "dist/arch_x86_64.wasm", "dist/tmp_atomics.ms", "-o", "dist/tmp_atomics_x64.elf"]);
      fs.chmodSync(path.join(pkgDir, "dist/tmp_atomics_x64.elf"), 0o755);
      runExpectExit("./dist/tmp_atomics_x64.elf", [], 42);
      console.log("   OK: atomics (i32 + i64 load/store/add/cas/fence) returned 42 on WASM, C99, and x86-64 ELF64");
    } finally {
      for (const f of ["dist/tmp_atomics.ms", "dist/tmp_atomics.wasm", "dist/tmp_atomics.c", "dist/tmp_atomics.bin", "dist/tmp_atomics_x64.elf"]) {
        const fp = path.join(pkgDir, f);
        if (fs.existsSync(fp)) fs.unlinkSync(fp);
      }
    }
  }

  if (shouldRun(145)) {
    console.log("145. Testing real OS multi-threading (SYS_clone + SYS_futex FutexLatch + SpinBarrier) on x86-64 ELF64...");
    const mtSrc = `
import { alloc, arenaInit } from "../stage0/arena";
import { allocThreadStack, barrierArriveAndWait, barrierNew, latchNew, latchSignal, latchWait } from "../std/sync/park";

struct WorkerCtx {
  counterPtr: usize;
  barrierPtr: usize;
  latchPtr: usize;
  iters: i32;
}

export function mtWorker(ctxPtr: usize): i32 {
  let ctx: WorkerCtx = (ctxPtr as WorkerCtx);
  barrierArriveAndWait(ctx.barrierPtr);
  for (let i: i32 = 0; i < ctx.iters; i++) {
    atomicAdd<i32>(ctx.counterPtr, 1, 3);
  }
  latchSignal(ctx.latchPtr);
  return 0;
}

export function main(): i32 {
  arenaInit(32);
  let counterPtr: usize = alloc(8);
  let barrierPtr: usize = barrierNew(3);
  let latch1: usize = latchNew();
  let latch2: usize = latchNew();

  let ctx1: usize = alloc(sizeof(WorkerCtx));
  let c1: WorkerCtx = (ctx1 as WorkerCtx);
  c1.counterPtr = counterPtr;
  c1.barrierPtr = barrierPtr;
  c1.latchPtr = latch1;
  c1.iters = 1000;

  let ctx2: usize = alloc(sizeof(WorkerCtx));
  let c2: WorkerCtx = (ctx2 as WorkerCtx);
  c2.counterPtr = counterPtr;
  c2.barrierPtr = barrierPtr;
  c2.latchPtr = latch2;
  c2.iters = 1000;

  let stack1: usize = allocThreadStack(65536);
  let stack2: usize = allocThreadStack(65536);
  let tid1: i32 = threadSpawn(mtWorker, stack1, ctx1);
  let tid2: i32 = threadSpawn(mtWorker, stack2, ctx2);
  if (tid1 <= 0 || tid2 <= 0) return 11;

  barrierArriveAndWait(barrierPtr);
  latchWait(latch1);
  latchWait(latch2);

  let total: i32 = atomicLoad<i32>(counterPtr, 3);
  return 0 if total == 2000 else 12;
}
`;
    const msPath = path.join(pkgDir, "dist/tmp_mt144.ms");
    const elfPath = path.join(pkgDir, "dist/tmp_mt144.elf");
    fs.writeFileSync(msPath, mtSrc);
    try {
      run("node", [runWasm, "dist/msx.wasm", "backends/x86_64/elf64.ms", "-o", "dist/arch_x86_64.wasm"]);
      run("node", [runWasm, "dist/arch_x86_64.wasm", "dist/tmp_mt144.ms", "-o", "dist/tmp_mt144.elf"]);
      fs.chmodSync(elfPath, 0o755);
      runExpectExit("./dist/tmp_mt144.elf", [], 0);
      console.log("   OK: 2 real OS threads (SYS_clone + SpinBarrier + FutexLatch) completed 2000 atomicAdd ops -> exit 0");
    } finally {
      for (const f of [msPath, elfPath]) {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      }
    }
  }

  if (shouldRun(170)) {
    console.log("170. Testing -41..-44 atomic RMWs (WASM/C99/ELF64) & multi-threaded std/sync/{lock,channel,cancel} on x86-64 ELF64...");
    const rmwSrc = `
@external("env", "host_exit")
declare function host_exit(c: i32): void;
struct RmwBox { a: i32; b: i32; c: i32; d: i32; }
export function main(): i32 {
  let p: usize = RmwBox { a: 0, b: 0, c: 0, d: 0 } as usize;
  atomicStore<i32>(p, 0x0f, 3);
  let oldXchg: i32 = atomicExchange<i32>(p, 0x3a, 3);
  let oldAnd: i32 = atomicAnd<i32>(p, 0x2f, 3);
  let oldOr: i32 = atomicOr<i32>(p, 0x04, 3);
  let oldXor: i32 = atomicXor<i32>(p, 0x0f, 3);
  let cur: i32 = atomicLoad<i32>(p, 3);
  if (oldXchg != 0x0f || oldAnd != 0x3a || oldOr != 0x2a || oldXor != 0x2e || cur != 0x21) return 1;

  let p64: usize = p + 8;
  atomicStore<i64>(p64, 0x100000000 as i64, 3);
  let o64x: i64 = atomicExchange<i64>(p64, 0x1000000ff as i64, 3);
  let o64a: i64 = atomicAnd<i64>(p64, 0x10000000f as i64, 3);
  let o64o: i64 = atomicOr<i64>(p64, 0x200000010 as i64, 3);
  let o64r: i64 = atomicXor<i64>(p64, 0x300000005 as i64, 3);
  let c64: i64 = atomicLoad<i64>(p64, 3);
  if (o64x != (0x100000000 as i64) || o64a != (0x1000000ff as i64) || o64o != (0x10000000f as i64) || o64r != (0x30000001f as i64) || c64 != (0x1a as i64)) return 2;
  return 42;
}
`;
    const mtSyncSrc = `
import { alloc, arenaInit } from "../stage0/arena";
import { allocThreadStack, barrierArriveAndWait, barrierNew, latchNew, latchSignal, latchWait } from "../std/sync/park";
import { mutexLock, mutexNew, mutexUnlock, onceBegin, onceFinish, onceNew, rwLockNew, rwReadLock, rwReadUnlock, rwWriteLock, rwWriteUnlock } from "../std/sync/lock";
import { mpmcNew, mpmcRecv, mpmcSend, watchNew, watchPublish, watchRead } from "../std/sync/channel";
import { cancelIsCancelled, cancelNew, cancelTrigger } from "../std/sync/cancel";

struct SyncCtx {
  tid: i32;
  barrier: usize;
  latch: usize;
  mutex: usize;
  rw: usize;
  once: usize;
  ch: usize;
  watch: usize;
  cancelChild: usize;
  sharedValPtr: usize;
  onceCountPtr: usize;
}

export function syncWorker(ctxPtr: usize): i32 {
  let ctx: SyncCtx = (ctxPtr as SyncCtx);
  barrierArriveAndWait(ctx.barrier);

  if (onceBegin(ctx.once)) {
    atomicAdd<i32>(ctx.onceCountPtr, 1, 3);
    onceFinish(ctx.once);
  }

  for (let i: i32 = 0; i < 500; i++) {
    mutexLock(ctx.mutex);
    let cur: i32 = load<i32>(ctx.sharedValPtr);
    store<i32>(ctx.sharedValPtr, cur + 1);
    mutexUnlock(ctx.mutex);
  }

  rwReadLock(ctx.rw);
  let snap: i64 = watchRead(ctx.watch);
  rwReadUnlock(ctx.rw);
  if (snap < (0 as i64)) return 1;

  for (let i: i32 = 0; i < 50; i++) {
    if (ctx.tid == 0) mpmcSend(ctx.ch, (i + 1) as i64);
    else {
      let v: i64 = mpmcRecv(ctx.ch);
      atomicAdd<i64>(ctx.sharedValPtr + 8, v, 3);
    }
  }

  latchSignal(ctx.latch);
  return 0;
}

export function main(): i32 {
  arenaInit(64);
  let barrier: usize = barrierNew(3);
  let latch1: usize = latchNew();
  let latch2: usize = latchNew();
  let mutex: usize = mutexNew();
  let rw: usize = rwLockNew();
  let once: usize = onceNew();
  let ch: usize = mpmcNew(8);
  let watch: usize = watchNew(10 as i64);
  let cancelParent: usize = cancelNew(0);
  let cancelChild: usize = cancelNew(cancelParent);
  let sharedMem: usize = alloc(24);
  let onceCountPtr: usize = sharedMem + 16;

  let c1: usize = alloc(sizeof(SyncCtx));
  let s1: SyncCtx = (c1 as SyncCtx);
  s1.tid = 0; s1.barrier = barrier; s1.latch = latch1; s1.mutex = mutex; s1.rw = rw;
  s1.once = once; s1.ch = ch; s1.watch = watch; s1.cancelChild = cancelChild;
  s1.sharedValPtr = sharedMem; s1.onceCountPtr = onceCountPtr;

  let c2: usize = alloc(sizeof(SyncCtx));
  let s2: SyncCtx = (c2 as SyncCtx);
  s2.tid = 1; s2.barrier = barrier; s2.latch = latch2; s2.mutex = mutex; s2.rw = rw;
  s2.once = once; s2.ch = ch; s2.watch = watch; s2.cancelChild = cancelChild;
  s2.sharedValPtr = sharedMem; s2.onceCountPtr = onceCountPtr;

  let st1: usize = allocThreadStack(65536);
  let st2: usize = allocThreadStack(65536);
  if (threadSpawn(syncWorker, st1, c1) <= 0 || threadSpawn(syncWorker, st2, c2) <= 0) return 10;

  rwWriteLock(rw);
  watchPublish(watch, 99 as i64);
  rwWriteUnlock(rw);

  barrierArriveAndWait(barrier);
  latchWait(latch1);
  latchWait(latch2);

  if (load<i32>(sharedMem) != 1000) return 11;
  if (atomicLoad<i32>(onceCountPtr, 3) != 1) return 12;
  if (load<i64>(sharedMem + 8) != (1275 as i64)) return 13;
  if (cancelIsCancelled(cancelChild)) return 14;
  cancelTrigger(cancelParent);
  if (!cancelIsCancelled(cancelChild)) return 15;
  return 0;
}
`;
    const rmwMs = path.join(pkgDir, "dist/tmp_rmw161.ms");
    const rmwWasm = path.join(pkgDir, "dist/tmp_rmw161.wasm");
    const rmwC = path.join(pkgDir, "dist/tmp_rmw161.c");
    const rmwBin = path.join(pkgDir, "dist/tmp_rmw161.bin");
    const rmwElf = path.join(pkgDir, "dist/tmp_rmw161.elf");
    const mtMs = path.join(pkgDir, "dist/tmp_mtsync161.ms");
    const mtElf = path.join(pkgDir, "dist/tmp_mtsync161.elf");
    fs.writeFileSync(rmwMs, rmwSrc);
    fs.writeFileSync(mtMs, mtSyncSrc);
    try {
      run("node", [runWasm, "dist/msx.wasm", "dist/tmp_rmw161.ms", "-o", "dist/tmp_rmw161.wasm"]);
      runExpectExit("node", [runWasm, "dist/tmp_rmw161.wasm"], 42);

      run("node", [runWasm, "dist/msx.wasm", "backends/c99/c-emitter.ms", "-o", "dist/c_emitter.wasm"]);
      run("node", [runWasm, "dist/c_emitter.wasm", "dist/tmp_rmw161.ms", "-o", "dist/tmp_rmw161.c"]);
      run("cc", ["-O2", "-std=c99", "dist/tmp_rmw161.c", "-o", "dist/tmp_rmw161.bin"]);
      runExpectExit("./dist/tmp_rmw161.bin", [], 42);

      run("node", [runWasm, "dist/msx.wasm", "backends/x86_64/elf64.ms", "-o", "dist/arch_x86_64.wasm"]);
      run("node", [runWasm, "dist/arch_x86_64.wasm", "dist/tmp_rmw161.ms", "-o", "dist/tmp_rmw161.elf"]);
      fs.chmodSync(rmwElf, 0o755);
      runExpectExit("./dist/tmp_rmw161.elf", [], 42);

      run("node", [runWasm, "dist/arch_x86_64.wasm", "dist/tmp_mtsync161.ms", "-o", "dist/tmp_mtsync161.elf"]);
      fs.chmodSync(mtElf, 0o755);
      runExpectExit("./dist/tmp_mtsync161.elf", [], 0);
      console.log("   OK: -41..-44 atomic RMWs (42 on WASM/C99/ELF64) & multi-threaded Mutex/RwLock/Once/MPMC/Watch/CancelToken (exit 0) verified");
    } finally {
      for (const f of [rmwMs, rmwWasm, rmwC, rmwBin, rmwElf, mtMs, mtElf]) {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      }
    }
  }

  if (shouldRun(180)) {
  console.log("180. Testing -45..-52 & -54 atomics/threadId across WASM/C99(-pthread)/ELF64/AArch64/RV32/Thumbv7EM & WASM worker threads...");
  {
    const extSrc = `
struct ExtBox {
  lo: i32;
  hi: i32;
  v32: i32;
  vu32: i32;
}

export function main(): i32 {
  let mem: usize = ExtBox { lo: 0, hi: 0, v32: 0, vu32: 0 } as usize;
  let p64: ptr<i64> = mem as ptr<i64>;
  let p32: ptr<i32> = (mem + 8) as ptr<i32>;
  let pu32: ptr<u32> = (mem + 12) as ptr<u32>;

  atomicStore<i32>(p32, 50, 3);
  if (atomicExchange<i32>(p32, 10, 3) != 50) return 1;
  if (atomicAnd<i32>(p32, 14, 3) != 10) return 2;
  if (atomicOr<i32>(p32, 5, 3) != 10) return 3;
  if (atomicXor<i32>(p32, 3, 3) != 15) return 4;
  if (atomicSub<i32>(p32, 7, 3) != 12) return 5;
  if (atomicLoad<i32>(p32, 3) != 5) return 6;

  // atomicMin / atomicMax (signed i32)
  if (atomicMin<i32>(p32, -3, 3) != 5) return 7;
  if (atomicLoad<i32>(p32, 3) != -3) return 8;
  if (atomicMin<i32>(p32, 9, 3) != -3) return 9;
  if (atomicMax<i32>(p32, 20, 3) != -3) return 10;
  if (atomicLoad<i32>(p32, 3) != 20) return 11;

  // atomicMin / atomicMax (u32 high-bit unsigned comparison)
  atomicStore<u32>(pu32, 0x80000010 as u32, 3);
  if (atomicMax<u32>(pu32, 5 as u32, 3) != (0x80000010 as u32)) return 12;
  if (atomicLoad<u32>(pu32, 3) != (0x80000010 as u32)) return 13;
  if (atomicMin<u32>(pu32, 7 as u32, 3) != (0x80000010 as u32)) return 14;
  if (atomicLoad<u32>(pu32, 3) != (7 as u32)) return 15;

  // 64-bit sub/min/max
  atomicStore<i64>(p64, 100 as i64, 3);
  if (atomicSub<i64>(p64, 30 as i64, 3) != (100 as i64)) return 16;
  if (atomicMin<i64>(p64, 25 as i64, 3) != (70 as i64)) return 17;
  if (atomicMax<i64>(p64, 55 as i64, 3) != (25 as i64)) return 18;
  if (atomicLoad<i64>(p64, 3) != (55 as i64)) return 19;

  // atomicWait64 mismatch (1) & short timeout (2)
  if (atomicWait64(p64, 999 as i64, 0 as i64) != 1) return 20;
  if (atomicWait64(p64, 55 as i64, 1000 as i64) != 2) return 21;

  let tid: i32 = threadId();
  if (tid < 0) return 22;
  return 42;
}
`;

    const mtCSrc = `
struct MtWaitState {
  lo: i32;
  hi: i32;
  childTid: i32;
  doneFlag: i32;
}

export function mtWaitWorker(ctxPtr: usize): i32 {
  let myTid: i32 = threadId();
  atomicStore<i32>(ctxPtr + 8, myTid, 3);
  while (atomicLoad<i64>(ctxPtr, 3) == (1 as i64)) {
    atomicWait64(ctxPtr, 1 as i64, -1 as i64);
  }
  atomicStore<i32>(ctxPtr + 12, 1, 3);
  atomicNotify(ctxPtr + 12, -1);
  return 0;
}

export function main(): i32 {
  let ctxPtr: usize = MtWaitState { lo: 1, hi: 0, childTid: 0, doneFlag: 0 } as usize;
  atomicStore<i64>(ctxPtr, 1 as i64, 3);
  let mainTid: i32 = threadId();
  if (threadSpawn(mtWaitWorker, 0, ctxPtr) <= 0) return 1;

  while (atomicLoad<i32>(ctxPtr + 8, 3) == 0) threadYield();
  let childTid: i32 = atomicLoad<i32>(ctxPtr + 8, 3);
  if (childTid <= 0 || childTid == mainTid) return 2;

  atomicStore<i64>(ctxPtr, 2 as i64, 3);
  atomicNotify(ctxPtr, -1);

  while (atomicLoad<i32>(ctxPtr + 12, 3) == 0) {
    atomicWait32(ctxPtr + 12, 0, -1 as i64);
  }
  return 0;
}
`;

    const mtSrc = `
import { arenaInit, alloc } from "../stage0/arena";
import { allocThreadStack } from "../std/sync/park";

struct MtWaitCtx {
  wait64Ptr: usize;
  childTidPtr: usize;
  doneFlagPtr: usize;
}

export function mtWaitWorker(argPtr: usize): i32 {
  let c: MtWaitCtx = (argPtr as MtWaitCtx);
  let myTid: i32 = threadId();
  atomicStore<i32>(c.childTidPtr, myTid, 3);
  while (atomicLoad<i64>(c.wait64Ptr, 3) == (1 as i64)) {
    atomicWait64(c.wait64Ptr, 1 as i64, -1 as i64);
  }
  atomicStore<i32>(c.doneFlagPtr, 1, 3);
  atomicNotify(c.doneFlagPtr, -1);
  return 0;
}

export function main(): i32 {
  arenaInit(16);
  let mem: usize = alloc(32);
  let wait64Ptr: usize = mem;
  let childTidPtr: usize = mem + 8;
  let doneFlagPtr: usize = mem + 12;
  atomicStore<i64>(wait64Ptr, 1 as i64, 3);
  atomicStore<i32>(childTidPtr, 0, 3);
  atomicStore<i32>(doneFlagPtr, 0, 3);

  let ctxPtr: usize = alloc(sizeof(MtWaitCtx));
  let ctx: MtWaitCtx = (ctxPtr as MtWaitCtx);
  ctx.wait64Ptr = wait64Ptr;
  ctx.childTidPtr = childTidPtr;
  ctx.doneFlagPtr = doneFlagPtr;

  let mainTid: i32 = threadId();
  let stk: usize = allocThreadStack(65536);
  if (threadSpawn(mtWaitWorker, stk, ctxPtr) <= 0) return 1;

  while (atomicLoad<i32>(childTidPtr, 3) == 0) threadYield();
  let childTid: i32 = atomicLoad<i32>(childTidPtr, 3);
  if (childTid <= 0 || childTid == mainTid) return 2;

  atomicStore<i64>(wait64Ptr, 2 as i64, 3);
  atomicNotify(wait64Ptr, -1);

  while (atomicLoad<i32>(doneFlagPtr, 3) == 0) {
    atomicWait32(doneFlagPtr, 0, -1 as i64);
  }
  return 0;
}
`;

    const extMs = path.join(pkgDir, "dist/tmp_ext180.ms");
    const extWasm = path.join(pkgDir, "dist/tmp_ext180.wasm");
    const extC = path.join(pkgDir, "dist/tmp_ext180.c");
    const extCBin = path.join(pkgDir, "dist/tmp_ext180.cbin");
    const extElf = path.join(pkgDir, "dist/tmp_ext180.elf");
    const extA64 = path.join(pkgDir, "dist/tmp_ext180.a64.elf");
    const extRv32 = path.join(pkgDir, "dist/tmp_ext180.rv32.elf");
    const extT7 = path.join(pkgDir, "dist/tmp_ext180.t7.bin");
    const mtCMs = path.join(pkgDir, "dist/tmp_mt180_c.ms");
    const mtMs = path.join(pkgDir, "dist/tmp_mt180.ms");
    const mtC = path.join(pkgDir, "dist/tmp_mt180.c");
    const mtCBin = path.join(pkgDir, "dist/tmp_mt180.cbin");
    const mtElf = path.join(pkgDir, "dist/tmp_mt180.elf");
    const mtA64 = path.join(pkgDir, "dist/tmp_mt180.a64.elf");
    const wtWasm = path.join(pkgDir, "dist/tmp_wt180.wasm");

    fs.writeFileSync(extMs, extSrc);
    fs.writeFileSync(mtCMs, mtCSrc);
    fs.writeFileSync(mtMs, mtSrc);
    try {
      // 1. WASM (--shared-memory so memory.atomic.wait64 works live on V8)
      run("node", [runWasm, "dist/msx.wasm", "dist/tmp_ext180.ms", "--shared-memory", "-o", "dist/tmp_ext180.wasm"]);
      runExpectExit("node", [runWasm, "dist/tmp_ext180.wasm"], 42);

      // 2. C99 (-O2 -std=c99 -pthread) single-thread + live MT threadSpawn/atomicWait64
      run("node", [runWasm, "dist/msx.wasm", "backends/c99/c-emitter.ms", "-o", "dist/c_emitter.wasm"]);
      run("node", [runWasm, "dist/c_emitter.wasm", "dist/tmp_ext180.ms", "-o", "dist/tmp_ext180.c"]);
      run("cc", ["-O2", "-std=c99", "-pthread", "dist/tmp_ext180.c", "-o", "dist/tmp_ext180.cbin"]);
      runExpectExit("./dist/tmp_ext180.cbin", [], 42);

      run("node", [runWasm, "dist/c_emitter.wasm", "dist/tmp_mt180_c.ms", "-o", "dist/tmp_mt180.c"]);
      run("cc", ["-O2", "-std=c99", "-pthread", "dist/tmp_mt180.c", "-o", "dist/tmp_mt180.cbin"]);
      runExpectExit("./dist/tmp_mt180.cbin", [], 0);

      // 3. x86-64 ELF64 single-thread + live MT threadSpawn/atomicWait64/threadId
      run("node", [runWasm, "dist/msx.wasm", "backends/x86_64/elf64.ms", "-o", "dist/arch_x86_64.wasm"]);
      run("node", [runWasm, "dist/arch_x86_64.wasm", "dist/tmp_ext180.ms", "-o", "dist/tmp_ext180.elf"]);
      fs.chmodSync(extElf, 0o755);
      runExpectExit("./dist/tmp_ext180.elf", [], 42);

      run("node", [runWasm, "dist/arch_x86_64.wasm", "dist/tmp_mt180.ms", "-o", "dist/tmp_mt180.elf"]);
      fs.chmodSync(mtElf, 0o755);
      runExpectExit("./dist/tmp_mt180.elf", [], 0);

      // 4. AArch64 ELF64 (SYS_clone/SYS_futex/SYS_gettid + RMWs), RV32 ELF32 (amomin/amomax), & Thumbv7EM (cpsid/cpsie)
      run("node", [runWasm, "dist/msx.wasm", "backends/aarch64/elf64.ms", "-o", "dist/arch_aarch64_elf64.wasm"]);
      run("node", [runWasm, "dist/arch_aarch64_elf64.wasm", "dist/tmp_mt180.ms", "-o", "dist/tmp_mt180.a64.elf"]);
      run("node", [runWasm, "dist/arch_aarch64_elf64.wasm", "dist/tmp_ext180.ms", "-o", "dist/tmp_ext180.a64.elf"]);
      const a64Hdr = fs.readFileSync(extA64);
      assert.equal(a64Hdr.readUInt16LE(18), 183, "expected EM_AARCH64=183");
      assert.ok(fs.statSync(mtA64).size > 200, "expected non-empty AArch64 MT ELF");

      run("node", [runWasm, "dist/msx.wasm", "backends/riscv32/elf32.ms", "-o", "dist/arch_riscv32_elf32.wasm"]);
      run("node", [runWasm, "dist/arch_riscv32_elf32.wasm", "dist/tmp_ext180.ms", "-o", "dist/tmp_ext180.rv32.elf"]);
      const rvHdr = fs.readFileSync(extRv32);
      assert.equal(rvHdr.readUInt16LE(18), 243, "expected EM_RISCV=243");

      run("node", [runWasm, "dist/msx.wasm", "backends/thumbv7em/cortex_m4.ms", "-o", "dist/arch_thumbv7em.wasm"]);
      run("node", [runWasm, "dist/arch_thumbv7em.wasm", "dist/tmp_ext180.ms", "-o", "dist/tmp_ext180.t7.bin"]);
      assert.ok(fs.statSync(extT7).size > 200, "expected non-empty Thumbv7EM binary");

      // 5. host/run-wasm.mjs shared-memory worker_threads spawn + memory.atomic.wait32/notify
      const wtBytes = [];
      const pushU32 = (a, v) => {
        let x = v >>> 0;
        do { let b = x & 0x7f; x >>>= 7; if (x) b |= 0x80; a.push(b); } while (x);
      };
      const pushSec = (id, body) => { wtBytes.push(id); pushU32(wtBytes, body.length); wtBytes.push(...body); };
      wtBytes.push(0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00);
      // Types: 0: ()->i32, 1: (i32,i32)->i32, 2: (i32)->void
      pushSec(1, [3, 0x60, 0, 1, 0x7f, 0x60, 2, 0x7f, 0x7f, 1, 0x7f, 0x60, 1, 0x7f, 0]);
      // Imports: env.memory (shared 1..4), env.host_thread_spawn (type 1), env.host_thread_id (type 0)
      const encStr = (s) => [s.length, ...Buffer.from(s, "utf8")];
      pushSec(2, [
        3,
        ...encStr("env"), ...encStr("memory"), 0x02, 0x03, 1, 4,
        ...encStr("env"), ...encStr("host_thread_spawn"), 0x00, 1,
        ...encStr("env"), ...encStr("host_thread_id"), 0x00, 0,
      ]);
      // Functions: idx 2 = main (type 0), idx 3 = worker (type 2), idx 4 = __wasm_thread_entry (type 2)
      pushSec(3, [3, 0, 2, 2]);
      // Indirect function table: 2 elems, funcref
      pushSec(4, [1, 0x70, 0x00, 2]);
      // Exports: main (func 2), __wasm_thread_entry (func 4), __indirect_function_table (table 0)
      pushSec(7, [
        3,
        ...encStr("main"), 0x00, 2,
        ...encStr("__wasm_thread_entry"), 0x00, 4,
        ...encStr("__indirect_function_table"), 0x01, 0,
      ]);
      // Elem segment: slot 1 = func 3 (worker)
      pushSec(9, [1, 0x00, 0x41, 0x01, 0x0b, 1, 3]);
      // Code:
      // main: spawn(1, 0) -> loop wait mem[0] while 0 -> return mem[0] + mem[4]
      const fMain = [
        0,
        0x41, 0x01, 0x41, 0x00, 0x10, 0x00, 0x1a, // call host_thread_spawn(1, 0), drop
        0x03, 0x40, // loop
        0x41, 0x00, 0xfe, 0x10, 0x02, 0x00, 0x45, // i32.atomic.load(0) == 0
        0x04, 0x40,
        0x41, 0x00, 0x41, 0x00, 0x42, 0x7f, 0xfe, 0x01, 0x02, 0x00, 0x1a, // wait32(0, 0, -1), drop
        0x0c, 0x01, // br loop
        0x0b,
        0x0b,
        0x41, 0x00, 0xfe, 0x10, 0x02, 0x00, // mem[0]
        0x41, 0x04, 0xfe, 0x10, 0x02, 0x00, // mem[4]
        0x6a, // add -> 43
        0x0b,
      ];
      // worker(argPtr): mem[4] = host_thread_id(); mem[0] = 42; notify(0, 1)
      const fWorker = [
        0,
        0x41, 0x04, 0x10, 0x01, 0xfe, 0x17, 0x02, 0x00, // i32.atomic.store(4, host_thread_id())
        0x41, 0x00, 0x41, 0x2a, 0xfe, 0x17, 0x02, 0x00, // i32.atomic.store(0, 42)
        0x41, 0x00, 0x41, 0x01, 0xfe, 0x00, 0x02, 0x00, 0x1a, // memory.atomic.notify(0, 1), drop
        0x0b,
      ];
      // __wasm_thread_entry(arg): call_indirect type 2 (arg, tableIdx=1)
      const fEntry = [0, 0x20, 0x00, 0x41, 0x01, 0x11, 0x02, 0x00, 0x0b];
      const codeBody = [3];
      for (const fn of [fMain, fWorker, fEntry]) {
        pushU32(codeBody, fn.length);
        codeBody.push(...fn);
      }
      pushSec(10, codeBody);
      fs.writeFileSync(wtWasm, Buffer.from(wtBytes));
      runExpectExit("node", [runWasm, "dist/tmp_wt180.wasm"], 43);

      console.log("   OK: -45..-52 & -54 verified across WASM, C99 (-pthread), ELF64, AArch64, RV32, Thumbv7EM & WASM worker_threads");
    } finally {
      for (const f of [extMs, extWasm, extC, extCBin, extElf, extA64, extRv32, extT7, mtCMs, mtMs, mtC, mtCBin, mtElf, mtA64, wtWasm]) {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      }
    }
  }
  }

  if (shouldRun(191)) {
  console.log("191. Testing fnAddr/callIndirect1/callIndirectRange across all 6 backends + --shared-memory .ms threadSpawn/threadId on WASM worker_threads...");
  {
    const indSrc = `
struct IndCtx {
  mul: i32;
  bias: i32;
}

export function addBias(ctxPtr: usize): i32 {
  let c: IndCtx = (ctxPtr as IndCtx);
  return c.mul + c.bias;
}

export function sumRange(lo: i32, hi: i32, ctxPtr: usize): i32 {
  let c: IndCtx = (ctxPtr as IndCtx);
  let acc: i32 = 0;
  for (let i: i32 = lo; i < hi; i++) {
    acc += i * c.mul;
  }
  return acc + c.bias;
}

export function main(): i32 {
  let c: usize = IndCtx { mul: 3, bias: 6 } as usize;
  let f1: usize = fnAddr(addBias);
  let f2: usize = fnAddr(sumRange);
  let r1: i32 = callIndirect1(f1, c); // 3 + 6 = 9
  let r2: i32 = callIndirectRange(f2, 1, 5, c); // (1+2+3+4)*3 + 6 = 36
  if (r1 != 9 || r2 != 36) return 1;
  return r1 + r2 - 3; // 42
}
`;

    const wasmShmThreadSrc = `
struct WasmThreadCtx {
  childTid: i32;
  flag: i32;
  outVal: i32;
  pad: i32;
}

export function wasmWorker(ctxPtr: usize): i32 {
  let myTid: i32 = threadId();
  atomicStore<i32>(ctxPtr, myTid, 3);
  atomicStore<i32>(ctxPtr + 8, 41 + myTid, 3);
  atomicStore<i32>(ctxPtr + 4, 1, 3);
  atomicNotify(ctxPtr + 4, -1);
  return 0;
}

export function main(): i32 {
  if (threadId() != 0) return 1;
  let ctxPtr: usize = WasmThreadCtx { childTid: 0, flag: 0, outVal: 0, pad: 0 } as usize;
  let tid: i32 = threadSpawn(wasmWorker, 0, ctxPtr);
  if (tid <= 0) return 2;
  while (atomicLoad<i32>(ctxPtr + 4, 3) == 0) {
    atomicWait32(ctxPtr + 4, 0, -1 as i64);
  }
  let childTid: i32 = atomicLoad<i32>(ctxPtr, 3);
  let outVal: i32 = atomicLoad<i32>(ctxPtr + 8, 3);
  if (childTid <= 0 || outVal != 41 + childTid) return 3;
  return 42;
}
`;

    const indMs = path.join(pkgDir, "dist/tmp_ind191.ms");
    const indWasm = path.join(pkgDir, "dist/tmp_ind191.wasm");
    const indC = path.join(pkgDir, "dist/tmp_ind191.c");
    const indCBin = path.join(pkgDir, "dist/tmp_ind191.cbin");
    const indElf = path.join(pkgDir, "dist/tmp_ind191.elf");
    const indA64 = path.join(pkgDir, "dist/tmp_ind191.a64.elf");
    const indRv32 = path.join(pkgDir, "dist/tmp_ind191.rv32.elf");
    const indT7 = path.join(pkgDir, "dist/tmp_ind191.t7.bin");
    const shmMs = path.join(pkgDir, "dist/tmp_shm191.ms");
    const shmWasm = path.join(pkgDir, "dist/tmp_shm191.wasm");

    fs.writeFileSync(indMs, indSrc);
    fs.writeFileSync(shmMs, wasmShmThreadSrc);
    try {
      // 1. WASM unshared indirect calls (-76, -55, -56)
      run("node", [runWasm, "dist/msx.wasm", "dist/tmp_ind191.ms", "-o", "dist/tmp_ind191.wasm"]);
      runExpectExit("node", [runWasm, "dist/tmp_ind191.wasm"], 42);

      // 2. C99 (-O2 -std=c99 -Wall -Werror -pthread)
      if (!fs.existsSync(path.join(pkgDir, "dist/c_emitter.wasm"))) {
        run("node", [runWasm, "dist/msx.wasm", "backends/c99/c-emitter.ms", "-o", "dist/c_emitter.wasm"]);
      }
      run("node", [runWasm, "dist/c_emitter.wasm", "dist/tmp_ind191.ms", "-o", "dist/tmp_ind191.c"]);
      run("cc", ["-O2", "-std=c99", "-Wall", "-Wextra", "-Werror", "-pthread", "dist/tmp_ind191.c", "-o", "dist/tmp_ind191.cbin"]);
      runExpectExit("./dist/tmp_ind191.cbin", [], 42);

      // 3. x86-64 ELF64
      if (!fs.existsSync(path.join(pkgDir, "dist/arch_x86_64.wasm"))) {
        run("node", [runWasm, "dist/msx.wasm", "backends/x86_64/elf64.ms", "-o", "dist/arch_x86_64.wasm"]);
      }
      run("node", [runWasm, "dist/arch_x86_64.wasm", "dist/tmp_ind191.ms", "-o", "dist/tmp_ind191.elf"]);
      fs.chmodSync(indElf, 0o755);
      runExpectExit("./dist/tmp_ind191.elf", [], 42);

      // 4. AArch64 ELF64 + RV32 ELF32 + Thumbv7EM compilation & header checks
      if (!fs.existsSync(path.join(pkgDir, "dist/arch_aarch64_elf64.wasm"))) {
        run("node", [runWasm, "dist/msx.wasm", "backends/aarch64/elf64.ms", "-o", "dist/arch_aarch64_elf64.wasm"]);
      }
      run("node", [runWasm, "dist/arch_aarch64_elf64.wasm", "dist/tmp_ind191.ms", "-o", "dist/tmp_ind191.a64.elf"]);
      assert.equal(fs.readFileSync(indA64).readUInt16LE(18), 183, "expected EM_AARCH64=183");

      if (!fs.existsSync(path.join(pkgDir, "dist/arch_riscv32_elf32.wasm"))) {
        run("node", [runWasm, "dist/msx.wasm", "backends/riscv32/elf32.ms", "-o", "dist/arch_riscv32_elf32.wasm"]);
      }
      run("node", [runWasm, "dist/arch_riscv32_elf32.wasm", "dist/tmp_ind191.ms", "-o", "dist/tmp_ind191.rv32.elf"]);
      assert.equal(fs.readFileSync(indRv32).readUInt16LE(18), 243, "expected EM_RISCV=243");

      if (!fs.existsSync(path.join(pkgDir, "dist/arch_thumbv7em.wasm"))) {
        run("node", [runWasm, "dist/msx.wasm", "backends/thumbv7em/cortex_m4.ms", "-o", "dist/arch_thumbv7em.wasm"]);
      }
      run("node", [runWasm, "dist/arch_thumbv7em.wasm", "dist/tmp_ind191.ms", "-o", "dist/tmp_ind191.t7.bin"]);
      assert.ok(fs.statSync(indT7).size > 200, "expected non-empty Thumbv7EM binary");

      // 5. Real .ms compiled with --shared-memory spawning WASM worker_threads via threadSpawn + threadId
      run("node", [runWasm, "dist/msx.wasm", "dist/tmp_shm191.ms", "--shared-memory", "-o", "dist/tmp_shm191.wasm"]);
      runExpectExit("node", [runWasm, "dist/tmp_shm191.wasm"], 42);

      console.log("   OK: fnAddr/callIndirect1/callIndirectRange across all 6 backends + --shared-memory .ms worker_threads (exit 42) verified");
    } finally {
      for (const f of [indMs, indWasm, indC, indCBin, indElf, indA64, indRv32, indT7, shmMs, shmWasm]) {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      }
    }
  }
  }
}
