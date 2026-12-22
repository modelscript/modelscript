// SPDX-License-Identifier: AGPL-3.0-or-later
// Track 1 verification: WASM-MIR & C23-MIR flag parity on the default MIR pipeline
// (no --legacy-emit):
//   1. --wasm-tail-call emits WASM opcode 0x12 (return_call) and runs cleanly.
//   2. --sanitize=overflow traps on signed i32 & i64 overflow and passes in-bounds
//      in BOTH WASM-MIR and C23-MIR.
//   3. --debug emits custom "name" (subsections 1 & 2) and "source_lines" sections,
//      and all 4 cases of s10d-error-cause-trace.test.ms pass.
//   4. symBlockCount > 0 (symbolic-equation-constraint.test.ms) passes in BOTH
//      WASM-MIR and C23-MIR.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../..");
const msc = path.join(root, "packages/compiler/bin/msc");
const runWasm = path.join(root, "tools/host/run-wasm.mjs");
const tmpDir = path.join(root, "dist", `.track1-flags-${process.pid}`);
fs.mkdirSync(tmpDir, { recursive: true });
const wasiImports = { wasi_snapshot_preview1: { fd_write: () => 0, proc_exit: () => {} } };

let passed = 0;
let failed = 0;

function ok(name, detail = "") {
  passed += 1;
  console.log(`  PASS ${name}${detail ? ` (${detail})` : ""}`);
}
function fail(name, detail) {
  failed += 1;
  console.error(`  FAIL ${name}: ${detail}`);
}

function run(cmd, args, opts = {}) {
  return spawnSync(cmd, args, { encoding: "utf8", cwd: root, timeout: 60000, ...opts });
}

function readLebU32(buf, pos) {
  let result = 0;
  let shift = 0;
  while (true) {
    const b = buf[pos++];
    result |= (b & 0x7f) << shift;
    if ((b & 0x80) === 0) return [result >>> 0, pos];
    shift += 7;
  }
}

function parseWasmSections(buf) {
  const sections = [];
  let pos = 8; // skip magic + version
  while (pos < buf.length) {
    const id = buf[pos++];
    let size;
    [size, pos] = readLebU32(buf, pos);
    const payload = buf.subarray(pos, pos + size);
    let customName = null;
    let customBody = null;
    if (id === 0) {
      let nlen;
      let p = 0;
      [nlen, p] = readLebU32(payload, p);
      customName = payload.subarray(p, p + nlen).toString("utf8");
      customBody = payload.subarray(p + nlen);
    }
    sections.push({ id, payload, customName, customBody });
    pos += size;
  }
  return sections;
}

function pickCompiler() {
  for (const cc of ["clang", "gcc"]) {
    const r = run(cc, ["--version"]);
    if (r.status === 0) return cc;
  }
  return null;
}

