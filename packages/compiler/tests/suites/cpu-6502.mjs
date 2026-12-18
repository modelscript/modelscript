// SPDX-License-Identifier: AGPL-3.0-or-later
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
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
export function main(): i32 {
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

function fib(n: i32): i32 {
  if (n <= 1) return n;
  return fib(n - 1) + fib(n - 2);
}

function addTwo(x: i32): i32 {
  return x + 2;
}

export function main(): i32 {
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

  // 6. Shared std/io/streams stdoutWrite across 6502-sim, NES, and x86-64 bare metal
  run("node", [runWasm, "dist/arch_6502.wasm", "tests/hello-stdout.ms", "-o", "dist/hello_stdout_6502.bin", "--target=6502-sim"]);
  const simOut = run6502(fs.readFileSync(path.join(pkgDir, "dist/hello_stdout_6502.bin")), { maxSteps: 5_000_000 });
  assert.equal(simOut.exitCode, 0, "hello-stdout.ms on 6502-sim exitCode");
  assert.equal(simOut.stdout, "Hello, World!", "hello-stdout.ms on 6502-sim stdout");

  run("node", [runWasm, "dist/arch_6502.wasm", "tests/hello-stdout.ms", "-o", "dist/hello_stdout.nes", "--target=nes"]);
  const nesOutBuf = fs.readFileSync(path.join(pkgDir, "dist/hello_stdout.nes"));
  assert.equal(nesOutBuf.length, 16 + 32768, "hello-stdout.ms NES ROM size");
  const nesOut = run6502(nesOutBuf.subarray(16), { org: 0x8000, startPc: 0x8000, putcAddr: 0x4018, exitAddr: 0x4019, nesPpu: true, maxSteps: 5_000_000 });
  assert.equal(nesOut.exitCode, 0, "hello-stdout.ms on NES exitCode");
  assert.equal(nesOut.stdout, "Hello, World!", "hello-stdout.ms on NES stdout");
  // Verify CHR-RAM font tile 'H' (0x48 * 16 = 0x0480: 0xC6,0xC6,0xC6,0xFE,0xC6,0xC6,0xC6,0x00)
  assert.equal(nesOut.ppuVram[0x48 * 16 + 0], 0xC6, "NES CHR-RAM 'H' row 0");
  assert.equal(nesOut.ppuVram[0x48 * 16 + 3], 0xFE, "NES CHR-RAM 'H' row 3");
  assert.equal(nesOut.ppuVram[0x3F00], 0x0F, "NES PPU bg palette black");
  assert.equal(nesOut.ppuVram[0x3F01], 0x30, "NES PPU fg palette white");
  // Verify Nametable 0 at (row=2, col=2) contains "Hello, World!"
  const ntBase = 0x2000 + 2 * 32 + 2;
  const ntText = Buffer.from(nesOut.ppuVram.subarray(ntBase, ntBase + 13)).toString("ascii");
  assert.equal(ntText, "Hello, World!", "NES PPU nametable text");

  if (fs.existsSync(path.join(pkgDir, "dist/arch_x86_64_baremetal.wasm"))) {
    run("node", ["host/ms.mjs", "tests/hello-stdout.ms", "--target=x86_64-baremetal", "-o", "dist/hello_stdout_bm.bin"]);
    assert.ok(fs.readFileSync(path.join(pkgDir, "dist/hello_stdout_bm.bin")).length > 32, "hello-stdout.ms x86_64-baremetal");
  }
  if (fs.existsSync(path.join(pkgDir, "dist/arch_x86_64_kernel64.wasm")) && spawnSync("which", ["qemu-system-x86_64"], { encoding: "utf8" }).status === 0) {
    run("node", [runWasm, "dist/arch_x86_64_kernel64.wasm", "tests/hello-stdout.ms", "-o", "dist/hello_stdout_k64.elf"]);
    const serialLog = path.join(pkgDir, "dist/hello_stdout_k64.log");
    try { fs.unlinkSync(serialLog); } catch {}
    const qRes = spawnSync(
      "timeout",
      ["5", "qemu-system-x86_64", "-kernel", "dist/hello_stdout_k64.elf", "-display", "none", "-no-reboot", "-serial", `file:${serialLog}`],
      { cwd: pkgDir, encoding: "utf8" }
    );
    assert.equal(qRes.status, 0, "hello-stdout.ms QEMU exit status");
    assert.equal(fs.readFileSync(serialLog, "utf8"), "Hello, World!", "hello-stdout.ms on x86-64 QEMU COM1");
  }

  // 7. Barebones Mario-style NES platformer (OAM DMA, NMI, jump, ground collision, scrolling)
  run("node", [runWasm, "dist/arch_6502.wasm", "tests/nes-mario.ms", "-o", "dist/nes_mario.nes", "--target=nes", "--mirror=v"]);
  const marioBuf = fs.readFileSync(path.join(pkgDir, "dist/nes_mario.nes"));
  assert.equal(marioBuf.length, 16 + 32768, "nes_mario.nes ROM size");
  assert.equal(marioBuf[6] & 1, 1, "nes_mario.nes vertical mirroring");
  const marioOut = run6502(marioBuf.subarray(16), {
    org: 0x8000,
    startPc: 0x8000,
    nesPpu: true,
    maxSteps: 7_000_000,
    padScript: (f) => (f >= 15 && f <= 45 ? 0x81 : 0x01),
  });
  assert.ok(marioOut.minPlayerY < 175, `nes_mario jumped (minPlayerY=${marioOut.minPlayerY})`);
  assert.ok(marioOut.maxScrollX > 40, `nes_mario scrolled right (maxScrollX=${marioOut.maxScrollX})`);
  assert.equal(marioOut.oam[3], 112, "nes_mario camera-locked player screenX=112");

  console.log("   OK: 6502 backend passed Hello World, C64/NES containers, sample.ms, for-test.ms, shared stdout, nes-mario, and full parity suite!");
}
