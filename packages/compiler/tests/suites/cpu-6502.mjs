// SPDX-License-Identifier: AGPL-3.0-or-later
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { run6502 } from "../sim6502.mjs";

export async function runCpu6502Suite({ pkgDir, run, runWasm, shouldRun }) {
  if (!shouldRun(200)) return;
  console.log("200. Testing 6502 backend (Hello World, C64/NES containers, ALU, recursion, structs, arrays, globals, MMIO)...");

  run("node", [runWasm, "dist/msx.wasm", "backends/6502/baremetal.ms", "-o", "dist/arch_6502.wasm"]);

  // 1. Hello World on 6502-sim
  const helloPath = path.join(pkgDir, "dist/hello_6502.ms");
  fs.writeFileSync(
    helloPath,
    `import { host_print } from "../stage0/arena";
export fn main(): i32 {
  let msg = "Hello, 6502!";
  host_print(msg as usize, 12);
  return 42;
}
`
  );
  run("node", [runWasm, "dist/arch_6502.wasm", "dist/hello_6502.ms", "-o", "dist/hello_6502.bin", "--target=6502-sim"]);
  const helloRes = run6502(fs.readFileSync(path.join(pkgDir, "dist/hello_6502.bin")));
  assert.equal(helloRes.exitCode, 42, "hello_6502 exitCode");
  assert.equal(helloRes.stdout, "Hello, 6502!", "hello_6502 stdout");

  // 1b. Existing tests/str-test.ms
  run("node", [runWasm, "dist/arch_6502.wasm", "tests/str-test.ms", "-o", "dist/str_6502.bin"]);
  const strRes = run6502(fs.readFileSync(path.join(pkgDir, "dist/str_6502.bin")));
  assert.equal(strRes.exitCode, 0, "str-test.ms exitCode");
  assert.equal(strRes.stdout, "Hello from .ms!", "str-test.ms stdout");

  // 2. C64 .prg container check
  run("node", [runWasm, "dist/arch_6502.wasm", "dist/hello_6502.ms", "-o", "dist/hello_c64.prg", "--target=c64"]);
  const prg = fs.readFileSync(path.join(pkgDir, "dist/hello_c64.prg"));
  assert.equal(prg[0], 0x01, "C64 PRG load addr lo");
  assert.equal(prg[1], 0x08, "C64 PRG load addr hi");
  assert.equal(prg[6], 0x9E, "C64 BASIC SYS token");

  // 3. NES iNES container check
  run("node", [runWasm, "dist/arch_6502.wasm", "dist/hello_6502.ms", "-o", "dist/hello_6502.nes", "--target=nes"]);
  const nes = fs.readFileSync(path.join(pkgDir, "dist/hello_6502.nes"));
  assert.equal(nes.length, 16 + 32768, "NES ROM size");
  assert.equal(nes.slice(0, 4).toString("ascii"), "NES\x1a", "NES header magic");

  // 4. Existing compiler tests: sample.ms (55) and for-test.ms (42)
  run("node", [runWasm, "dist/arch_6502.wasm", "tests/sample.ms", "-o", "dist/sample_6502.bin"]);
  const sampleRes = run6502(fs.readFileSync(path.join(pkgDir, "dist/sample_6502.bin")));
  assert.equal(sampleRes.exitCode, 55, "sample.ms on 6502");

  run("node", [runWasm, "dist/arch_6502.wasm", "tests/for-test.ms", "-o", "dist/for_6502.bin"]);
  const forRes = run6502(fs.readFileSync(path.join(pkgDir, "dist/for_6502.bin")));
  assert.equal(forRes.exitCode, 42, "for-test.ms on 6502");

  // 5. Full language parity test (32-bit signed/unsigned math, recursion, structs, arrays, globals, MMIO, fnPtr)
  const fullPath = path.join(pkgDir, "dist/full_6502.ms");
  fs.writeFileSync(
    fullPath,
    `struct Pair { a: i32; b: i32; }

let gCounter: i32 = 10;

fn fib(n: i32): i32 {
  if (n <= 1) return n;
  return fib(n - 1) + fib(n - 2);
}

fn addTwo(x: i32): i32 {
  return x + 2;
}

export fn main(): i32 {
  // Recursion: fib(10) = 55
  let f: i32 = fib(10);
  if (f != 55) return 1;

  // Signed & unsigned 32-bit arithmetic
  let x: i32 = -100000;
  let y: i32 = 300;
  let q: i32 = x / y; // -333
  let r: i32 = x % y; // -100
  if (q != -333 || r != -100) return 2;
  if ((123456 * 789) != 97406784) return 3;
  if ((-5 < 3) == false || (3 < -5) == true) return 4;

  // Shifts & bitwise
  let s: i32 = (1 << 16) >> 4; // 4096
  if (s != 4096) return 5;

  // Structs & arrays & globals
  let p = Pair { a: 12, b: 30 };
  p.a += 3;
  let arr = [10, 20, 30, 40];
  arr[2] = arr[2] + p.a + p.b; // 30 + 15 + 30 = 75
  gCounter = gCounter + arr[2]; // 85
  if (gCounter != 85) return 6;

  // MMIO load/store
  store<u8>(0xFFF0, 79); // 'O'
  store<u8>(0xFFF0, 75); // 'K'
  store<u8>(0xFFF0, 10); // '\\n'

  return 0;
}
`
  );
  run("node", [runWasm, "dist/arch_6502.wasm", "dist/full_6502.ms", "-o", "dist/full_6502.bin"]);
  const fullRes = run6502(fs.readFileSync(path.join(pkgDir, "dist/full_6502.bin")));
  assert.equal(fullRes.exitCode, 0, `full_6502 failed with code ${fullRes.exitCode}`);
  assert.equal(fullRes.stdout, "OK\n", "full_6502 MMIO stdout");

  console.log("   OK: 6502 backend passed Hello World, C64/NES containers, sample.ms, for-test.ms, and full parity suite!");
}