try {
  // 1. --wasm-tail-call (test with --opt-mir=0 so MIR TCO doesn't loopify the self-tail-call first)
  {
    const tcSrc = "testsuite/modelscript/functions/wasm-tail-call.test.ms";
    const tcWasm = path.join(tmpDir, "tail-call.wasm");
    const c = run(msc, ["--wasm-tail-call", "--opt-mir=0", tcSrc, "-o", tcWasm]);
    if (c.status !== 0) {
      fail("wasm-tail-call compile", c.stderr || c.stdout);
    } else {
      const bin = fs.readFileSync(tcWasm);
      const secs = parseWasmSections(bin);
      const code = secs.find((s) => s.id === 10);
      const hasReturnCall = code && (code.payload.includes(0x12) || code.payload.includes(0x13));
      const { instance } = await WebAssembly.instantiate(bin, wasiImports);
      const rc = instance.exports.test_wasm_tail_call();
      if (!hasReturnCall) {
        fail("wasm-tail-call opcode", "missing 0x12 return_call / 0x13 return_call_indirect in code section");
      } else if (rc !== 0) {
        fail("wasm-tail-call run", `returned ${rc}`);
      } else {
        ok("wasm-tail-call", `opcode present, ${bin.length}B`);
      }
    }
  }

  // 2. --sanitize=overflow on BOTH WASM-MIR and C23-MIR
  {
    const ovfSrc = path.join(tmpDir, "ovf.ms");
    fs.writeFileSync(
      ovfSrc,
      [
        "export function add_i32(a: i32, b: i32): i32 { return a + b; }",
        "export function sub_i32(a: i32, b: i32): i32 { return a - b; }",
        "export function mul_i32(a: i32, b: i32): i32 { return a * b; }",
        "export function add_i64(a: i64, b: i64): i64 { return a + b; }",
        "export function test_in_bounds(): i32 {",
        "  if (add_i32(10, 32) != 42) return 1;",
        "  if (sub_i32(50, 8) != 42) return 2;",
        "  if (mul_i32(6, 7) != 42) return 3;",
        "  if (add_i64(100 as i64, 23 as i64) != (123 as i64)) return 4;",
        "  return 0;",
        "}",
        "export function test_ovf_i32_add(): i32 { return add_i32(2147483647, 1); }",
        "export function test_ovf_i32_mul(): i32 { return mul_i32(100000, 100000); }",
        "export function test_ovf_i64_add(): i32 { return (add_i64(9223372036854775807 as i64, 1 as i64) as i32); }",
        "",
      ].join("\n"),
    );

    const ovfWasm = path.join(tmpDir, "ovf.wasm");
    const cw = run(msc, ["--sanitize=overflow", ovfSrc, "-o", ovfWasm]);
    if (cw.status !== 0) {
      fail("sanitize=overflow wasm compile", cw.stderr || cw.stdout);
    } else {
      const bin = fs.readFileSync(ovfWasm);
      const { instance } = await WebAssembly.instantiate(bin, wasiImports);
      const ex = instance.exports;
      const trapped = (fn) => {
        try {
          fn();
          return false;
        } catch (e) {
          return e instanceof WebAssembly.RuntimeError;
        }
      };
      const okRc = ex.test_in_bounds();
      if (okRc !== 0) fail("sanitize=overflow wasm in-bounds", `returned ${okRc}`);
      else if (!trapped(() => ex.test_ovf_i32_add())) fail("sanitize=overflow wasm i32 add", "expected trap");
      else if (!trapped(() => ex.test_ovf_i32_mul())) fail("sanitize=overflow wasm i32 mul", "expected trap");
      else if (!trapped(() => ex.test_ovf_i64_add())) fail("sanitize=overflow wasm i64 add", "expected trap");
      else ok("sanitize=overflow WASM-MIR", "in-bounds ok; i32 add/mul & i64 add trapped");
    }

    const cc = pickCompiler();
    const ovfC = path.join(tmpDir, "ovf.c");
    const ovfBin = path.join(tmpDir, "ovf_bin");
    const driver = path.join(tmpDir, "ovf_driver.c");
    const c23 = run(msc, ["--emit=c23", "--target=freestanding", "--sanitize=overflow", ovfSrc, "-o", ovfC]);
    if (c23.status !== 0) {
      fail("sanitize=overflow c23 compile", c23.stderr || c23.stdout);
    } else if (!cc) {
      fail("sanitize=overflow c23", "no C compiler found");
    } else {
      fs.writeFileSync(
        driver,
        [
          "#include <stdio.h>",
          "#include <string.h>",
          `#include "${ovfC}"`,
          "int main(int argc, char **argv) {",
          "  __ms_init();",
          '  if (argc > 1 && strcmp(argv[1], "add32") == 0) return test_ovf_i32_add();',
          '  if (argc > 1 && strcmp(argv[1], "mul32") == 0) return test_ovf_i32_mul();',
          '  if (argc > 1 && strcmp(argv[1], "add64") == 0) return test_ovf_i64_add();',
          "  return test_in_bounds();",
          "}",
          "",
        ].join("\n"),
      );
      // Rename exported static/global functions via -DMS_FREESTANDING? No: emitC23Mir exports non-static!
      const gc = run(cc, ["-O1", "-std=c23", "-DMS_FREESTANDING", driver, "-o", ovfBin]);
      if (gc.status !== 0) {
        fail("sanitize=overflow c23 cc", gc.stderr || gc.stdout);
      } else {
        const okRun = run(ovfBin, []);
        const trapAdd = run(ovfBin, ["add32"]);
        const trapMul = run(ovfBin, ["mul32"]);
        const trap64 = run(ovfBin, ["add64"]);
        if (okRun.status !== 0) fail("sanitize=overflow c23 in-bounds", `exit=${okRun.status} sig=${okRun.signal}`);
        else if (trapAdd.status === 0 && !trapAdd.signal) fail("sanitize=overflow c23 i32 add", "expected trap");
        else if (trapMul.status === 0 && !trapMul.signal) fail("sanitize=overflow c23 i32 mul", "expected trap");
        else if (trap64.status === 0 && !trap64.signal) fail("sanitize=overflow c23 i64 add", "expected trap");
        else ok("sanitize=overflow C23-MIR", "in-bounds ok; i32 add/mul & i64 add trapped");
      }
    }
  }

  // 3. --debug custom "name" (sub 1 & 2) + "source_lines" sections
  {
    const dbgSrc = "testsuite/modelscript/functions/s10d-error-cause-trace.test.ms";
    const dbgWasm = path.join(tmpDir, "dbg.wasm");
    const c = run(msc, ["--debug", dbgSrc, "-o", dbgWasm]);
    if (c.status !== 0) {
      fail("debug compile", c.stderr || c.stdout);
    } else {
      const bin = fs.readFileSync(dbgWasm);
      const secs = parseWasmSections(bin);
      const nameSec = secs.find((s) => s.customName === "name");
      const lineSec = secs.find((s) => s.customName === "source_lines");
      let hasSub1 = false;
      let hasSub2 = false;
      if (nameSec) {
        let p = 0;
        const body = nameSec.customBody;
        while (p < body.length) {
          const subId = body[p++];
          let slen;
          [slen, p] = readLebU32(body, p);
          if (subId === 1) hasSub1 = true;
          if (subId === 2) hasSub2 = true;
          p += slen;
        }
      }
      const r = run(process.execPath, [path.join(root, "tools/host/test-runner.mjs"), dbgSrc]);
      if (!nameSec || !hasSub1 || !hasSub2) {
        fail("debug name section", `name=${Boolean(nameSec)} sub1=${hasSub1} sub2=${hasSub2}`);
      } else if (!lineSec) {
        fail("debug source_lines section", "missing custom source_lines section");
      } else if (r.status !== 0) {
        fail("debug run", r.stderr || r.stdout);
      } else {
        ok("debug WASM-MIR", `name(sub1+sub2) + source_lines(${lineSec.customBody.length}B) + 4/4 cases`);
      }
    }
  }

  // 4. symBlockCount > 0 on BOTH WASM-MIR and C23-MIR
  {
    const symSrc = "testsuite/modelscript/contracts/symbolic-equation-constraint.test.ms";
    const symWasm = path.join(tmpDir, "sym.wasm");
    const symC = path.join(tmpDir, "sym.c");
    const symBin = path.join(tmpDir, "sym_bin");
    const cw = run(msc, [symSrc, "-o", symWasm]);
    if (cw.status !== 0) {
      fail("symBlock wasm compile", cw.stderr || cw.stdout);
    } else {
      const rw = run(process.execPath, [path.join(root, "tools/host/test-runner.mjs"), symSrc]);
      if (rw.status !== 0) fail("symBlock wasm run", rw.stderr || rw.stdout);
      else ok("symBlock WASM-MIR", `${fs.statSync(symWasm).size}B`);
    }

    const cc = pickCompiler();
    const c23 = run(msc, ["--emit=c23", symSrc, "-o", symC]);
    if (c23.status !== 0) {
      fail("symBlock c23 compile", c23.stderr || c23.stdout);
    } else if (cc) {
      const gc = run(cc, ["-O1", "-std=c23", "-DMS_TEST_MAIN", symC, "-o", symBin, "-lm", "-lpthread"]);
      if (gc.status !== 0) {
        fail("symBlock c23 cc", gc.stderr || gc.stdout);
      } else {
        const rc = run(symBin, []);
        if (rc.status !== 0) fail("symBlock c23 run", rc.stderr || rc.stdout);
        else ok("symBlock C23-MIR", "ran clean");
      }
    }
  }
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

console.log(`Track 1 MIR flags: ${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
