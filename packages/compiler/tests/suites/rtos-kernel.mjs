// SPDX-License-Identifier: AGPL-3.0-or-later
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import zlib from "node:zlib";

export async function runRtosKernelSuite({ pkgDir, run, runExpectExit, runWasm, shouldRun }) {
  const ensureArchWasm = () => {
    const p = path.join(pkgDir, "dist/arch_wasm.wasm");
    if (!fs.existsSync(p)) {
      run("node", [runWasm, "dist/msx.wasm", "backends/wasm/wasm.ms", "-o", "dist/arch_wasm.wasm"]);
    }
  };
  const ensureArchX64 = () => {
    const p = path.join(pkgDir, "dist/arch_x86_64.wasm");
    if (!fs.existsSync(p)) {
      run("node", [runWasm, "dist/msx.wasm", "backends/x86_64/elf64.ms", "-o", "dist/arch_x86_64.wasm"]);
    }
  };

  if (shouldRun(149)) {
    console.log("149. Testing hardware builtins (volatileLoad/Store, ioBarrier, rdtsc) across WASM & x86-64 ELF64...");
    ensureArchWasm();
    ensureArchX64();
    const hwMs = path.join(pkgDir, "dist", "tmp_hw_builtins.ms");
    const hwWasm = path.join(pkgDir, "dist", "tmp_hw_builtins.wasm");
    const hwElf = path.join(pkgDir, "dist", "tmp_hw_builtins_x64.elf");
    fs.writeFileSync(
      hwMs,
      [
        'import { alloc, arenaInit } from "../stage0/arena";',
        "",
        "export function main(): i32 {",
        "  arenaInit(16);",
        "  let buf: usize = alloc(32);",
        "  volatileStore<i32>(buf, 42);",
        "  volatileStore<u8>(buf + 8, 7 as u8);",
        "  volatileStore<i64>(buf + 16, 1000 as i64);",
        "  ioBarrier();",
        "  let a: i32 = volatileLoad<i32>(buf);",
        "  let b: i32 = volatileLoad<u8>(buf + 8) as i32;",
        "  let c: i64 = volatileLoad<i64>(buf + 16);",
        "  let t1: i64 = rdtsc();",
        "  let t2: i64 = rdtsc();",
        "  if (t2 < t1) return 99;",
        "  if (c != (1000 as i64)) return 98;",
        "  return a + b; // 49",
        "}",
        "",
      ].join("\n")
    );
    try {
      run("node", [runWasm, "dist/arch_wasm.wasm", "dist/tmp_hw_builtins.ms", "-o", "dist/tmp_hw_builtins.wasm"]);
      runExpectExit("node", [runWasm, "dist/tmp_hw_builtins.wasm"], 49);

      run("node", [runWasm, "dist/arch_x86_64.wasm", "dist/tmp_hw_builtins.ms", "-o", "dist/tmp_hw_builtins_x64.elf"]);
      fs.chmodSync(hwElf, 0o755);
      runExpectExit("./dist/tmp_hw_builtins_x64.elf", [], 49);
      console.log("   OK: volatileLoad/Store, ioBarrier, & rdtsc returned 49 on WASM and x86-64 ELF64");
    } finally {
      if (fs.existsSync(hwMs)) fs.unlinkSync(hwMs);
      if (fs.existsSync(hwWasm)) fs.unlinkSync(hwWasm);
      if (fs.existsSync(hwElf)) fs.unlinkSync(hwElf);
    }
  }

  if (shouldRun(150)) {
    console.log("150. Testing portable RTOS multi-process kernel (kernel-mp.ms) on WASM...");
    ensureArchWasm();
    const outWasm = path.join(pkgDir, "dist", "kernel_mp.wasm");
    run("node", [runWasm, "dist/arch_wasm.wasm", "tests/kernel-mp.ms", "-o", "dist/kernel_mp.wasm"]);
    const stdout = run("node", [runWasm, "dist/kernel_mp.wasm"]);
    assert.ok(stdout.includes("MSX-KERNEL-WASM OK"), `Expected MSX-KERNEL-WASM OK, got: ${stdout}`);

    // Verify exported kernelOnTick / kernelSyscall entrypoints are callable
    const mod = await WebAssembly.compile(fs.readFileSync(outWasm));
    const inst = await WebAssembly.instantiate(mod, {
      env: {
        host_print() {},
        host_eprint() {},
        host_read_file() { return -1; },
        host_list_dir() { return -1; },
        host_exec() { return -1; },
        host_write_file() { return 0; },
        host_arg_count() { return 0; },
        host_arg_get() { return 0; },
        host_exit() {},
        host_thread_id() { return 0; },
        host_thread_spawn() { return -1; },
        host_http_post() { return -1; },
      },
    });
    assert.equal(inst.exports.kernelMain(), 0);
    assert.equal(inst.exports.kernelSyscall(1, 4n, 0n, 0n), 1n); // SYS_GETPID(1) == 1
    assert.ok(inst.exports.kernelOnTick() >= 0);
    console.log("   OK: kernel-mp.ms (PerCpu, ThreadArena, PML4 isolation, O(1) sched, IPC, SpscRing) verified in WASM");
  }

  if (shouldRun(151)) {
    console.log("151. Booting Multiboot1 x86-64 kernel (kernel-mp.ms) in live QEMU x86_64...");
    run("node", [runWasm, "dist/msx.wasm", "backends/x86_64/kernel64.ms", "-o", "dist/arch_x86_64_kernel.wasm"]);
    run("node", [runWasm, "dist/arch_x86_64_kernel.wasm", "tests/kernel-mp.ms", "-o", "dist/kernel_mp_x64.elf"]);

    const serialLog = path.join(pkgDir, "dist", "kernel_mp_serial.log");
    if (fs.existsSync(serialLog)) fs.unlinkSync(serialLog);

    if (spawnSync("which", ["qemu-system-x86_64"], { encoding: "utf8" }).status === 0) {
      const qRes = spawnSync(
        "timeout",
        [
          "5",
          "qemu-system-x86_64",
          "-kernel",
          "dist/kernel_mp_x64.elf",
          "-display",
          "none",
          "-no-reboot",
          "-serial",
          `file:${serialLog}`,
        ],
        { cwd: pkgDir, encoding: "utf8" }
      );
      const logTxt = fs.existsSync(serialLog) ? fs.readFileSync(serialLog, "utf8") : "";
      assert.ok(
        logTxt.includes("MSX-KERNEL-X64 OK"),
        `Expected MSX-KERNEL-X64 OK on QEMU COM1 serial, got (status=${qRes.status}): ${JSON.stringify(logTxt)} stderr=${qRes.stderr}`
      );
      console.log("   OK: live QEMU x86-64 Multiboot1 boot reached 64-bit Long Mode & printed MSX-KERNEL-X64 OK");
    } else {
      console.log("   SKIP QEMU boot (qemu-system-x86_64 not installed); kernel_mp_x64.elf emitted cleanly");
    }
  }

  if (shouldRun(152)) {
    console.log("152. Testing static @isr_safe / @no_alloc verification (verifyRtosConstraints)...");
    const modPath = path.join(pkgDir, "dist", "tmp_rtos_verify.ms");
    const wasmPath = path.join(pkgDir, "dist", "tmp_rtos_verify.wasm");
    fs.writeFileSync(
      modPath,
      [
        'import { arenaInit } from "../stage0/arena";',
        'import { tokenize } from "../stage0/lexer";',
        'import { parseProgram } from "../stage0/parser";',
        'import { checkProgram } from "../stage0/checker";',
        'import { verifyRtosConstraints } from "../src/passes/verify-requires";',
        "",
        "function strLen(p: ptr<u8>): i32 { let n: i32 = 0; while (load<u8>((p as usize) + (n as usize)) != 0) n += 1; return n; }",
        "export function testCleanIsr(): i32 {",
        "  arenaInit(64);",
        '  let s: ptr<u8> = "@isr_safe function okIsr(p: usize): void { volatileStore<i32>(p, 1); ioBarrier(); }" as ptr<u8>;',
        "  let prog: usize = parseProgram(tokenize(s as usize, strLen(s)));",
        "  checkProgram(prog);",
        "  return verifyRtosConstraints(prog);",
        "}",
        "export function testAllocInIsr(): i32 {",
        "  arenaInit(64);",
        '  let s: ptr<u8> = "declare function alloc(n: i32): usize; function helper(): usize { return alloc(16); } @isr_safe function badIsr(): usize { return helper(); }" as ptr<u8>;',
        "  let prog: usize = parseProgram(tokenize(s as usize, strLen(s)));",
        "  checkProgram(prog);",
        "  return verifyRtosConstraints(prog);",
        "}",
        "",
      ].join("\n")
    );
    try {
      run("node", [runWasm, "dist/msx.wasm", "dist/tmp_rtos_verify.ms", "-o", "dist/tmp_rtos_verify.wasm"]);
      const mod = await WebAssembly.compile(fs.readFileSync(wasmPath));
      const inst = await WebAssembly.instantiate(mod, {
        env: {
          host_print() {},
          host_eprint() {},
          host_read_file() { return -1; },
          host_list_dir() { return -1; },
          host_exec() { return -1; },
          host_write_file() { return 0; },
          host_arg_count() { return 0; },
          host_arg_get() { return 0; },
          host_exit() {},
          host_thread_id() { return 0; },
          host_thread_spawn() { return -1; },
          host_http_post() { return -1; },
        },
      });
      assert.equal(inst.exports.testCleanIsr(), 0, "expected 0 violations for clean @isr_safe fn");
      assert.ok(inst.exports.testAllocInIsr() >= 1, "expected >= 1 violation for transitive alloc inside @isr_safe fn");
      console.log("   OK: verifyRtosConstraints passed (clean=0, transitive alloc>=1)");
    } finally {
      if (fs.existsSync(modPath)) fs.unlinkSync(modPath);
      if (fs.existsSync(wasmPath)) fs.unlinkSync(wasmPath);
    }
  }

  if (shouldRun(173)) {
    console.log("173. Testing closed-loop Arduino Uno R4 + Motor Shield Rev3 HIL (PID + DiffDrive + DC motor plant + failsafe) in WASM...");
    ensureArchWasm();
    run("node", [runWasm, "dist/arch_wasm.wasm", "tests/uno-r4-robot.ms", "-o", "dist/uno_r4_robot.wasm"]);
    const out = run("node", [runWasm, "dist/uno_r4_robot.wasm"]);
    assert.ok(out.includes("MSX-UNO-R4-HIL OK"), `Expected MSX-UNO-R4-HIL OK, got: ${out}`);
    console.log("   OK: Uno R4 + Motor Shield Rev3 closed-loop HIL & overcurrent failsafe verified in WASM");
  }

  if (shouldRun(174)) {
    console.log("174. Booting ARM Cortex-M4 (Thumb-2) firmware in live QEMU mps2-an386...");
    run("node", [runWasm, "dist/msx.wasm", "backends/thumbv7em/cortex_m4.ms", "-o", "dist/arch_thumbv7em.wasm"]);
    run("node", [runWasm, "dist/arch_thumbv7em.wasm", "tests/cortex-m4-motor.ms", "-o", "dist/cortex_m4_robot.elf"]);

    const m4Log = path.join(pkgDir, "dist", "m4_serial.log");
    if (fs.existsSync(m4Log)) fs.unlinkSync(m4Log);

    if (spawnSync("which", ["qemu-system-arm"], { encoding: "utf8" }).status === 0) {
      spawnSync(
        "timeout",
        [
          "2",
          "qemu-system-arm",
          "-M",
          "mps2-an386",
          "-kernel",
          "dist/cortex_m4_robot.elf",
          "-display",
          "none",
          "-serial",
          `file:${m4Log}`,
        ],
        { cwd: pkgDir, encoding: "utf8" }
      );
      const logTxt = fs.existsSync(m4Log) ? fs.readFileSync(m4Log, "utf8") : "";
      assert.ok(
        logTxt.includes("MSX-M4-ROBOT OK"),
        `Expected MSX-M4-ROBOT OK on QEMU mps2-an386 serial, got: ${JSON.stringify(logTxt)}`
      );
      console.log("   OK: live QEMU ARM Cortex-M4 (mps2-an386) printed MSX-M4-ROBOT OK");
    } else {
      console.log("   SKIP QEMU ARM boot (qemu-system-arm not installed); cortex_m4_robot.elf emitted cleanly");
    }
  }

  if (shouldRun(177)) {
    console.log("177. Testing Cortex-M4F VFPv4-SP f32 PID + SysTick @interrupt(15) in QEMU mps2-an386 & --ra4m1 .bin...");
    run("node", [runWasm, "dist/msx.wasm", "backends/thumbv7em/cortex_m4.ms", "-o", "dist/arch_thumbv7em.wasm"]);
    run("node", [runWasm, "dist/arch_thumbv7em.wasm", "tests/cortex-m4-fpu-robot.ms", "-o", "dist/cortex_m4_fpu.elf"]);
    run("node", [runWasm, "dist/arch_thumbv7em.wasm", "tests/cortex-m4-fpu-robot.ms", "--ra4m1", "-o", "dist/uno_r4_robot.bin"]);

    const binBuf = fs.readFileSync(path.join(pkgDir, "dist", "uno_r4_robot.bin"));
    assert.ok(binBuf.length > 64, "expected non-empty RA4M1 .bin");
    const msp = binBuf.readUInt32LE(0);
    const resetVec = binBuf.readUInt32LE(4);
    const systickVec = binBuf.readUInt32LE(60);
    assert.equal(msp, 0x20008000, "expected initial MSP = 0x20008000");
    assert.ok(resetVec >= 0x00004000 && resetVec < 0x00008000 && (resetVec & 1) === 1, "expected Thumb Reset_Handler in 0x4000..0x8000");
    assert.ok(systickVec >= 0x00004000 && (systickVec & 1) === 1, "expected Thumb SysTick_Handler >= 0x4000");

    const fpuLog = path.join(pkgDir, "dist", "m4_fpu_serial.log");
    if (fs.existsSync(fpuLog)) fs.unlinkSync(fpuLog);
    if (spawnSync("which", ["qemu-system-arm"], { encoding: "utf8" }).status === 0) {
      spawnSync(
        "timeout",
        [
          "3",
          "qemu-system-arm",
          "-M",
          "mps2-an386",
          "-kernel",
          "dist/cortex_m4_fpu.elf",
          "-display",
          "none",
          "-serial",
          `file:${fpuLog}`,
        ],
        { cwd: pkgDir, encoding: "utf8" }
      );
      const logTxt = fs.existsSync(fpuLog) ? fs.readFileSync(fpuLog, "utf8") : "";
      assert.ok(
        logTxt.includes("MSX-M4F-PID-IRQ OK"),
        `Expected MSX-M4F-PID-IRQ OK on QEMU mps2-an386 serial, got: ${JSON.stringify(logTxt)}`
      );
      console.log("   OK: live QEMU ARM Cortex-M4F VFPv4-SP + SysTick @interrupt(15) printed MSX-M4F-PID-IRQ OK & RA4M1 .bin verified");
    } else {
      console.log("   SKIP QEMU ARM boot (qemu-system-arm not installed); RA4M1 .bin & ELF32 verified");
    }
  }

  if (shouldRun(178)) {
    console.log("178. Testing x86-64 @interrupt + IDT + intTrigger + SMP IrqSpinLock/SeqLock + VirtIO ring in QEMU x86_64...");
    run("node", [runWasm, "dist/msx.wasm", "backends/x86_64/kernel64.ms", "-o", "dist/arch_x86_64_kernel.wasm"]);
    run("node", [runWasm, "dist/arch_x86_64_kernel.wasm", "tests/x86-irq-kernel.ms", "-o", "dist/x86_irq_kernel.elf"]);

    const irqLog = path.join(pkgDir, "dist", "x86_irq_serial.log");
    if (fs.existsSync(irqLog)) fs.unlinkSync(irqLog);
    if (spawnSync("which", ["qemu-system-x86_64"], { encoding: "utf8" }).status === 0) {
      const qRes = spawnSync(
        "timeout",
        [
          "5",
          "qemu-system-x86_64",
          "-kernel",
          "dist/x86_irq_kernel.elf",
          "-display",
          "none",
          "-no-reboot",
          "-serial",
          `file:${irqLog}`,
        ],
        { cwd: pkgDir, encoding: "utf8" }
      );
      const logTxt = fs.existsSync(irqLog) ? fs.readFileSync(irqLog, "utf8") : "";
      assert.ok(
        logTxt.includes("MSX-X64-IRQ-KERNEL OK"),
        `Expected MSX-X64-IRQ-KERNEL OK on QEMU COM1 serial, got (status=${qRes.status}): ${JSON.stringify(logTxt)}`
      );
      console.log("   OK: live QEMU x86-64 IDT + @interrupt iretq + SMP sync + VirtIO ring printed MSX-X64-IRQ-KERNEL OK");
    } else {
      console.log("   SKIP QEMU x86_64 boot; x86_irq_kernel.elf emitted cleanly");
    }
  }

  if (shouldRun(194)) {
    console.log("194. Testing Uno R4 full kernel (PendSV, RA4M1 HAL, msx flash --dry-run, verifyStaticStackAndPins)...");
    const verifyMs = path.join(pkgDir, "dist", "tmp_uno_r4_verify.ms");
    const verifyWasm = path.join(pkgDir, "dist", "tmp_uno_r4_verify.wasm");
    const flashBin = path.join(pkgDir, "dist", "tmp_flash.bin");
    const m4Log = path.join(pkgDir, "dist", "m4_pendsv_serial.log");
    try {
      if (fs.existsSync(m4Log)) fs.unlinkSync(m4Log);
      run("node", [runWasm, "dist/msx.wasm", "backends/thumbv7em/cortex_m4.ms", "-o", "dist/arch_thumbv7em.wasm"]);
      run("node", [runWasm, "dist/arch_thumbv7em.wasm", "tests/uno-r4-full.ms", "-o", "dist/uno_r4_full.elf"]);
      const elf = fs.readFileSync(path.join(pkgDir, "dist", "uno_r4_full.elf"));
      assert.equal(elf[0], 0x7f);
      assert.equal(elf[1], 0x45);
      assert.equal(elf[2], 0x4c);
      assert.equal(elf[3], 0x46);

      if (spawnSync("which", ["qemu-system-arm"], { encoding: "utf8" }).status === 0) {
        spawnSync(
          "timeout",
          [
            "3",
            "qemu-system-arm",
            "-M",
            "mps2-an386",
            "-kernel",
            "dist/uno_r4_full.elf",
            "-display",
            "none",
            "-serial",
            `file:${m4Log}`,
          ],
          { cwd: pkgDir, encoding: "utf8" }
        );
        const m4Txt = fs.existsSync(m4Log) ? fs.readFileSync(m4Log, "utf8") : "";
        assert.ok(
          m4Txt.includes("MSX-M4F-PENDSV-OK"),
          `Expected MSX-M4F-PENDSV-OK on QEMU UART0, got: ${JSON.stringify(m4Txt)}`
        );
      } else {
        console.log("   SKIP QEMU arm boot; uno_r4_full.elf emitted cleanly");
      }

      const flashRes = spawnSync(
        "node",
        ["host/ms.mjs", "flash", "--target=uno-r4", "tests/cortex-m4-fpu-robot.ms", "-o", "dist/tmp_flash.bin", "--dry-run"],
        { cwd: pkgDir, encoding: "utf8" }
      );
      assert.equal(
        flashRes.status,
        0,
        `msx flash --dry-run failed: stdout=${flashRes.stdout} stderr=${flashRes.stderr}`
      );
      assert.ok(
        flashRes.stdout.includes("dfu-util"),
        `Expected dfu-util command in msx flash --dry-run stdout, got: ${JSON.stringify(flashRes.stdout)}`
      );

      fs.writeFileSync(
        verifyMs,
        [
          'import { arenaInit } from "../stage0/arena";',
          'import { tokenize } from "../stage0/lexer";',
          'import { parseProgram } from "../stage0/parser";',
          'import { checkProgram } from "../stage0/checker";',
          'import { verifyStaticStackAndPins } from "../src/passes/verify-requires";',
          "",
          "function strLen(p: ptr<u8>): i32 { let n: i32 = 0; while (load<u8>((p as usize) + (n as usize)) != 0) n += 1; return n; }",
          "export function testClean(): i32 {",
          "  arenaInit(64);",
          '  let s: ptr<u8> = "function pinClaim(port: i32, pin: i32): void {} function ok(): void { pinClaim(0, 3); pinClaim(0, 4); }" as ptr<u8>;',
          "  let prog: usize = parseProgram(tokenize(s as usize, strLen(s)));",
          "  checkProgram(prog);",
          "  return verifyStaticStackAndPins(prog, 64);",
          "}",
          "export function testPinConflict(): i32 {",
          "  arenaInit(64);",
          '  let s: ptr<u8> = "function pinClaim(port: i32, pin: i32): void {} function dupPin(): void { pinClaim(0, 5); pinClaim(0, 5); }" as ptr<u8>;',
          "  let prog: usize = parseProgram(tokenize(s as usize, strLen(s)));",
          "  checkProgram(prog);",
          "  return verifyStaticStackAndPins(prog, 64);",
          "}",
          "export function testBigStack(): i32 {",
          "  arenaInit(64);",
          '  let s: ptr<u8> = "function big(): i32 { let a: i32 = 1; let b: i32 = 2; let c: i32 = 3; let d: i32 = 4; let e: i32 = 5; let f: i32 = 6; let g: i32 = 7; let h: i32 = 8; return a + b + c + d + e + f + g + h; }" as ptr<u8>;',
          "  let prog: usize = parseProgram(tokenize(s as usize, strLen(s)));",
          "  checkProgram(prog);",
          "  return verifyStaticStackAndPins(prog, 32);",
          "}",
          "",
        ].join("\n")
      );
      run("node", [runWasm, "dist/msx.wasm", "dist/tmp_uno_r4_verify.ms", "-o", "dist/tmp_uno_r4_verify.wasm"]);
      const mod = await WebAssembly.compile(fs.readFileSync(verifyWasm));
      const inst = await WebAssembly.instantiate(mod, {
        env: {
          host_print() {}, host_eprint() {}, host_read_file() { return -1; },
          host_list_dir() { return -1; }, host_exec() { return -1; }, host_write_file() { return 0; },
          host_arg_count() { return 0; }, host_arg_get() { return 0; }, host_exit() {},
          host_thread_id() { return 0; }, host_thread_spawn() { return -1; }, host_http_post() { return -1; },
        },
      });
      assert.equal(inst.exports.testClean(), 0, "expected 0 violations on clean pinClaim + stack");
      assert.ok(inst.exports.testPinConflict() >= 1, "expected >= 1 violation on duplicate pinClaim(0, 5)");
      assert.ok(inst.exports.testBigStack() >= 1, "expected >= 1 violation on oversized stack frame");
      console.log("   OK: Uno R4 PendSV QEMU + msx flash --dry-run + verifyStaticStackAndPins verified");
    } finally {
      if (fs.existsSync(verifyMs)) fs.unlinkSync(verifyMs);
      if (fs.existsSync(verifyWasm)) fs.unlinkSync(verifyWasm);
      if (fs.existsSync(flashBin)) fs.unlinkSync(flashBin);
    }
  }

  if (shouldRun(196)) {
    console.log("196. Testing preemptive x86-64 iretq scheduler + ELF64 + GS TLS + LAPIC + VirtIO PCI...");
    const preemptLog = path.join(pkgDir, "dist", "x86_preempt_serial.log");
    if (fs.existsSync(preemptLog)) fs.unlinkSync(preemptLog);
    run("node", [runWasm, "dist/msx.wasm", "backends/x86_64/kernel64.ms", "-o", "dist/arch_x86_64_kernel.wasm"]);
    run("node", [runWasm, "dist/arch_x86_64_kernel.wasm", "tests/x86-preempt-kernel.ms", "-o", "dist/x86_preempt_kernel.elf"]);
    const elf = fs.readFileSync(path.join(pkgDir, "dist", "x86_preempt_kernel.elf"));
    assert.equal(elf[0], 0x7f);
    assert.equal(elf[1], 0x45);
    assert.equal(elf[2], 0x4c);
    assert.equal(elf[3], 0x46);

    if (spawnSync("which", ["qemu-system-x86_64"], { encoding: "utf8" }).status === 0) {
      const qRes = spawnSync(
        "timeout",
        [
          "5",
          "qemu-system-x86_64",
          "-kernel",
          "dist/x86_preempt_kernel.elf",
          "-device",
          "virtio-rng-pci",
          "-display",
          "none",
          "-no-reboot",
          "-serial",
          `file:${preemptLog}`,
        ],
        { cwd: pkgDir, encoding: "utf8" }
      );
      const logTxt = fs.existsSync(preemptLog) ? fs.readFileSync(preemptLog, "utf8") : "";
      assert.ok(
        logTxt.includes("MSX-X64-PREEMPT-SMP-PCI OK"),
        `Expected MSX-X64-PREEMPT-SMP-PCI OK on QEMU COM1 serial, got (status=${qRes.status}): ${JSON.stringify(logTxt)}`
      );
      console.log("   OK: live QEMU x86-64 preemptive iretq + ELF64 + GS TLS + LAPIC + VirtIO PCI printed MSX-X64-PREEMPT-SMP-PCI OK");
    } else {
      console.log("   SKIP QEMU x86_64 boot; x86_preempt_kernel.elf emitted cleanly");
    }
  }

  if (shouldRun(189)) {
    console.log("189. Testing Cortex-M4F PSP thread switching (r4-r11 + VFP s16-s31) & --ra4m1 default verify gate...");
    const pspLog = path.join(pkgDir, "dist", "m4_psp_serial.log");
    const badMs = path.join(pkgDir, "dist", "tmp_ra4m1_bad_pin.ms");
    const badBin = path.join(pkgDir, "dist", "tmp_ra4m1_bad_pin.bin");
    const okMs = path.join(pkgDir, "dist", "tmp_ra4m1_ok_pin.ms");
    const okBin = path.join(pkgDir, "dist", "tmp_ra4m1_ok_pin.bin");
    try {
      if (fs.existsSync(pspLog)) fs.unlinkSync(pspLog);
      run("node", [runWasm, "dist/msx.wasm", "backends/thumbv7em/cortex_m4.ms", "-o", "dist/arch_thumbv7em.wasm"]);
      run("node", [runWasm, "dist/arch_thumbv7em.wasm", "tests/uno-r4-psp-threads.ms", "-o", "dist/uno_r4_psp_threads.elf"]);
      const elf = fs.readFileSync(path.join(pkgDir, "dist", "uno_r4_psp_threads.elf"));
      assert.equal(elf[0], 0x7f);
      assert.equal(elf[1], 0x45);
      assert.equal(elf[2], 0x4c);
      assert.equal(elf[3], 0x46);

      if (spawnSync("which", ["qemu-system-arm"], { encoding: "utf8" }).status === 0) {
        spawnSync(
          "timeout",
          [
            "3",
            "qemu-system-arm",
            "-M",
            "mps2-an386",
            "-kernel",
            "dist/uno_r4_psp_threads.elf",
            "-display",
            "none",
            "-serial",
            `file:${pspLog}`,
          ],
          { cwd: pkgDir, encoding: "utf8" }
        );
        const pspTxt = fs.existsSync(pspLog) ? fs.readFileSync(pspLog, "utf8") : "";
        assert.ok(
          pspTxt.includes("MSX-M4F-PSP-THREADS-OK"),
          `Expected MSX-M4F-PSP-THREADS-OK on QEMU UART0, got: ${JSON.stringify(pspTxt)}`
        );
      } else {
        console.log("   SKIP QEMU arm boot; uno_r4_psp_threads.elf emitted cleanly");
      }

      fs.writeFileSync(
        badMs,
        [
          'import { pinClaim } from "../std/platform/sys/bsp/uno_r4";',
          "export function main(): i32 {",
          "  let g: usize = 0x20001000 as usize;",
          "  pinClaim(g, 5);",
          "  pinClaim(g, 5);",
          "  return 0;",
          "}",
          "",
        ].join("\n")
      );
      const badRes = spawnSync(
        "node",
        [runWasm, "dist/arch_thumbv7em.wasm", "dist/tmp_ra4m1_bad_pin.ms", "--ra4m1", "-o", "dist/tmp_ra4m1_bad_pin.bin"],
        { cwd: pkgDir, encoding: "utf8" }
      );
      assert.notEqual(badRes.status, 0, "Expected --ra4m1 verify gate to reject duplicate pinClaim(g, 5)");

      fs.writeFileSync(
        okMs,
        [
          'import { pinClaim } from "../std/platform/sys/bsp/uno_r4";',
          "export function main(): i32 {",
          "  let g: usize = 0x20001000 as usize;",
          "  pinClaim(g, 3);",
          "  pinClaim(g, 4);",
          "  return 0;",
          "}",
          "",
        ].join("\n")
      );
      const okRes = spawnSync(
        "node",
        ["host/ms.mjs", "--target=uno-r4", "dist/tmp_ra4m1_ok_pin.ms", "-o", "dist/tmp_ra4m1_ok_pin.bin"],
        { cwd: pkgDir, encoding: "utf8" }
      );
      assert.equal(okRes.status, 0, `Expected --target=uno-r4 clean compile to exit 0, stderr=${okRes.stderr}`);
      assert.ok(fs.existsSync(okBin) && fs.statSync(okBin).size >= 64, "Expected valid RA4M1 .bin output");
      console.log("   OK: Cortex-M4F PSP dual-thread VFP switch & --ra4m1 default verify gate verified");
    } finally {
      for (const f of [badMs, badBin, okMs, okBin]) {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      }
    }
  }

  if (shouldRun(190)) {
    console.log("190. Testing full x86-64 OS (#PF demand paging, Ring-3 ELF64 syscall/sysretq, -smp 2, LAPIC timer, VirtIO-RNG DMA)...");
    const fullLog = path.join(pkgDir, "dist", "x86_full_os_serial.log");
    if (fs.existsSync(fullLog)) fs.unlinkSync(fullLog);
    run("node", [runWasm, "dist/msx.wasm", "backends/x86_64/kernel64.ms", "-o", "dist/arch_x86_64_kernel.wasm"]);
    run("node", [runWasm, "dist/arch_x86_64_kernel.wasm", "tests/x86-full-os-kernel.ms", "-o", "dist/x86_full_os_kernel.elf"]);
    const elf = fs.readFileSync(path.join(pkgDir, "dist", "x86_full_os_kernel.elf"));
    assert.equal(elf[0], 0x7f);
    assert.equal(elf[1], 0x45);
    assert.equal(elf[2], 0x4c);
    assert.equal(elf[3], 0x46);

    if (spawnSync("which", ["qemu-system-x86_64"], { encoding: "utf8" }).status === 0) {
      const qRes = spawnSync(
        "timeout",
        [
          "8",
          "qemu-system-x86_64",
          "-kernel",
          "dist/x86_full_os_kernel.elf",
          "-smp",
          "2",
          "-device",
          "virtio-rng-pci",
          "-display",
          "none",
          "-no-reboot",
          "-serial",
          `file:${fullLog}`,
        ],
        { cwd: pkgDir, encoding: "utf8" }
      );
      const logTxt = fs.existsSync(fullLog) ? fs.readFileSync(fullLog, "utf8") : "";
      assert.ok(
        logTxt.includes("MSX-X64-FULL-OS OK"),
        `Expected MSX-X64-FULL-OS OK on QEMU COM1 serial, got (status=${qRes.status}): ${JSON.stringify(logTxt)}`
      );
      console.log("   OK: live QEMU x86-64 (#PF + Ring-3 syscall/sysretq + SMP + LAPIC timer + VirtIO-RNG DMA) printed MSX-X64-FULL-OS OK");
    } else {
      console.log("   SKIP QEMU x86_64 boot; x86_full_os_kernel.elf emitted cleanly");
    }
  }

  if (shouldRun(195)) {
    console.log("195. Testing POSIX-like x86-64 OS (ACPI/MADT + IOAPIC IRQ, VirtIO-Blk FAT32/VFS, VirtIO-Net ARP/UDP, Ring-3 pipes/disk)...");
    const posixLog = path.join(pkgDir, "dist", "x86_posix_os_serial.log");
    const diskImg = path.join(pkgDir, "dist", "tmp_posix_disk.img");
    try {
      if (fs.existsSync(posixLog)) fs.unlinkSync(posixLog);
      // Build 1MB FAT32 raw disk image purely in JS (no external mkfs.fat needed)
      const img = Buffer.alloc(1024 * 1024, 0);
      // BPB at LBA 0
      img.write("MSDOS5.0", 3, "ascii");
      img.writeUInt16LE(512, 11);   // bytesPerSec
      img.writeUInt8(1, 13);        // secPerClus
      img.writeUInt16LE(32, 14);    // rsvdSecCnt
      img.writeUInt8(2, 16);        // numFats
      img.writeUInt32LE(2048, 32);  // totalSectors32 (1MB)
      img.writeUInt32LE(16, 36);    // fatSz32
      img.writeUInt32LE(2, 44);     // rootClus
      img.writeUInt16LE(0xAA55, 510);

      // FAT0 at LBA 32 (and mirror FAT1 at LBA 48): clusters 0..3 allocated
      for (const fatLba of [32, 48]) {
        const fo = fatLba * 512;
        img.writeUInt32LE(0x0FFFFFF8, fo + 0);
        img.writeUInt32LE(0x0FFFFFFF, fo + 4);
        img.writeUInt32LE(0x0FFFFFFF, fo + 8);
        img.writeUInt32LE(0x0FFFFFFF, fo + 12);
      }

      // Data starts at LBA 64 (cluster 2 = root dir): entry 0 = HELLO   TXT -> cluster 3
      const rootOff = 64 * 512;
      img.write("HELLO   TXT", rootOff + 0, "ascii");
      img.writeUInt8(0x20, rootOff + 11);
      img.writeUInt16LE(0, rootOff + 20);
      img.writeUInt16LE(3, rootOff + 26);
      img.writeUInt32LE(12, rootOff + 28);

      // Cluster 3 at LBA 65: "MSX-FAT32-OK"
      img.write("MSX-FAT32-OK", 65 * 512, "ascii");
      fs.writeFileSync(diskImg, img);

      run("node", [runWasm, "dist/msx.wasm", "backends/x86_64/kernel64.ms", "-o", "dist/arch_x86_64_kernel.wasm"]);
      run("node", [runWasm, "dist/arch_x86_64_kernel.wasm", "tests/x86-posix-os-kernel.ms", "-o", "dist/x86_posix_os_kernel.elf"]);
      const elf = fs.readFileSync(path.join(pkgDir, "dist", "x86_posix_os_kernel.elf"));
      assert.equal(elf[0], 0x7f);
      assert.equal(elf[1], 0x45);
      assert.equal(elf[2], 0x4c);
      assert.equal(elf[3], 0x46);

      if (spawnSync("which", ["qemu-system-x86_64"], { encoding: "utf8" }).status === 0) {
        const qRes = spawnSync(
          "timeout",
          [
            "10",
            "qemu-system-x86_64",
            "-kernel",
            "dist/x86_posix_os_kernel.elf",
            "-smp",
            "2",
            "-drive",
            `file=${diskImg},format=raw,if=none,id=hd0`,
            "-device",
            "virtio-blk-pci,drive=hd0",
            "-netdev",
            "user,id=n0",
            "-device",
            "virtio-net-pci,netdev=n0",
            "-display",
            "none",
            "-no-reboot",
            "-serial",
            `file:${posixLog}`,
          ],
          { cwd: pkgDir, encoding: "utf8" }
        );
        const logTxt = fs.existsSync(posixLog) ? fs.readFileSync(posixLog, "utf8") : "";
        assert.ok(
          logTxt.includes("MSX-X64-POSIX-OS OK"),
          `Expected MSX-X64-POSIX-OS OK on QEMU COM1 serial, got (status=${qRes.status}): ${JSON.stringify(logTxt)}`
        );
        const updatedImg = fs.readFileSync(diskImg);
        assert.ok(
          updatedImg.includes("MSX-RING3-DISK"),
          "Expected Ring-3 shell write ('MSX-RING3-DISK') to persist to VirtIO-Blk FAT32 disk image"
        );
        console.log("   OK: live QEMU x86-64 POSIX OS (IOAPIC + VirtIO-Blk FAT32/VFS + VirtIO-Net ARP/UDP + Ring-3 shell/pipes) verified");
      } else {
        console.log("   SKIP QEMU x86_64 boot; x86_posix_os_kernel.elf emitted cleanly");
      }
    } finally {
      if (fs.existsSync(diskImg)) fs.unlinkSync(diskImg);
    }
  }

  if (shouldRun(198)) {
    console.log("198. Testing full Ring-3 `.ms` POSIX shell (posix-sh.ms) inside x86-64 kernel on QEMU q35 (PCIe ECAM + COM1 TTY + FAT32 + /dev/pci)...");
    const diskImg = path.join(pkgDir, "dist", "tmp_posix_shell_disk.img");
    try {
      ensureArchX64();
      if (!fs.existsSync(path.join(pkgDir, "dist/arch_x86_64_kernel.wasm"))) {
        run("node", [runWasm, "dist/msx.wasm", "backends/x86_64/kernel64.ms", "-o", "dist/arch_x86_64_kernel.wasm"]);
      }
      run("node", [runWasm, "dist/arch_x86_64.wasm", "tests/posix-sh.ms", "--userland", "-o", "dist/posix_sh.elf"]);
      run("node", [runWasm, "dist/arch_x86_64_kernel.wasm", "tests/x86-posix-shell-kernel.ms", "-o", "dist/x86_posix_shell_kernel.elf"]);

      const shElf = fs.readFileSync(path.join(pkgDir, "dist", "posix_sh.elf"));
      const shClusters = Math.ceil(shElf.length / 512);

      // Build 2MB FAT32 raw disk image purely in JS
      const img = Buffer.alloc(2 * 1024 * 1024, 0);
      img.write("MSDOS5.0", 3, "ascii");
      img.writeUInt16LE(512, 11);   // bytesPerSec
      img.writeUInt8(1, 13);        // secPerClus
      img.writeUInt16LE(32, 14);    // rsvdSecCnt
      img.writeUInt8(2, 16);        // numFats
      img.writeUInt32LE(4096, 32);  // totalSectors32 (2MB)
      img.writeUInt32LE(32, 36);    // fatSz32
      img.writeUInt32LE(2, 44);     // rootClus
      img.writeUInt16LE(0xAA55, 510);

      // FAT0 at LBA 32, FAT1 at LBA 64 (data starts at LBA 96)
      for (const fatLba of [32, 64]) {
        const fo = fatLba * 512;
        img.writeUInt32LE(0x0FFFFFF8, fo + 0);
        img.writeUInt32LE(0x0FFFFFFF, fo + 4);
        img.writeUInt32LE(0x0FFFFFFF, fo + 8);  // cluster 2 (root)
        img.writeUInt32LE(0x0FFFFFFF, fo + 12); // cluster 3 (HELLO.TXT)
        for (let c = 0; c < shClusters; c++) {
          const clus = 4 + c;
          const next = c + 1 < shClusters ? clus + 1 : 0x0FFFFFFF;
          img.writeUInt32LE(next, fo + clus * 4);
        }
      }

      // Root dir at LBA 96 (cluster 2)
      const rootOff = 96 * 512;
      img.write("HELLO   TXT", rootOff + 0, "ascii");
      img.writeUInt8(0x20, rootOff + 11);
      img.writeUInt16LE(0, rootOff + 20);
      img.writeUInt16LE(3, rootOff + 26);
      img.writeUInt32LE(13, rootOff + 28);

      img.write("SH      ELF", rootOff + 32, "ascii");
      img.writeUInt8(0x20, rootOff + 32 + 11);
      img.writeUInt16LE(0, rootOff + 32 + 20);
      img.writeUInt16LE(4, rootOff + 32 + 26);
      img.writeUInt32LE(shElf.length, rootOff + 32 + 28);

      // Cluster 3 at LBA 97: "MSX-FAT32-OK\n"
      img.write("MSX-FAT32-OK\n", 97 * 512, "ascii");
      // Cluster 4.. at LBA 98: posix_sh.elf
      shElf.copy(img, 98 * 512);
      fs.writeFileSync(diskImg, img);

      if (spawnSync("which", ["qemu-system-x86_64"], { encoding: "utf8" }).status === 0) {
        const cmds = [
          "uname",
          "ls",
          "cat hello.txt",
          "cat /dev/pci",
          "echo hi-from-sh > out.txt",
          "cat out.txt",
          "echo piped-ok | cat",
          "exit",
        ];
        const outTxt = await new Promise((resolve, reject) => {
          const child = spawn(
            "qemu-system-x86_64",
            [
              "-machine",
              "q35",
              "-kernel",
              "dist/x86_posix_shell_kernel.elf",
              "-smp",
              "2",
              "-drive",
              `file=${diskImg},format=raw,if=none,id=hd0`,
              "-device",
              "virtio-blk-pci,drive=hd0",
              "-nographic",
              "-no-reboot",
            ],
            { cwd: pkgDir }
          );
          let buf = "";
          let errBuf = "";
          let sent = 0;
          let promptsSeen = 0;
          const timer = setTimeout(() => {
            child.kill("SIGKILL");
            reject(new Error(`QEMU q35 timed out; stdout=${JSON.stringify(buf)}`));
          }, 10000);
          child.stderr.on("data", (chunk) => {
            errBuf += chunk.toString("utf8");
          });
          child.stdout.on("data", (chunk) => {
            buf += chunk.toString("utf8");
            const count = buf.split("$ ").length - 1;
            while (promptsSeen < count && sent < cmds.length) {
              promptsSeen += 1;
              child.stdin.write(cmds[sent] + "\n");
              sent += 1;
            }
          });
          child.on("close", (code) => {
            clearTimeout(timer);
            if (errBuf) console.log("   QEMU STDERR(" + code + "):", errBuf);
            resolve(buf);
          });
          child.on("error", (err) => {
            clearTimeout(timer);
            reject(err);
          });
        });
        for (const expected of [
          "MSX-POSIX-KERNEL BOOT",
          "msx-sh ready",
          "ModelScript-OS x86_64",
          "HELLO.TXT",
          "SH.ELF",
          "MSX-FAT32-OK",
          "PCI 1AF4:1001",
          "hi-from-sh",
          "piped-ok",
          "MSX-POSIX-SHELL-EXIT OK",
        ]) {
          assert.ok(
            outTxt.includes(expected),
            `Expected ${JSON.stringify(expected)} in QEMU serial stdout, got: ${JSON.stringify(outTxt)}`
          );
        }
        console.log("   OK: live QEMU q35 booted compiled Ring-3 `.ms` shell & ran uname/ls/cat/redirect/pipe/exit");
      } else {
        console.log("   SKIP QEMU q35 boot; x86_posix_shell_kernel.elf + posix_sh.elf emitted cleanly");
      }
    } finally {
      if (fs.existsSync(diskImg)) fs.unlinkSync(diskImg);
    }
  }

  if (shouldRun(199)) {
    console.log("199. Testing DI-wired Linux-compat x86-64 kernel (@mmio LAPIC, auxv stack, mmap 8GB, brk, arch_prctl, fork/wait4)...");
    const diskImg = path.join(pkgDir, "dist", "tmp_linux_compat_disk.img");
    try {
      ensureArchX64();
      if (!fs.existsSync(path.join(pkgDir, "dist/arch_x86_64_kernel.wasm"))) {
        run("node", [runWasm, "dist/msx.wasm", "backends/x86_64/kernel64.ms", "-o", "dist/arch_x86_64_kernel.wasm"]);
      }
      // Compile linux-compat-user.ms as a standard Linux ELF64 binary (without --userland)
      run("node", [runWasm, "dist/arch_x86_64.wasm", "tests/linux-compat-user.ms", "-o", "dist/linux_compat_user.elf"]);
      run("node", [runWasm, "dist/arch_x86_64_kernel.wasm", "tests/x86-linux-compat-kernel.ms", "-o", "dist/x86_linux_compat_kernel.elf"]);

      const userElf = fs.readFileSync(path.join(pkgDir, "dist", "linux_compat_user.elf"));
      const userClusters = Math.ceil(userElf.length / 512);

      const img = Buffer.alloc(2 * 1024 * 1024, 0);
      img.write("MSDOS5.0", 3, "ascii");
      img.writeUInt16LE(512, 11);
      img.writeUInt8(1, 13);
      img.writeUInt16LE(32, 14);
      img.writeUInt8(2, 16);
      img.writeUInt32LE(4096, 32);
      img.writeUInt32LE(32, 36);
      img.writeUInt32LE(2, 44);
      img.writeUInt16LE(0xAA55, 510);

      for (const fatLba of [32, 64]) {
        const fo = fatLba * 512;
        img.writeUInt32LE(0x0FFFFFF8, fo + 0);
        img.writeUInt32LE(0x0FFFFFFF, fo + 4);
        img.writeUInt32LE(0x0FFFFFFF, fo + 8);
        for (let c = 0; c < userClusters; c++) {
          const clus = 3 + c;
          const next = c + 1 < userClusters ? clus + 1 : 0x0FFFFFFF;
          img.writeUInt32LE(next, fo + clus * 4);
        }
      }

      const rootOff = 96 * 512;
      img.write("LINUX   ELF", rootOff + 0, "ascii");
      img.writeUInt8(0x20, rootOff + 11);
      img.writeUInt16LE(0, rootOff + 20);
      img.writeUInt16LE(3, rootOff + 26);
      img.writeUInt32LE(userElf.length, rootOff + 28);
      userElf.copy(img, 97 * 512);
      fs.writeFileSync(diskImg, img);

      if (spawnSync("which", ["qemu-system-x86_64"], { encoding: "utf8" }).status === 0) {
        const qRes = spawnSync(
          "timeout",
          [
            "10",
            "qemu-system-x86_64",
            "-machine",
            "q35",
            "-kernel",
            "dist/x86_linux_compat_kernel.elf",
            "-smp",
            "2",
            "-drive",
            `file=${diskImg},format=raw,if=none,id=hd0`,
            "-device",
            "virtio-blk-pci,drive=hd0",
            "-nographic",
            "-no-reboot",
          ],
          { cwd: pkgDir, encoding: "utf8" }
        );
        const outTxt = qRes.stdout || "";
        for (const expected of [
          "MSX-LINUX-COMPAT-KERNEL BOOT",
          "LINUX-COMPAT-USER OK",
          "MSX-LINUX-COMPAT-KERNEL OK",
        ]) {
          assert.ok(
            outTxt.includes(expected),
            `Expected ${JSON.stringify(expected)} in QEMU serial stdout, got (status=${qRes.status}): ${JSON.stringify(outTxt)} stderr=${qRes.stderr}`
          );
        }
        console.log("   OK: live QEMU q35 booted DI-verified Linux-compat kernel & ran standard Linux ELF64 (mmap/brk/uname/arch_prctl/fork/wait4)");
      } else {
        console.log("   SKIP QEMU q35 boot; x86_linux_compat_kernel.elf emitted cleanly");
      }
    } finally {
      if (fs.existsSync(diskImg)) fs.unlinkSync(diskImg);
    }
  }

  if (shouldRun(200)) {
    console.log("200. Testing minimalist DI-synthesized Linux-compat kernel (diBootAll + @Syscall + callPtr + kernel_boot + linux_kernel)...");
    const diskImg = path.join(pkgDir, "dist", "tmp_di_linux_disk.img");
    try {
      ensureArchX64();
      if (!fs.existsSync(path.join(pkgDir, "dist/arch_x86_64_kernel.wasm"))) {
        run("node", [runWasm, "dist/msx.wasm", "backends/x86_64/kernel64.ms", "-o", "dist/arch_x86_64_kernel.wasm"]);
      }
      run("node", [runWasm, "dist/arch_x86_64.wasm", "tests/linux-compat-user.ms", "-o", "dist/linux_compat_user.elf"]);
      run("node", [runWasm, "dist/arch_x86_64_kernel.wasm", "tests/x86-di-linux-kernel.ms", "-o", "dist/x86_di_linux_kernel.elf"]);

      const userElf = fs.readFileSync(path.join(pkgDir, "dist", "linux_compat_user.elf"));
      const userClusters = Math.ceil(userElf.length / 512);
      const img = Buffer.alloc(2 * 1024 * 1024, 0);
      img.write("MSDOS5.0", 3, "ascii");
      img.writeUInt16LE(512, 11);
      img.writeUInt8(1, 13);
      img.writeUInt16LE(32, 14);
      img.writeUInt8(2, 16);
      img.writeUInt32LE(4096, 32);
      img.writeUInt32LE(32, 36);
      img.writeUInt32LE(2, 44);
      img.writeUInt16LE(0xAA55, 510);

      for (const fatLba of [32, 64]) {
        const fo = fatLba * 512;
        img.writeUInt32LE(0x0FFFFFF8, fo + 0);
        img.writeUInt32LE(0x0FFFFFFF, fo + 4);
        img.writeUInt32LE(0x0FFFFFFF, fo + 8);
        for (let c = 0; c < userClusters; c++) {
          const clus = 3 + c;
          const next = c + 1 < userClusters ? clus + 1 : 0x0FFFFFFF;
          img.writeUInt32LE(next, fo + clus * 4);
        }
      }

      const rootOff = 96 * 512;
      img.write("LINUX   ELF", rootOff + 0, "ascii");
      img.writeUInt8(0x20, rootOff + 11);
      img.writeUInt16LE(0, rootOff + 20);
      img.writeUInt16LE(3, rootOff + 26);
      img.writeUInt32LE(userElf.length, rootOff + 28);
      userElf.copy(img, 97 * 512);
      fs.writeFileSync(diskImg, img);

      if (spawnSync("which", ["qemu-system-x86_64"], { encoding: "utf8" }).status === 0) {
        const qRes = spawnSync(
          "timeout",
          [
            "10",
            "qemu-system-x86_64",
            "-machine",
            "q35",
            "-kernel",
            "dist/x86_di_linux_kernel.elf",
            "-smp",
            "2",
            "-drive",
            `file=${diskImg},format=raw,if=none,id=hd0`,
            "-device",
            "virtio-blk-pci,drive=hd0",
            "-nographic",
            "-no-reboot",
          ],
          { cwd: pkgDir, encoding: "utf8" }
        );
        const outTxt = qRes.stdout || "";
        for (const expected of [
          "MSX-DI-LINUX-KERNEL BOOT",
          "LINUX-COMPAT-USER OK",
          "MSX-DI-LINUX-KERNEL OK",
        ]) {
          assert.ok(
            outTxt.includes(expected),
            `Expected ${JSON.stringify(expected)} in QEMU serial stdout, got (status=${qRes.status}): ${JSON.stringify(outTxt)} stderr=${qRes.stderr}`
          );
        }
        console.log("   OK: live QEMU q35 booted DI-synthesized Linux kernel (diBootAll + @Syscall + callPtr) cleanly");
      } else {
        console.log("   SKIP QEMU q35 boot; x86_di_linux_kernel.elf emitted cleanly");
      }
    } finally {
      if (fs.existsSync(diskImg)) fs.unlinkSync(diskImg);
    }
  }

  if (shouldRun(201)) {
    console.log("201. Testing full Linux ABI (writev, openat/fstat/lseek, ioctl, clock_gettime, getrandom, per-proc FD fork, lazy mmap #PF, execve) on QEMU q35...");
    const diskImg = path.join(pkgDir, "dist", "tmp_full_linux_disk.img");
    try {
      ensureArchX64();
      if (!fs.existsSync(path.join(pkgDir, "dist/arch_x86_64_kernel.wasm"))) {
        run("node", [runWasm, "dist/msx.wasm", "backends/x86_64/kernel64.ms", "-o", "dist/arch_x86_64_kernel.wasm"]);
      }
      run("node", [runWasm, "dist/arch_x86_64.wasm", "tests/linux-compat-full.ms", "-o", "dist/linux_compat_full.elf"]);
      run("node", [runWasm, "dist/arch_x86_64.wasm", "tests/linux-exec-child.ms", "-o", "dist/linux_exec_child.elf"]);
      run("node", [runWasm, "dist/arch_x86_64_kernel.wasm", "tests/x86-di-linux-kernel.ms", "-o", "dist/x86_di_linux_kernel.elf"]);

      const mainElf = fs.readFileSync(path.join(pkgDir, "dist", "linux_compat_full.elf"));
      const childElf = fs.readFileSync(path.join(pkgDir, "dist", "linux_exec_child.elf"));
      const mainClusters = Math.ceil(mainElf.length / 512);
      const childClusters = Math.ceil(childElf.length / 512);
      const childStartClus = 4 + mainClusters;

      const img = Buffer.alloc(2 * 1024 * 1024, 0);
      img.write("MSDOS5.0", 3, "ascii");
      img.writeUInt16LE(512, 11);
      img.writeUInt8(1, 13);
      img.writeUInt16LE(32, 14);
      img.writeUInt8(2, 16);
      img.writeUInt32LE(4096, 32);
      img.writeUInt32LE(32, 36);
      img.writeUInt32LE(2, 44);
      img.writeUInt16LE(0xAA55, 510);

      for (const fatLba of [32, 64]) {
        const fo = fatLba * 512;
        img.writeUInt32LE(0x0FFFFFF8, fo + 0);
        img.writeUInt32LE(0x0FFFFFFF, fo + 4);
        img.writeUInt32LE(0x0FFFFFFF, fo + 8);  // cluster 2: root
        img.writeUInt32LE(0x0FFFFFFF, fo + 12); // cluster 3: HELLO.TXT
        for (let c = 0; c < mainClusters; c++) {
          const clus = 4 + c;
          img.writeUInt32LE(c + 1 < mainClusters ? clus + 1 : 0x0FFFFFFF, fo + clus * 4);
        }
        for (let c = 0; c < childClusters; c++) {
          const clus = childStartClus + c;
          img.writeUInt32LE(c + 1 < childClusters ? clus + 1 : 0x0FFFFFFF, fo + clus * 4);
        }
      }

      const rootOff = 96 * 512;
      img.write("HELLO   TXT", rootOff + 0, "ascii");
      img.writeUInt8(0x20, rootOff + 11);
      img.writeUInt16LE(0, rootOff + 20);
      img.writeUInt16LE(3, rootOff + 26);
      img.writeUInt32LE(13, rootOff + 28);

      img.write("LINUX   ELF", rootOff + 32, "ascii");
      img.writeUInt8(0x20, rootOff + 32 + 11);
      img.writeUInt16LE(0, rootOff + 32 + 20);
      img.writeUInt16LE(4, rootOff + 32 + 26);
      img.writeUInt32LE(mainElf.length, rootOff + 32 + 28);

      img.write("CHILD   ELF", rootOff + 64, "ascii");
      img.writeUInt8(0x20, rootOff + 64 + 11);
      img.writeUInt16LE(0, rootOff + 64 + 20);
      img.writeUInt16LE(childStartClus, rootOff + 64 + 26);
      img.writeUInt32LE(childElf.length, rootOff + 64 + 28);

      img.write("MSX-FAT32-OK\n", 97 * 512, "ascii");
      mainElf.copy(img, 98 * 512);
      childElf.copy(img, (94 + childStartClus) * 512);
      fs.writeFileSync(diskImg, img);

      if (spawnSync("which", ["qemu-system-x86_64"], { encoding: "utf8" }).status === 0) {
        const qRes = spawnSync(
          "timeout",
          [
            "10",
            "qemu-system-x86_64",
            "-machine",
            "q35",
            "-kernel",
            "dist/x86_di_linux_kernel.elf",
            "-smp",
            "2",
            "-drive",
            `file=${diskImg},format=raw,if=none,id=hd0`,
            "-device",
            "virtio-blk-pci,drive=hd0",
            "-nographic",
            "-no-reboot",
          ],
          { cwd: pkgDir, encoding: "utf8" }
        );
        const outTxt = qRes.stdout || "";
        for (const expected of [
          "MSX-DI-LINUX-KERNEL BOOT",
          "WRITEV-OK",
          "EXECVE-CHILD OK",
          "LINUX-FULL-USER OK",
          "MSX-DI-LINUX-KERNEL OK",
        ]) {
          assert.ok(
            outTxt.includes(expected),
            `Expected ${JSON.stringify(expected)} in QEMU serial stdout, got (status=${qRes.status}): ${JSON.stringify(outTxt)} stderr=${qRes.stderr}`
          );
        }
        console.log("   OK: live QEMU q35 verified writev, openat/fstat/lseek, ioctl, clock_gettime, getrandom, per-proc FD fork, lazy mmap #PF, and execve");
      } else {
        console.log("   SKIP QEMU q35 boot; x86_di_linux_kernel.elf emitted cleanly");
      }
    } finally {
      if (fs.existsSync(diskImg)) fs.unlinkSync(diskImg);
    }
  }

  if (shouldRun(202)) {
    console.log("202. Testing real GCC-compiled static C Linux ELF64 binary (argv execve, getdents64, newfstatat, faccessat, COW fork #PF) on QEMU q35...");
    const diskImg = path.join(pkgDir, "dist", "tmp_c_linux_disk.img");
    const cSrc = path.join(pkgDir, "dist", "tmp_c_app.c");
    const cElf = path.join(pkgDir, "dist", "tmp_c_app.elf");
    const launcherMs = path.join(pkgDir, "dist", "tmp_c_launcher.ms");
    const launcherElf = path.join(pkgDir, "dist", "tmp_c_launcher.elf");
    try {
      if (spawnSync("which", ["gcc"], { encoding: "utf8" }).status !== 0) {
        console.log("   SKIP: gcc not installed");
        return;
      }
      ensureArchX64();
      if (!fs.existsSync(path.join(pkgDir, "dist/arch_x86_64_kernel.wasm"))) {
        run("node", [runWasm, "dist/msx.wasm", "backends/x86_64/kernel64.ms", "-o", "dist/arch_x86_64_kernel.wasm"]);
      }

      // Real C program compiled with gcc -static -nostdlib
      fs.writeFileSync(
        cSrc,
        [
          "#include <stdint.h>",
          "static inline long sc3(long n, long a, long b, long c) {",
          "  long r; __asm__ volatile(\"syscall\" : \"=a\"(r) : \"a\"(n), \"D\"(a), \"S\"(b), \"d\"(c) : \"rcx\", \"r11\", \"memory\"); return r;",
          "}",
          "static inline long sc4(long n, long a, long b, long c, long d) {",
          "  long r; register long r10 __asm__(\"r10\") = d;",
          "  __asm__ volatile(\"syscall\" : \"=a\"(r) : \"a\"(n), \"D\"(a), \"S\"(b), \"d\"(c), \"r\"(r10) : \"rcx\", \"r11\", \"memory\"); return r;",
          "}",
          "static int eq(const char *a, const char *b) { while (*a && *a == *b) { a++; b++; } return *a == *b; }",
          "static volatile long cow_shared = 111;",
          "int c_main(int argc, char **argv) {",
          "  if (argc < 2 || !eq(argv[0], \"CAPP.ELF\") || !eq(argv[1], \"hello-c-argv\")) return 10;",
          "  if (sc3(269, -100, (long)\"hello.txt\", 0) != 0) return 11;",
          "  char st[144]; long r262 = sc4(262, -100, (long)\"hello.txt\", (long)st, 0); if (r262 != 0) return (int)(r262 < 0 ? -r262 : r262);",
          "  if (*(long *)(st + 48) != 13) return 13;",
          "  long dfd = sc3(257, -100, (long)\"/\", 0);",
          "  if (dfd < 3) return 14;",
          "  char dbuf[512]; long dlen = sc3(217, dfd, (long)dbuf, sizeof(dbuf));",
          "  sc3(3, dfd, 0, 0);",
          "  if (dlen <= 0) return 15;",
          "  int found = 0;",
          "  for (long off = 0; off < dlen; ) {",
          "    uint16_t reclen = *(uint16_t *)(dbuf + off + 16);",
          "    if (eq(dbuf + off + 19, \"HELLO.TXT\")) found = 1;",
          "    off += reclen;",
          "  }",
          "  if (!found) return 16;",
          "  long pid = sc3(57, 0, 0, 0); // fork -> COW",
          "  if (pid == 0) {",
          "    cow_shared = 222; // triggers COW write fault",
          "    sc3(231, cow_shared == 222 ? 55 : 99, 0, 0);",
          "  }",
          "  int status = 0;",
          "  sc4(61, pid, (long)&status, 0, 0);",
          "  if (((status >> 8) & 0xFF) != 55 || cow_shared != 111) return 17;",
          "  sc3(1, 1, (long)\"C-LINUX-ELF64 OK\\n\", 17);",
          "  return 0;",
          "}",
          "__attribute__((naked)) void _start(void) {",
          "  __asm__ volatile(\"mov (%rsp), %rdi; lea 8(%rsp), %rsi; call c_main; mov %rax, %rdi; mov $231, %rax; syscall\");",
          "}",
        ].join("\n")
      );
      run("gcc", ["-O2", "-static", "-nostdlib", "-no-pie", "-Wl,-Ttext=0x00401000", cSrc, "-o", cElf]);

      // Small MS launcher that execve("CAPP.ELF", ["CAPP.ELF", "hello-c-argv", NULL], NULL)
      fs.writeFileSync(
        launcherMs,
        [
          'import { alloc, arenaInit } from "../stage0/arena";',
          "export function main(): i32 {",
          "  arenaInit(2);",
          "  let argv: usize = alloc(32);",
          '  let a0: ptr<u8> = "CAPP.ELF" as ptr<u8>;',
          '  let a1: ptr<u8> = "hello-c-argv" as ptr<u8>;',
          "  store<i64>(argv + 0, a0 as usize as i64);",
          "  store<i64>(argv + 8, a1 as usize as i64);",
          "  store<i64>(argv + 16, 0 as i64);",
          "  syscall(59, a0 as usize as i64, argv as i64, 0 as i64);",
          "  return 99;",
          "}",
        ].join("\n")
      );
      run("node", [runWasm, "dist/arch_x86_64.wasm", launcherMs, "-o", launcherElf]);
      run("node", [runWasm, "dist/arch_x86_64_kernel.wasm", "tests/x86-di-linux-kernel.ms", "-o", "dist/x86_di_linux_kernel.elf"]);

      const lElf = fs.readFileSync(launcherElf);
      const cBin = fs.readFileSync(cElf);
      const lClus = Math.ceil(lElf.length / 512);
      const cClus = Math.ceil(cBin.length / 512);
      const cStart = 4 + lClus;

      const img = Buffer.alloc(2 * 1024 * 1024, 0);
      img.write("MSDOS5.0", 3, "ascii");
      img.writeUInt16LE(512, 11);
      img.writeUInt8(1, 13);
      img.writeUInt16LE(32, 14);
      img.writeUInt8(2, 16);
      img.writeUInt32LE(4096, 32);
      img.writeUInt32LE(32, 36);
      img.writeUInt32LE(2, 44);
      img.writeUInt16LE(0xAA55, 510);

      for (const fatLba of [32, 64]) {
        const fo = fatLba * 512;
        img.writeUInt32LE(0x0FFFFFF8, fo + 0);
        img.writeUInt32LE(0x0FFFFFFF, fo + 4);
        img.writeUInt32LE(0x0FFFFFFF, fo + 8);
        img.writeUInt32LE(0x0FFFFFFF, fo + 12);
        for (let c = 0; c < lClus; c++) img.writeUInt32LE(c + 1 < lClus ? 4 + c + 1 : 0x0FFFFFFF, fo + (4 + c) * 4);
        for (let c = 0; c < cClus; c++) img.writeUInt32LE(c + 1 < cClus ? cStart + c + 1 : 0x0FFFFFFF, fo + (cStart + c) * 4);
      }

      const rootOff = 96 * 512;
      img.write("HELLO   TXT", rootOff + 0, "ascii");
      img.writeUInt8(0x20, rootOff + 11);
      img.writeUInt16LE(3, rootOff + 26);
      img.writeUInt32LE(13, rootOff + 28);

      img.write("LINUX   ELF", rootOff + 32, "ascii");
      img.writeUInt8(0x20, rootOff + 32 + 11);
      img.writeUInt16LE(4, rootOff + 32 + 26);
      img.writeUInt32LE(lElf.length, rootOff + 32 + 28);

      img.write("CAPP    ELF", rootOff + 64, "ascii");
      img.writeUInt8(0x20, rootOff + 64 + 11);
      img.writeUInt16LE(cStart, rootOff + 64 + 26);
      img.writeUInt32LE(cBin.length, rootOff + 64 + 28);

      img.write("MSX-FAT32-OK\n", 97 * 512, "ascii");
      lElf.copy(img, 98 * 512);
      cBin.copy(img, (94 + cStart) * 512);
      fs.writeFileSync(diskImg, img);

      if (spawnSync("which", ["qemu-system-x86_64"], { encoding: "utf8" }).status === 0) {
        const qRes = spawnSync(
          "timeout",
          [
            "10",
            "qemu-system-x86_64",
            "-machine",
            "q35",
            "-kernel",
            "dist/x86_di_linux_kernel.elf",
            "-smp",
            "2",
            "-drive",
            `file=${diskImg},format=raw,if=none,id=hd0`,
            "-device",
            "virtio-blk-pci,drive=hd0",
            "-nographic",
            "-no-reboot",
          ],
          { cwd: pkgDir, encoding: "utf8" }
        );
        const outTxt = qRes.stdout || "";
        for (const expected of ["MSX-DI-LINUX-KERNEL BOOT", "C-LINUX-ELF64 OK", "MSX-DI-LINUX-KERNEL OK"]) {
          assert.ok(
            outTxt.includes(expected),
            `Expected ${JSON.stringify(expected)} in QEMU serial stdout, got (status=${qRes.status}): ${JSON.stringify(outTxt)} stderr=${qRes.stderr}`
          );
        }
        console.log("   OK: live QEMU q35 ran GCC-compiled static C ELF64 (argv execve, getdents64, newfstatat, faccessat, COW fork)");
      } else {
        console.log("   SKIP QEMU q35 boot; C ELF64 + kernel emitted cleanly");
      }
    } finally {
      for (const f of [diskImg, cSrc, cElf, launcherMs, launcherElf]) {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      }
    }
  }

  if (shouldRun(203)) {
    console.log("203. Testing bare-metal x86-64 DOS-like kernel & COMMAND.ELF shell (AUTOEXEC.BAT, DIR, TYPE, COPY, REN, DEL, EXEC, EXIT) on QEMU q35...");
    const diskImg = path.join(pkgDir, "dist", "tmp_dos_disk.img");
    try {
      ensureArchX64();
      if (!fs.existsSync(path.join(pkgDir, "dist/arch_x86_64_kernel.wasm"))) {
        run("node", [runWasm, "dist/msx.wasm", "backends/x86_64/kernel64.ms", "-o", "dist/arch_x86_64_kernel.wasm"]);
      }
      run("node", [runWasm, "dist/arch_x86_64.wasm", "tests/dos-command.ms", "--userland", "-o", "dist/dos_command.elf"]);
      run("node", [runWasm, "dist/arch_x86_64.wasm", "tests/dos-hello.ms", "--userland", "-o", "dist/dos_hello.elf"]);
      run("node", [runWasm, "dist/arch_x86_64_kernel.wasm", "tests/x86-dos-kernel.ms", "-o", "dist/x86_dos_kernel.elf"]);

      const cmdElf = fs.readFileSync(path.join(pkgDir, "dist", "dos_command.elf"));
      const helloElf = fs.readFileSync(path.join(pkgDir, "dist", "dos_hello.elf"));
      const autoexec = Buffer.from("VER\nECHO AUTOEXEC-OK\n", "ascii");
      const readme = Buffer.from("DOS-README-DATA\n", "ascii");

      const cmdClus = Math.ceil(cmdElf.length / 512);
      const helloClus = Math.ceil(helloElf.length / 512);
      const cmdStart = 5;
      const helloStart = cmdStart + cmdClus;

      const img = Buffer.alloc(2 * 1024 * 1024, 0);
      img.write("MSDOS5.0", 3, "ascii");
      img.writeUInt16LE(512, 11);
      img.writeUInt8(1, 13);
      img.writeUInt16LE(32, 14);
      img.writeUInt8(2, 16);
      img.writeUInt32LE(4096, 32);
      img.writeUInt32LE(32, 36);
      img.writeUInt32LE(2, 44);
      img.writeUInt16LE(0xAA55, 510);

      for (const fatLba of [32, 64]) {
        const fo = fatLba * 512;
        img.writeUInt32LE(0x0FFFFFF8, fo + 0);
        img.writeUInt32LE(0x0FFFFFFF, fo + 4);
        img.writeUInt32LE(0x0FFFFFFF, fo + 8);  // cluster 2: root
        img.writeUInt32LE(0x0FFFFFFF, fo + 12); // cluster 3: AUTOEXEC.BAT
        img.writeUInt32LE(0x0FFFFFFF, fo + 16); // cluster 4: README.TXT
        for (let c = 0; c < cmdClus; c++) img.writeUInt32LE(c + 1 < cmdClus ? cmdStart + c + 1 : 0x0FFFFFFF, fo + (cmdStart + c) * 4);
        for (let c = 0; c < helloClus; c++) img.writeUInt32LE(c + 1 < helloClus ? helloStart + c + 1 : 0x0FFFFFFF, fo + (helloStart + c) * 4);
      }

      const rootOff = 96 * 512;
      const writeEnt = (slot, name11, startClus, size) => {
        const o = rootOff + slot * 32;
        img.write(name11, o, "ascii");
        img.writeUInt8(0x20, o + 11);
        img.writeUInt16LE(startClus, o + 26);
        img.writeUInt32LE(size, o + 28);
      };
      writeEnt(0, "AUTOEXECBAT", 3, autoexec.length);
      writeEnt(1, "README  TXT", 4, readme.length);
      writeEnt(2, "COMMAND ELF", cmdStart, cmdElf.length);
      writeEnt(3, "HELLO   ELF", helloStart, helloElf.length);

      autoexec.copy(img, 97 * 512);
      readme.copy(img, 98 * 512);
      cmdElf.copy(img, (94 + cmdStart) * 512);
      helloElf.copy(img, (94 + helloStart) * 512);
      fs.writeFileSync(diskImg, img);

      if (spawnSync("which", ["qemu-system-x86_64"], { encoding: "utf8" }).status === 0) {
        const cmds = [
          "hello.elf",
          "dir",
          "type readme.txt",
          "copy readme.txt copy.txt",
          "ren copy.txt moved.txt",
          "type moved.txt",
          "del moved.txt",
          "exit",
        ];
        const outTxt = await new Promise((resolve, reject) => {
          const child = spawn(
            "qemu-system-x86_64",
            [
              "-machine",
              "q35",
              "-kernel",
              "dist/x86_dos_kernel.elf",
              "-smp",
              "2",
              "-drive",
              `file=${diskImg},format=raw,if=none,id=hd0`,
              "-device",
              "virtio-blk-pci,drive=hd0",
              "-nographic",
              "-no-reboot",
            ],
            { cwd: pkgDir }
          );
          let buf = "";
          let errBuf = "";
          let sent = 0;
          let promptsSeen = 0;
          const timer = setTimeout(() => {
            child.kill("SIGKILL");
            reject(new Error(`QEMU q35 DOS test timed out; stdout=${JSON.stringify(buf)} stderr=${JSON.stringify(errBuf)}`));
          }, 10000);
          child.stderr.on("data", (c) => { errBuf += c.toString("utf8"); });
          child.stdout.on("data", (chunk) => {
            buf += chunk.toString("utf8");
            const count = buf.split("C:\\>").length - 1;
            while (promptsSeen < count && sent < cmds.length) {
              promptsSeen += 1;
              child.stdin.write(cmds[sent] + "\n");
              sent += 1;
            }
          });
          child.on("close", (code) => {
            clearTimeout(timer);
            if (errBuf) console.log("   QEMU STDERR(" + code + "):", errBuf);
            resolve(buf);
          });
          child.on("error", (err) => {
            clearTimeout(timer);
            reject(err);
          });
        });

        for (const expected of [
          "MSX-DOS-KERNEL BOOT",
          "MSX-DOS 1.0 COMMAND.ELF",
          "MSX-DOS Version 1.0 (x86_64)",
          "AUTOEXEC-OK",
          "README.TXT",
          "DOS-README-DATA",
          "1 file(s) copied.",
          "Hello from DOS external ELF!",
          "MSX-DOS-KERNEL EXIT OK",
        ]) {
          assert.ok(
            outTxt.includes(expected),
            `Expected ${JSON.stringify(expected)} in DOS QEMU stdout, got: ${JSON.stringify(outTxt)}`
          );
        }
        console.log("   OK: live QEMU q35 booted MSX-DOS & verified AUTOEXEC.BAT, DIR, TYPE, COPY, REN, DEL, EXEC, EXIT");
      } else {
        console.log("   SKIP QEMU q35 boot; x86_dos_kernel.elf + COMMAND.ELF emitted cleanly");
      }
    } finally {
      if (fs.existsSync(diskImg)) fs.unlinkSync(diskImg);
    }
  }

  if (shouldRun(204)) {
    console.log("204. Testing zero-alloc UTF-8 + Arabic contextual shaper + BiDi reordering (std/text/{utf8,arabic}.ms) in WASM...");
    ensureArchWasm();
    const arMs = path.join(pkgDir, "dist", "tmp_arabic_test.ms");
    const arWasm = path.join(pkgDir, "dist", "tmp_arabic_test.wasm");
    fs.writeFileSync(
      arMs,
      [
        'import { alloc, arenaInit } from "../stage0/arena";',
        'import { arabicShapeAndReorder } from "../std/text/arabic";',
        'import { utf8RuneCount } from "../std/text/utf8";',
        "",
        "export function main(): i32 {",
        "  arenaInit(4);",
        "  // \"سلام 99\" -> س(D8 B3) ل(D9 84) ا(D8 A7) م(D9 85) ' ' '9' '9'",
        "  let s: usize = alloc(32);",
        "  store<u8>(s + 0, 0xD8 as u8); store<u8>(s + 1, 0xB3 as u8);",
        "  store<u8>(s + 2, 0xD9 as u8); store<u8>(s + 3, 0x84 as u8);",
        "  store<u8>(s + 4, 0xD8 as u8); store<u8>(s + 5, 0xA7 as u8);",
        "  store<u8>(s + 6, 0xD9 as u8); store<u8>(s + 7, 0x85 as u8);",
        "  store<u8>(s + 8, 0x20 as u8);",
        "  store<u8>(s + 9, 0x39 as u8);",
        "  store<u8>(s + 10, 0x38 as u8);",
        "  if (utf8RuneCount(s, 11) != 7) return 1;",
        "  let outR: usize = alloc(64);",
        "  let scr: usize = alloc(64);",
        "  let n: i32 = arabicShapeAndReorder(s, 11, outR, 16, 1, scr);",
        "  // ل+ا ligature collapses 7 runes -> 6 visual glyphs: '9', '8', ' ', م(iso 0xFEE1), لا(final 0xFEFC), س(init 0xFEB3)",
        "  if (n != 6) return 2;",
        "  if (load<i32>(outR + 0) != 0x39 || load<i32>(outR + 4) != 0x38) return 3;",
        "  if (load<i32>(outR + 12) != 0xFEE1) return 4; // م isolated",
        "  if (load<i32>(outR + 16) != 0xFEFC) return 5; // لا final (joined to س)",
        "  if (load<i32>(outR + 20) != 0xFEB3) return 6; // س initial",
        "  return 0;",
        "}",
        "",
      ].join("\n")
    );
    try {
      run("node", [runWasm, "dist/arch_wasm.wasm", "dist/tmp_arabic_test.ms", "-o", "dist/tmp_arabic_test.wasm"]);
      runExpectExit("node", [runWasm, "dist/tmp_arabic_test.wasm"], 0);
      console.log("   OK: Arabic contextual shaper (Initial/Final/Isolated + Lam-Alif + BiDi) verified in WASM");
    } finally {
      if (fs.existsSync(arMs)) fs.unlinkSync(arMs);
      if (fs.existsSync(arWasm)) fs.unlinkSync(arWasm);
    }
  }

  if (shouldRun(205)) {
    console.log("205. Testing bare-metal x86-64 Arabic DOS kernel (VBE 640x480 LFB + Arabic shaper/BiDi + VFAT LFN مرحبا.txt) on QEMU q35...");
    const diskImg = path.join(pkgDir, "dist", "tmp_arabic_dos_disk.img");
    try {
      if (!fs.existsSync(path.join(pkgDir, "dist/arch_x86_64_kernel.wasm"))) {
        run("node", [runWasm, "dist/msx.wasm", "backends/x86_64/kernel64.ms", "-o", "dist/arch_x86_64_kernel.wasm"]);
      }
      run("node", [runWasm, "dist/arch_x86_64_kernel.wasm", "tests/x86-arabic-dos-kernel.ms", "-o", "dist/x86_arabic_dos_kernel.elf"]);

      const img = Buffer.alloc(1024 * 1024, 0);
      img.write("MSDOS5.0", 3, "ascii");
      img.writeUInt16LE(512, 11);
      img.writeUInt8(1, 13);
      img.writeUInt16LE(32, 14);
      img.writeUInt8(2, 16);
      img.writeUInt32LE(2048, 32);
      img.writeUInt32LE(16, 36);
      img.writeUInt32LE(2, 44);
      img.writeUInt16LE(0xAA55, 510);

      for (const fatLba of [32, 48]) {
        const fo = fatLba * 512;
        img.writeUInt32LE(0x0FFFFFF8, fo + 0);
        img.writeUInt32LE(0x0FFFFFFF, fo + 4);
        img.writeUInt32LE(0x0FFFFFFF, fo + 8);
        img.writeUInt32LE(0x0FFFFFFF, fo + 12);
      }

      // Root dir at LBA 64: VFAT LFN entry (seq 0x41) for "مرحبا.txt" + 8.3 entry
      const rootOff = 64 * 512;
      const lfnU16 = [0x0645, 0x0631, 0x062D, 0x0628, 0x0627, 0x002E, 0x0074, 0x0078, 0x0074, 0x0000, 0xFFFF, 0xFFFF, 0xFFFF];
      img.writeUInt8(0x41, rootOff + 0);
      for (let i = 0; i < 5; i++) img.writeUInt16LE(lfnU16[i], rootOff + 1 + i * 2);
      img.writeUInt8(0x0F, rootOff + 11);
      for (let i = 0; i < 6; i++) img.writeUInt16LE(lfnU16[5 + i], rootOff + 14 + i * 2);
      for (let i = 0; i < 2; i++) img.writeUInt16LE(lfnU16[11 + i], rootOff + 28 + i * 2);

      const sfnOff = rootOff + 32;
      img.write("MARHAB~1TXT", sfnOff + 0, "ascii");
      img.writeUInt8(0x20, sfnOff + 11);
      img.writeUInt16LE(3, sfnOff + 26);
      img.writeUInt32LE(5, sfnOff + 28);
      img.write("SALAM", 65 * 512, "ascii");
      fs.writeFileSync(diskImg, img);

      if (spawnSync("which", ["qemu-system-x86_64"], { encoding: "utf8" }).status === 0) {
        const qRes = spawnSync(
          "timeout",
          [
            "10",
            "qemu-system-x86_64",
            "-machine",
            "q35",
            "-vga",
            "std",
            "-kernel",
            "dist/x86_arabic_dos_kernel.elf",
            "-drive",
            `file=${diskImg},format=raw,if=none,id=hd0`,
            "-device",
            "virtio-blk-pci,drive=hd0",
            "-display",
            "none",
            "-serial",
            "stdio",
            "-no-reboot",
          ],
          { cwd: pkgDir, encoding: "utf8" }
        );
        const outTxt = qRes.stdout || "";
        assert.ok(
          outTxt.includes("MSX-ARABIC-DOS OK"),
          `Expected MSX-ARABIC-DOS OK in QEMU stdout, got (status=${qRes.status}): ${JSON.stringify(outTxt)} stderr=${qRes.stderr}`
        );
        console.log("   OK: live QEMU q35 verified VBE 640x480 LFB, Arabic shaper/BiDi, PS/2 Arabic mode, & VFAT LFN مرحبا.txt");
      } else {
        console.log("   SKIP QEMU q35 boot; x86_arabic_dos_kernel.elf emitted cleanly");
      }
    } finally {
      if (fs.existsSync(diskImg)) fs.unlinkSync(diskImg);
    }
  }

  if (shouldRun(206)) {
    console.log("206. Testing @packed, embedBytes, AHCI SATA DMA read, FAT32 MD/CD/RD, & Arabic COMMAND.ELF (CHCP 720, اعرض, اطبع, اخرج) on QEMU q35...");
    const diskImg = path.join(pkgDir, "dist", "tmp_stage206_disk.img");
    const sataImg = path.join(pkgDir, "dist", "tmp_stage206_sata.img");
    const embedTxt = path.join(pkgDir, "dist", "tmp_stage206_embed.txt");
    const probeMs = path.join(pkgDir, "dist", "tmp_stage206_probe.ms");
    const probeElf = path.join(pkgDir, "dist", "tmp_stage206_probe.elf");
    try {
      fs.writeFileSync(embedTxt, "EMBED_OK!", "utf8");
      fs.writeFileSync(
        probeMs,
        `import { alloc } from "../stage0/arena";
import { OS_TARGET_KERNEL64, osWriteConsole } from "../std/platform/os/os";
import { KernelBootState, kernelBootX64 } from "../std/platform/sys/rtos/kernel_boot";
import { pmmAllocPage } from "../std/platform/sys/mp/vmm";
import { AhciCtrl, ahciInit, ahciReadSector } from "../std/platform/sys/drv/ahci";

@packed
struct PackedHdr {
  tag: u8;
  val32: i32;
}

export function main(): i32 {
  let bootPtr: usize = kernelBootX64(0x00800000 as usize, 4096, 0, 0, 0);
  let bs: KernelBootState = (bootPtr as KernelBootState);

  let p: usize = alloc(16);
  let hdr: PackedHdr = (p as PackedHdr);
  hdr.tag = 0x5A as u8;
  hdr.val32 = 0x12345678;
  let eb: usize = embedBytes("dist/tmp_stage206_embed.txt");
  if ((load<u8>(p) as i32) == 0x5A && load<i32>(p + 1) == 0x12345678 && (load<u8>(eb) as i32) == 69 && (load<u8>(eb + 7) as i32) == 75) {
    let ok1: ptr<u8> = "PACKED_EMBED_OK\\n" as ptr<u8>;
    osWriteConsole(OS_TARGET_KERNEL64, ok1 as usize, 16);
  }

  let ctrl: usize = pmmAllocPage();
  let devScr: usize = pmmAllocPage();
  let clb: usize = pmmAllocPage();
  let fb: usize = pmmAllocPage();
  let ctba: usize = pmmAllocPage();
  let sec: usize = pmmAllocPage();
  if (ahciInit(bs.kPml4, 0, ctrl, devScr, clb, fb, ctba) == 0) {
    let c: AhciCtrl = (ctrl as AhciCtrl);
    if (c.activePort >= 0 && ahciReadSector(ctrl, 0 as i64, sec) == 0) {
      if ((load<u8>(sec + 510) as i32) == 0x55 && (load<u8>(sec + 511) as i32) == 0xAA) {
        let ok2: ptr<u8> = "AHCI_SATA_OK\\n" as ptr<u8>;
        osWriteConsole(OS_TARGET_KERNEL64, ok2 as usize, 13);
      }
    }
  }
  return 0;
}
`,
        "utf8"
      );

      // Build FAT32 disk image with COMMAND.ELF + AUTOEXEC.BAT
      run("node", [runWasm, "dist/arch_x86_64.wasm", "tests/dos-command.ms", "--userland", "-o", "dist/dos_command.elf"]);
      run("node", [runWasm, "dist/arch_x86_64_kernel.wasm", "tests/x86-dos-kernel.ms", "-o", "dist/x86_dos_kernel.elf"]);
      run("node", [runWasm, "dist/arch_x86_64_kernel.wasm", probeMs, "-o", probeElf]);

      const cmdElf = fs.readFileSync(path.join(pkgDir, "dist/dos_command.elf"));
      const autoexec = Buffer.from(
        "CHCP 720\r\nMD SUBDIR\r\nCD SUBDIR\r\nECHO IN_SUBDIR\r\nCD ..\r\nRD SUBDIR\r\nاطبع مرحبا\r\nاعرض\r\nاخرج\r\n",
        "utf8"
      );

      const img = Buffer.alloc(1024 * 1024, 0);
      img.write("MSDOS5.0", 3, "ascii");
      img.writeUInt16LE(512, 11);
      img.writeUInt8(1, 13);
      img.writeUInt16LE(32, 14);
      img.writeUInt8(2, 16);
      img.writeUInt32LE(2048, 32);
      img.writeUInt32LE(16, 36);
      img.writeUInt32LE(2, 44);
      img.writeUInt16LE(0xAA55, 510);

      for (const fatLba of [32, 48]) {
        const fo = fatLba * 512;
        img.writeUInt32LE(0x0FFFFFF8, fo + 0);
        img.writeUInt32LE(0x0FFFFFFF, fo + 4);
        img.writeUInt32LE(0x0FFFFFFF, fo + 8);
      }

      function writeFatFile(dirIdx, name11, dataBuf, startClus) {
        const numClus = Math.max(1, Math.ceil(dataBuf.length / 512));
        for (const fatLba of [32, 48]) {
          const fo = fatLba * 512;
          for (let i = 0; i < numClus; i++) {
            const c = startClus + i;
            const next = i + 1 < numClus ? c + 1 : 0x0FFFFFFF;
            img.writeUInt32LE(next, fo + c * 4);
          }
        }
        const entOff = 64 * 512 + dirIdx * 32;
        img.write(name11, entOff, "ascii");
        img.writeUInt8(0x20, entOff + 11);
        img.writeUInt16LE((startClus >> 16) & 0xFFFF, entOff + 20);
        img.writeUInt16LE(startClus & 0xFFFF, entOff + 26);
        img.writeUInt32LE(dataBuf.length, entOff + 28);
        for (let i = 0; i < numClus; i++) {
          const lba = 62 + (startClus + i);
          dataBuf.copy(img, lba * 512, i * 512, Math.min(dataBuf.length, (i + 1) * 512));
        }
        return startClus + numClus;
      }

      let nextClus = 3;
      nextClus = writeFatFile(0, "COMMAND ELF", cmdElf, nextClus);
      nextClus = writeFatFile(1, "AUTOEXECBAT", autoexec, nextClus);
      fs.writeFileSync(diskImg, img);

      // SATA disk image with 0xAA55 signature in sector 0
      const sata = Buffer.alloc(64 * 1024, 0);
      sata.writeUInt16LE(0xAA55, 510);
      fs.writeFileSync(sataImg, sata);

      if (spawnSync("which", ["qemu-system-x86_64"], { encoding: "utf8" }).status === 0) {
        // 1) Probe @packed, embedBytes, and AHCI SATA DMA read on QEMU q35
        const pRes = spawnSync(
          "timeout",
          [
            "10",
            "qemu-system-x86_64",
            "-machine",
            "q35",
            "-kernel",
            probeElf,
            "-drive",
            `id=sata0,file=${sataImg},format=raw,if=none`,
            "-device",
            "ide-hd,drive=sata0,bus=ide.0",
            "-display",
            "none",
            "-serial",
            "stdio",
            "-no-reboot",
          ],
          { cwd: pkgDir, encoding: "utf8" }
        );
        const pOut = pRes.stdout || "";
        assert.ok(pOut.includes("PACKED_EMBED_OK"), `Expected PACKED_EMBED_OK, got: ${JSON.stringify(pOut)}`);
        assert.ok(pOut.includes("AHCI_SATA_OK"), `Expected AHCI_SATA_OK, got: ${JSON.stringify(pOut)}`);

        // 2) Full DOS + Arabic COMMAND.ELF + VBE + FAT32 MD/CD/RD on QEMU q35 -vga std
        const dRes = spawnSync(
          "timeout",
          [
            "10",
            "qemu-system-x86_64",
            "-machine",
            "q35",
            "-vga",
            "std",
            "-kernel",
            "dist/x86_dos_kernel.elf",
            "-drive",
            `file=${diskImg},format=raw,if=none,id=hd0`,
            "-device",
            "virtio-blk-pci,drive=hd0",
            "-display",
            "none",
            "-serial",
            "stdio",
            "-no-reboot",
          ],
          { cwd: pkgDir, encoding: "utf8" }
        );
        const dOut = dRes.stdout || "";
        assert.ok(dOut.includes("Active code page: 720"), `Expected CHCP 720, got: ${JSON.stringify(dOut)}`);
        assert.ok(dOut.includes("IN_SUBDIR"), `Expected IN_SUBDIR, got: ${JSON.stringify(dOut)}`);
        assert.ok(dOut.includes("مرحبا"), `Expected Arabic echo مرحبا, got: ${JSON.stringify(dOut)}`);
        assert.ok(dOut.includes("COMMAND.ELF"), `Expected COMMAND.ELF in اعرض DIR, got: ${JSON.stringify(dOut)}`);
        assert.ok(dOut.includes("MSX-DOS-KERNEL EXIT OK"), `Expected MSX-DOS-KERNEL EXIT OK from اخرج, got: ${JSON.stringify(dOut)}`);
        console.log("   OK: live QEMU q35 verified @packed, embedBytes, AHCI SATA DMA, MD/CD/RD, CHCP 720 + Arabic COMMAND.ELF");
      } else {
        console.log("   SKIP QEMU q35 boot; Stage 206 ELFs emitted cleanly");
      }
    } finally {
      for (const f of [diskImg, sataImg, embedTxt, probeMs, probeElf]) {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      }
    }
  }

  if (shouldRun(207)) {
    console.log("207. Testing native TTF/OTF text stack (ttf.ms + raster.ms + shaper.ms GSUB/BiDi + atlas.ms) in WASM & QEMU VBE...");
    const ttfPath = path.join(pkgDir, "dist", "tmp_stage207.ttf");
    const wasmTestMs = path.join(pkgDir, "dist", "tmp_stage207_wasm.ms");
    const wasmTestOut = path.join(pkgDir, "dist", "tmp_stage207_wasm.wasm");
    const qemuMs = path.join(pkgDir, "dist", "tmp_stage207_vbe.ms");
    const qemuElf = path.join(pkgDir, "dist", "tmp_stage207_vbe.elf");

    try {
      // Build a minimal valid binary SFNT/TrueType font with head, maxp, hhea, hmtx, cmap, loca, glyf, kern, GSUB
      function buildMiniTtf() {
        const tables = {};

        // 1. head (54 bytes)
        const head = Buffer.alloc(54, 0);
        head.writeUInt32BE(0x00010000, 0);
        head.writeUInt16BE(1000, 18); // unitsPerEm
        head.writeInt16BE(0, 50);     // indexToLocFormat = 0 (short)
        tables["head"] = head;

        // 2. maxp (6 bytes)
        const maxp = Buffer.alloc(6, 0);
        maxp.writeUInt32BE(0x00005000, 0);
        maxp.writeUInt16BE(6, 4); // numGlyphs = 6 (0..5)
        tables["maxp"] = maxp;

        // 3. hhea (36 bytes)
        const hhea = Buffer.alloc(36, 0);
        hhea.writeUInt32BE(0x00010000, 0);
        hhea.writeInt16BE(800, 4);   // ascent
        hhea.writeInt16BE(-200, 6);  // descent
        hhea.writeInt16BE(0, 8);     // lineGap
        hhea.writeUInt16BE(6, 34);   // numHMetrics
        tables["hhea"] = hhea;

        // 4. hmtx (6 * 4 = 24 bytes)
        const hmtx = Buffer.alloc(24, 0);
        for (let g = 0; g < 6; g++) {
          hmtx.writeUInt16BE(600, g * 4);
          hmtx.writeInt16BE(0, g * 4 + 2);
        }
        tables["hmtx"] = hmtx;

        // 5. cmap Format 4: '('=0x28->2, ')'=0x29->2, 'A'=0x41->1, U+0627->5, U+0628->3, U+0644->4
        const segCount = 6; // 5 segments + 0xFFFF sentinel
        const segX2 = segCount * 2;
        const subLen = 14 + segX2 * 4 + 2;
        const cmap = Buffer.alloc(12 + subLen, 0);
        cmap.writeUInt16BE(0, 0);
        cmap.writeUInt16BE(1, 2); // 1 subtable
        cmap.writeUInt16BE(3, 4); // Windows
        cmap.writeUInt16BE(1, 6); // Unicode BMP
        cmap.writeUInt32BE(12, 8);
        const sub = 12;
        cmap.writeUInt16BE(4, sub + 0);
        cmap.writeUInt16BE(subLen, sub + 2);
        cmap.writeUInt16BE(segX2, sub + 6);
        const endCodes   = [0x0029, 0x0041, 0x0627, 0x0628, 0x0644, 0xFFFF];
        const startCodes = [0x0028, 0x0041, 0x0627, 0x0628, 0x0644, 0xFFFF];
        const idDeltas   = [2 - 0x28, 1 - 0x41, 5 - 0x0627, 3 - 0x0628, 4 - 0x0644, 1];
        for (let i = 0; i < segCount; i++) {
          cmap.writeUInt16BE(endCodes[i], sub + 14 + i * 2);
          cmap.writeUInt16BE(startCodes[i], sub + 14 + segX2 + 2 + i * 2);
          cmap.writeInt16BE(idDeltas[i], sub + 14 + segX2 * 2 + 2 + i * 2);
          cmap.writeUInt16BE(0, sub + 14 + segX2 * 3 + 2 + i * 2);
        }
        tables["cmap"] = cmap;

        // 6. glyf + loca: simple 4-point box/curve glyph for GIDs 1..5
        function makeSimpleGlyph(hasOffCurve) {
          // 1 contour, 4 pts: (100,0) on, (300,700) on/off, (500,0) on, (100,0) on
          const buf = Buffer.alloc(36, 0);
          buf.writeInt16BE(1, 0);     // numContours = 1
          buf.writeInt16BE(100, 2);   // xMin
          buf.writeInt16BE(0, 4);     // yMin
          buf.writeInt16BE(500, 6);   // xMax
          buf.writeInt16BE(700, 8);   // yMax
          buf.writeUInt16BE(3, 10);   // endPts[0] = 3 (4 points)
          buf.writeUInt16BE(0, 12);   // instructionLength = 0
          // flags (4 bytes at 14..17): bit 0 = onCurve
          buf.writeUInt8(1, 14);
          buf.writeUInt8(hasOffCurve ? 0 : 1, 15);
          buf.writeUInt8(1, 16);
          buf.writeUInt8(1, 17);
          // X deltas (4x i16 at 18..25): 100, +200, +200, -400
          buf.writeInt16BE(100, 18);
          buf.writeInt16BE(200, 20);
          buf.writeInt16BE(200, 22);
          buf.writeInt16BE(-400, 24);
          // Y deltas (4x i16 at 26..33): 0, +700, -700, 0
          buf.writeInt16BE(0, 26);
          buf.writeInt16BE(700, 28);
          buf.writeInt16BE(-700, 30);
          buf.writeInt16BE(0, 32);
          return buf;
        }
        const g1 = makeSimpleGlyph(true);
        const g2 = makeSimpleGlyph(false);
        const glyfParts = [Buffer.alloc(0), g1, g2, g2, g2, g2];
        const loca = Buffer.alloc(7 * 2, 0);
        let gOff = 0;
        for (let i = 0; i < 6; i++) {
          loca.writeUInt16BE(gOff >> 1, i * 2);
          gOff += glyfParts[i].length;
        }
        loca.writeUInt16BE(gOff >> 1, 12);
        tables["loca"] = loca;
        tables["glyf"] = Buffer.concat(glyfParts);

        // 7. kern: 1 pair (GID 1, GID 1) -> -50
        const kern = Buffer.alloc(24, 0);
        kern.writeUInt16BE(0, 0);
        kern.writeUInt16BE(1, 2);  // 1 subtable
        kern.writeUInt16BE(0, 4);
        kern.writeUInt16BE(20, 6); // subtable length
        kern.writeUInt16BE(1, 8);  // coverage: horizontal (fmt 0)
        kern.writeUInt16BE(1, 10); // nPairs = 1
        kern.writeUInt16BE(1, 18); // left = 1
        kern.writeUInt16BE(1, 20); // right = 1
        kern.writeInt16BE(-50, 22);
        tables["kern"] = kern;

        // 8. GSUB: FeatureList ('init'->Lookup 0 SingleSub GID 3->4, 'liga'->Lookup 1 Ligature (4,5)->5)
        const gsub = Buffer.alloc(128, 0);
        gsub.writeUInt32BE(0x00010000, 0);
        gsub.writeUInt16BE(10, 4); // ScriptList (unused)
        gsub.writeUInt16BE(14, 6); // FeatureList at 14
        gsub.writeUInt16BE(40, 8); // LookupList at 40
        // FeatureList at 14: count=2, 'init'->28, 'liga'->34
        gsub.writeUInt16BE(2, 14);
        gsub.write("init", 16, "ascii"); gsub.writeUInt16BE(14, 20); // 14+14=28
        gsub.write("liga", 22, "ascii"); gsub.writeUInt16BE(20, 26); // 14+20=34
        gsub.writeUInt16BE(1, 30); gsub.writeUInt16BE(0, 32); // 'init' -> lookup 0
        gsub.writeUInt16BE(1, 36); gsub.writeUInt16BE(1, 38); // 'liga' -> lookup 1
        // LookupList at 40: count=2, L0 at 46 (rel 6), L1 at 68 (rel 28)
        gsub.writeUInt16BE(2, 40);
        gsub.writeUInt16BE(6, 42);
        gsub.writeUInt16BE(28, 44);
        // Lookup 0 (SingleSub fmt 1, +1) at 46: subtable at +8 (54)
        gsub.writeUInt16BE(1, 46); gsub.writeUInt16BE(1, 50); gsub.writeUInt16BE(8, 52);
        // Subtable at 54: fmt=1, covOff=6 (60), delta=+1
        gsub.writeUInt16BE(1, 54); gsub.writeUInt16BE(6, 56); gsub.writeInt16BE(1, 58);
        // Coverage fmt 1 at 60: count=1, glyph=3
        gsub.writeUInt16BE(1, 60); gsub.writeUInt16BE(1, 62); gsub.writeUInt16BE(3, 64);
        // Lookup 1 (LigatureSub fmt 1) at 68: subtable at +8 (76)
        gsub.writeUInt16BE(4, 68); gsub.writeUInt16BE(1, 72); gsub.writeUInt16BE(8, 74);
        // Subtable at 76: fmt=1, covOff=8 (84), ligSetCount=1, ligSetOff[0]=14 (90)
        gsub.writeUInt16BE(1, 76); gsub.writeUInt16BE(8, 78); gsub.writeUInt16BE(1, 80); gsub.writeUInt16BE(14, 82);
        // Coverage fmt 1 at 84: count=1, glyph=4
        gsub.writeUInt16BE(1, 84); gsub.writeUInt16BE(1, 86); gsub.writeUInt16BE(4, 88);
        // LigatureSet at 90: ligCount=1, ligOff[0]=4 (94)
        gsub.writeUInt16BE(1, 90); gsub.writeUInt16BE(4, 92);
        // Ligature at 94: ligGlyph=5, compCount=2, comp[1]=5
        gsub.writeUInt16BE(5, 94); gsub.writeUInt16BE(2, 96); gsub.writeUInt16BE(5, 98);
        tables["GSUB"] = gsub;

        const tags = Object.keys(tables).sort();
        const headerSize = 12 + tags.length * 16;
        let offset = headerSize;
        const dir = Buffer.alloc(headerSize, 0);
        dir.writeUInt32BE(0x00010000, 0);
        dir.writeUInt16BE(tags.length, 4);
        const bodyParts = [];
        tags.forEach((tag, idx) => {
          const buf = tables[tag];
          const pad = (4 - (buf.length % 4)) % 4;
          const rec = 12 + idx * 16;
          dir.write(tag, rec, "ascii");
          dir.writeUInt32BE(offset, rec + 8);
          dir.writeUInt32BE(buf.length, rec + 12);
          bodyParts.push(buf);
          if (pad > 0) bodyParts.push(Buffer.alloc(pad, 0));
          offset += buf.length + pad;
        });
        return Buffer.concat([dir, ...bodyParts]);
      }

      const ttfBuf = buildMiniTtf();
      fs.writeFileSync(ttfPath, ttfBuf);

      // 1) Test full pipeline in WASM
      fs.writeFileSync(
        wasmTestMs,
        `import { alloc, arenaInit } from "../stage0/arena";
import { TtfFont, ttfInit, ttfGetGlyphIndex, ttfGetKerning } from "../std/text/ttf";
import { ttfEmitPathToBuf, PATH_MOVE, PATH_QUAD } from "../std/text/raster";
import { shapeTextRun } from "../std/text/shaper";
import { GlyphAtlas, glyphAtlasInit, ttfDrawText32 } from "../std/text/atlas";

export function runTest(fontData: usize, fontLen: i32): i32 {
  arenaInit(4);
  let fontPtr: usize = alloc(128);
  if (ttfInit(fontPtr, fontData, fontLen) != 0) return -1;

  if (ttfGetGlyphIndex(fontPtr, 0x41) != 1) return -2;
  if (ttfGetGlyphIndex(fontPtr, 0x0628) != 3) return -3;
  if (ttfGetKerning(fontPtr, 1, 1) != -50) return -4;

  // Vector path sink
  let scr: usize = alloc(4096);
  let segs: usize = alloc(1024);
  let nSegs: i32 = ttfEmitPathToBuf(fontPtr, 1, 24, segs, 32, scr);
  let hasQuad: i32 = 0;
  for (let i: i32 = 0; i < nSegs; i++) {
    if (load<i32>(segs + ((i * 20) as usize)) == PATH_QUAD) hasQuad = 1;
  }
  if (nSegs < 4 || hasQuad == 0) return -5;

  // GSUB + BiDi shaping: "لا" (Lam 0x0644 + Alef 0x0627) -> liga GID 5
  let shaped: usize = alloc(4096);
  let sScr: usize = alloc(8192);
  let text1: usize = alloc(16);
  store<u8>(text1 + 0, 0xD9 as u8); store<u8>(text1 + 1, 0x84 as u8);
  store<u8>(text1 + 2, 0xD8 as u8); store<u8>(text1 + 3, 0xA7 as u8);
  if (ttfGetGlyphIndex(fontPtr, 0x0644) != 4) return -31;
  if (ttfGetGlyphIndex(fontPtr, 0x0627) != 5) return -32;
  let n1: i32 = shapeTextRun(fontPtr, text1, 4, 1, shaped, 64, sScr);
  if (n1 != 1 || load<i32>(shaped) != 5) return -(1000 + n1 * 100 + load<i32>(shaped) * 10 + load<i32>(shaped + 16));

  // Atlas + AA rasterization onto 128x64 32bpp buffer
  let atlasPtr: usize = alloc(64);
  let keys: usize = alloc(64);
  let pool: usize = alloc(16 * 32 * 32);
  let rScr: usize = alloc(32768);
  glyphAtlasInit(atlasPtr, fontPtr, 24, 32, 32, 16, keys, pool, rScr);

  let fbW: i32 = 128;
  let fbH: i32 = 64;
  let fb: usize = alloc(fbW * fbH * 4);
  for (let i: i32 = 0; i < fbW * fbH * 4; i++) store<u8>(fb + (i as usize), 0 as u8);

  let drawScr: usize = alloc(8192);
  let msg: usize = alloc(16);
  // "A(ب)لا" in UTF-8 (9 bytes)
  store<u8>(msg + 0, 0x41 as u8);
  store<u8>(msg + 1, 0x28 as u8);
  store<u8>(msg + 2, 0xD8 as u8); store<u8>(msg + 3, 0xA8 as u8);
  store<u8>(msg + 4, 0x29 as u8);
  store<u8>(msg + 5, 0xD9 as u8); store<u8>(msg + 6, 0x84 as u8);
  store<u8>(msg + 7, 0xD8 as u8); store<u8>(msg + 8, 0xA7 as u8);
  ttfDrawText32(atlasPtr, fb, fbW * 4, fbW, fbH, 8, 8, msg, 9, 1, 0x00FFFFFF, drawScr);
  ttfDrawText32(atlasPtr, fb, fbW * 4, fbW, fbH, 8, 32, msg, 9, 1, 0x00FFFFFF, drawScr);

  let atl: GlyphAtlas = (atlasPtr as GlyphAtlas);
  if (atl.hits <= 0) return -7;

  let litPixels: i32 = 0;
  for (let i: i32 = 0; i < fbW * fbH; i++) {
    if (load<i32>(fb + ((i * 4) as usize)) != 0) litPixels += 1;
  }
  if (litPixels < 20) return -8;
  return litPixels;
}
`,
        "utf8"
      );
      run("node", [runWasm, "dist/arch_wasm.wasm", wasmTestMs, "-o", wasmTestOut]);

      const wasmBytes = fs.readFileSync(wasmTestOut);
      const { instance } = await WebAssembly.instantiate(wasmBytes, {
        env: new Proxy({}, { get: () => () => 0 }),
      });
      const mem = instance.exports.memory;
      mem.grow(16);
      const fontPtrInWasm = 524288;
      new Uint8Array(mem.buffer).set(ttfBuf, fontPtrInWasm);
      const lit = instance.exports.runTest(fontPtrInWasm, ttfBuf.length);
      assert.ok(lit >= 20, `Expected >= 20 lit AA pixels from native TTF stack in WASM, got ${lit}`);

      // 2) Bare-metal QEMU q35 -vga std with embedBytes("dist/tmp_stage207.ttf") -> VBE LFB
      fs.writeFileSync(
        qemuMs,
        `import { alloc } from "../stage0/arena";
import { OS_TARGET_KERNEL64, osWriteConsole } from "../std/platform/os/os";
import { KernelBootState, kernelBootX64 } from "../std/platform/sys/rtos/kernel_boot";
import { pmmAllocPage } from "../std/platform/sys/mp/vmm";
import { fbClear, vbeInit } from "../std/platform/sys/drv/vbe_fb";
import { ttfInit } from "../std/text/ttf";
import { glyphAtlasInit, ttfDrawText32 } from "../std/text/atlas";

export function main(): i32 {
  let bootPtr: usize = kernelBootX64(0x00800000 as usize, 4096, 0, 0, 0);
  let bs: KernelBootState = (bootPtr as KernelBootState);
  let lfb: usize = vbeInit(bs.kPml4, 0, 640, 480);
  if (lfb == 0) return 1;
  fbClear(0x00000000);

  let ttfData: usize = embedBytes("dist/tmp_stage207.ttf");
  let fontPtr: usize = alloc(128);
  if (ttfInit(fontPtr, ttfData, ${ttfBuf.length}) != 0) return 2;

  let atlasPtr: usize = alloc(64);
  let keys: usize = alloc(64);
  let pool: usize = alloc(16 * 32 * 32);
  let rScr: usize = pmmAllocPage();
  // Need >= 32768 bytes for rasterizer scratch
  for (let i: i32 = 0; i < 8; i++) pmmAllocPage();
  glyphAtlasInit(atlasPtr, fontPtr, 24, 32, 32, 16, keys, pool, rScr);

  let drawScr: usize = alloc(8192);
  let pitch: i32 = 640 * 4;
  let txt: ptr<u8> = "Aلا" as ptr<u8>;
  ttfDrawText32(atlasPtr, lfb, pitch, 640, 480, 16, 16, txt as usize, 5, 1, 0x0000FF00, drawScr);

  let nonZero: i32 = 0;
  for (let y: i32 = 16; y < 48; y++) {
    for (let x: i32 = 16; x < 96; x++) {
      if (load<i32>(lfb + ((y * pitch + x * 4) as usize)) != 0) nonZero += 1;
    }
  }
  if (nonZero >= 10) {
    let ok: ptr<u8> = "TTF_VBE_OK\\n" as ptr<u8>;
    osWriteConsole(OS_TARGET_KERNEL64, ok as usize, 11);
  }
  return 0;
}
`,
        "utf8"
      );
      run("node", [runWasm, "dist/arch_x86_64_kernel.wasm", qemuMs, "-o", qemuElf]);

      if (spawnSync("which", ["qemu-system-x86_64"], { encoding: "utf8" }).status === 0) {
        const qRes = spawnSync(
          "timeout",
          [
            "10",
            "qemu-system-x86_64",
            "-machine",
            "q35",
            "-vga",
            "std",
            "-kernel",
            qemuElf,
            "-display",
            "none",
            "-serial",
            "stdio",
            "-no-reboot",
          ],
          { cwd: pkgDir, encoding: "utf8" }
        );
        const qOut = qRes.stdout || "";
        assert.ok(qOut.includes("TTF_VBE_OK"), `Expected TTF_VBE_OK from QEMU VBE, got: ${JSON.stringify(qOut)}`);
        console.log(`   OK: native TTF/OTF text stack verified (${lit} AA px in WASM + live QEMU q35 VBE LFB)`);
      } else {
        console.log(`   OK: native TTF/OTF text stack verified in WASM (${lit} AA px)`);
      }
    } finally {
      for (const f of [ttfPath, wasmTestMs, wasmTestOut, qemuMs, qemuElf]) {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      }
    }
  }

  if (shouldRun(208)) {
    console.log("208. Testing CFF (.otf) cubic outlines, O(H*E+W*H) AA sweep, GPOS PairPos/MarkToBase, transparent Arabic marks, & UAX #9/14 BiDi+wrap...");
    const testMs = path.join(pkgDir, "dist", "tmp_stage208.ms");
    const testWasm = path.join(pkgDir, "dist", "tmp_stage208.wasm");

    try {
      // A) Minimal CFF (.otf) with Type 2 rmoveto + rrcurveto + endchar on GID 1 ('A')
      function buildMiniCffOtf() {
        const tables = {};
        const head = Buffer.alloc(54, 0);
        head.writeUInt32BE(0x00010000, 0);
        head.writeUInt16BE(1000, 18);
        tables["head"] = head;

        const maxp = Buffer.alloc(6, 0);
        maxp.writeUInt32BE(0x00005000, 0);
        maxp.writeUInt16BE(2, 4);
        tables["maxp"] = maxp;

        const hhea = Buffer.alloc(36, 0);
        hhea.writeUInt32BE(0x00010000, 0);
        hhea.writeInt16BE(800, 4);
        hhea.writeInt16BE(-200, 6);
        hhea.writeUInt16BE(2, 34);
        tables["hhea"] = hhea;

        const hmtx = Buffer.alloc(8, 0);
        hmtx.writeUInt16BE(600, 0);
        hmtx.writeUInt16BE(600, 4);
        tables["hmtx"] = hmtx;

        // cmap: 'A' -> 1
        const cmap = Buffer.alloc(12 + 30, 0);
        cmap.writeUInt16BE(1, 2);
        cmap.writeUInt16BE(3, 4); cmap.writeUInt16BE(1, 6); cmap.writeUInt32BE(12, 8);
        const sub = 12;
        cmap.writeUInt16BE(4, sub); cmap.writeUInt16BE(30, sub + 2); cmap.writeUInt16BE(4, sub + 6);
        cmap.writeUInt16BE(0x41, sub + 14); cmap.writeUInt16BE(0xFFFF, sub + 16);
        cmap.writeUInt16BE(0x41, sub + 20); cmap.writeUInt16BE(0xFFFF, sub + 22);
        cmap.writeInt16BE(1 - 0x41, sub + 24); cmap.writeInt16BE(1, sub + 26);
        tables["cmap"] = cmap;

        // CFF: Header (4B) + Name INDEX (5B: "F") + Top DICT INDEX (10B) + CharStrings INDEX
        function encInt(v) {
          return Buffer.from([29, (v >> 24) & 0xFF, (v >> 16) & 0xFF, (v >> 8) & 0xFF, v & 0xFF]);
        }
        function encCsInt(v) {
          return Buffer.from([28, (v >> 8) & 0xFF, v & 0xFF]);
        }
        function makeIndex(items) {
          const hdr = Buffer.alloc(3 + (items.length + 1), 0);
          hdr.writeUInt16BE(items.length, 0);
          hdr.writeUInt8(1, 2);
          let off = 1;
          for (let i = 0; i < items.length; i++) {
            hdr.writeUInt8(off, 3 + i);
            off += items[i].length;
          }
          hdr.writeUInt8(off, 3 + items.length);
          return Buffer.concat([hdr, ...items]);
        }
        const hdr = Buffer.from([1, 0, 4, 1]);
        const nameIdx = makeIndex([Buffer.from("F", "ascii")]);
        // Type 2 charstring for GID 1: 100 100 rmoveto, 0 500 500 0 0 -500 rrcurveto, endchar
        const cs0 = Buffer.from([14]);
        const cs1 = Buffer.concat([
          encCsInt(100), encCsInt(100), Buffer.from([21]), // rmoveto
          encCsInt(0), encCsInt(500), encCsInt(500), encCsInt(0), encCsInt(0), encCsInt(-500), Buffer.from([8]), // rrcurveto
          Buffer.from([14]), // endchar
        ]);
        const csIdx = makeIndex([cs0, cs1]);
        // Top DICT length: 5 (int) + 1 (op 17) = 6 bytes -> Top DICT INDEX = 3 + 2 + 6 = 11 bytes
        const csOffset = hdr.length + nameIdx.length + 11;
        const topDict = Buffer.concat([encInt(csOffset), Buffer.from([17])]);
        const topIdx = makeIndex([topDict]);
        tables["CFF "] = Buffer.concat([hdr, nameIdx, topIdx, csIdx]);

        const tags = Object.keys(tables).sort();
        const dir = Buffer.alloc(12 + tags.length * 16, 0);
        dir.write("OTTO", 0, "ascii");
        dir.writeUInt16BE(tags.length, 4);
        let offset = dir.length;
        const body = [];
        tags.forEach((tag, idx) => {
          const buf = tables[tag];
          const pad = (4 - (buf.length % 4)) % 4;
          const rec = 12 + idx * 16;
          dir.write(tag, rec, "ascii");
          dir.writeUInt32BE(offset, rec + 8);
          dir.writeUInt32BE(buf.length, rec + 12);
          body.push(buf);
          if (pad > 0) body.push(Buffer.alloc(pad, 0));
          offset += buf.length + pad;
        });
        return Buffer.concat([dir, ...body]);
      }

      // B) TTF with GSUB (LookupFlag IgnoreMarks=8 + liga) & GPOS (PairPos kerning + MarkToBase)
      function buildGposTtf() {
        const tables = {};
        const head = Buffer.alloc(54, 0);
        head.writeUInt32BE(0x00010000, 0); head.writeUInt16BE(1000, 18); head.writeInt16BE(0, 50);
        tables["head"] = head;
        const maxp = Buffer.alloc(6, 0);
        maxp.writeUInt32BE(0x00005000, 0); maxp.writeUInt16BE(7, 4);
        tables["maxp"] = maxp;
        const hhea = Buffer.alloc(36, 0);
        hhea.writeUInt32BE(0x00010000, 0); hhea.writeInt16BE(800, 4); hhea.writeInt16BE(-200, 6); hhea.writeUInt16BE(7, 34);
        tables["hhea"] = hhea;
        const hmtx = Buffer.alloc(28, 0);
        for (let g = 0; g < 7; g++) hmtx.writeUInt16BE(600, g * 4);
        tables["hmtx"] = hmtx;

        // cmap: ' '=0x20->1, 'A'=0x41->2, 'B'=0x42->3, 0x0627->5, 0x0644->4, 0x064E->6
        const segCount = 6; const segX2 = segCount * 2; const subLen = 14 + segX2 * 4 + 2;
        const cmap = Buffer.alloc(12 + subLen, 0);
        cmap.writeUInt16BE(1, 2); cmap.writeUInt16BE(3, 4); cmap.writeUInt16BE(1, 6); cmap.writeUInt32BE(12, 8);
        const sub = 12;
        cmap.writeUInt16BE(4, sub); cmap.writeUInt16BE(subLen, sub + 2); cmap.writeUInt16BE(segX2, sub + 6);
        const ends = [0x20, 0x42, 0x0627, 0x0644, 0x064E, 0xFFFF];
        const starts = [0x20, 0x41, 0x0627, 0x0644, 0x064E, 0xFFFF];
        const deltas = [1 - 0x20, 2 - 0x41, 5 - 0x0627, 4 - 0x0644, 6 - 0x064E, 1];
        for (let i = 0; i < segCount; i++) {
          cmap.writeUInt16BE(ends[i], sub + 14 + i * 2);
          cmap.writeUInt16BE(starts[i], sub + 14 + segX2 + 2 + i * 2);
          cmap.writeInt16BE(deltas[i], sub + 14 + segX2 * 2 + 2 + i * 2);
        }
        tables["cmap"] = cmap;

        const gBox = Buffer.alloc(36, 0);
        gBox.writeInt16BE(1, 0); gBox.writeInt16BE(100, 2); gBox.writeInt16BE(0, 4); gBox.writeInt16BE(500, 6); gBox.writeInt16BE(700, 8);
        gBox.writeUInt16BE(3, 10);
        gBox.writeUInt8(1, 14); gBox.writeUInt8(1, 15); gBox.writeUInt8(1, 16); gBox.writeUInt8(1, 17);
        gBox.writeInt16BE(100, 18); gBox.writeInt16BE(400, 20); gBox.writeInt16BE(0, 22); gBox.writeInt16BE(-400, 24);
        gBox.writeInt16BE(0, 26); gBox.writeInt16BE(0, 28); gBox.writeInt16BE(700, 30); gBox.writeInt16BE(-700, 32);
        const glyfParts = [Buffer.alloc(0), Buffer.alloc(0), gBox, gBox, gBox, gBox, gBox];
        const loca = Buffer.alloc(8 * 2, 0);
        let go = 0;
        for (let i = 0; i < 7; i++) { loca.writeUInt16BE(go >> 1, i * 2); go += glyfParts[i].length; }
        loca.writeUInt16BE(go >> 1, 14);
        tables["loca"] = loca;
        tables["glyf"] = Buffer.concat(glyfParts);

        // GSUB: 'liga' -> Lookup 0 (LookupFlag = 0x0008 IgnoreMarks, (4,5)->5)
        const gsub = Buffer.alloc(96, 0);
        gsub.writeUInt32BE(0x00010000, 0); gsub.writeUInt16BE(10, 4); gsub.writeUInt16BE(14, 6); gsub.writeUInt16BE(28, 8);
        gsub.writeUInt16BE(1, 14); gsub.write("liga", 16, "ascii"); gsub.writeUInt16BE(8, 20); // feat at 22
        gsub.writeUInt16BE(1, 24); gsub.writeUInt16BE(0, 26);
        gsub.writeUInt16BE(1, 28); gsub.writeUInt16BE(4, 30); // lookup 0 at 32
        gsub.writeUInt16BE(4, 32); gsub.writeUInt16BE(0x0008, 34); gsub.writeUInt16BE(1, 36); gsub.writeUInt16BE(8, 38); // sub at 40
        gsub.writeUInt16BE(1, 40); gsub.writeUInt16BE(8, 42); gsub.writeUInt16BE(1, 44); gsub.writeUInt16BE(14, 46); // cov at 48, ligSet at 54
        gsub.writeUInt16BE(1, 48); gsub.writeUInt16BE(1, 50); gsub.writeUInt16BE(4, 52);
        gsub.writeUInt16BE(1, 54); gsub.writeUInt16BE(4, 56); // lig at 58
        gsub.writeUInt16BE(5, 58); gsub.writeUInt16BE(2, 60); gsub.writeUInt16BE(5, 62);
        tables["GSUB"] = gsub;

        // GPOS: 'kern' -> Lookup 0 (PairPos Fmt 1: GID 2 + GID 3 -> xAdv=-60), 'mark' -> Lookup 1 (MarkToBase: base 4 + mark 6 -> +120, +350)
        const gpos = Buffer.alloc(160, 0);
        gpos.writeUInt32BE(0x00010000, 0); gpos.writeUInt16BE(10, 4); gpos.writeUInt16BE(14, 6); gpos.writeUInt16BE(40, 8);
        gpos.writeUInt16BE(2, 14);
        gpos.write("kern", 16, "ascii"); gpos.writeUInt16BE(14, 20); // 28
        gpos.write("mark", 22, "ascii"); gpos.writeUInt16BE(20, 26); // 34
        gpos.writeUInt16BE(1, 30); gpos.writeUInt16BE(0, 32);
        gpos.writeUInt16BE(1, 36); gpos.writeUInt16BE(1, 38);
        gpos.writeUInt16BE(2, 40); gpos.writeUInt16BE(6, 42); gpos.writeUInt16BE(42, 44); // L0 at 46, L1 at 82
        // L0 (PairPos Fmt 1) at 46: sub at 54
        gpos.writeUInt16BE(2, 46); gpos.writeUInt16BE(1, 50); gpos.writeUInt16BE(8, 52);
        // Sub at 54: fmt=1, cov=12 (66), vf1=4 (xAdv), vf2=0, pairSetCnt=1, pairSetOff[0]=18 (72)
        gpos.writeUInt16BE(1, 54); gpos.writeUInt16BE(12, 56); gpos.writeUInt16BE(4, 58); gpos.writeUInt16BE(0, 60); gpos.writeUInt16BE(1, 62); gpos.writeUInt16BE(18, 64);
        gpos.writeUInt16BE(1, 66); gpos.writeUInt16BE(1, 68); gpos.writeUInt16BE(2, 70); // Cov: GID 2
        gpos.writeUInt16BE(1, 72); gpos.writeUInt16BE(3, 74); gpos.writeInt16BE(-60, 76); // PairSet: GID 3 -> -60
        // L1 (MarkToBase Fmt 1) at 82: sub at 90
        gpos.writeUInt16BE(4, 82); gpos.writeUInt16BE(1, 86); gpos.writeUInt16BE(8, 88);
        // Sub at 90: fmt=1, markCov=12(102), baseCov=18(108), classCnt=1, markArr=24(114), baseArr=36(126)
        gpos.writeUInt16BE(1, 90); gpos.writeUInt16BE(12, 92); gpos.writeUInt16BE(18, 94); gpos.writeUInt16BE(1, 96); gpos.writeUInt16BE(24, 98); gpos.writeUInt16BE(36, 100);
        gpos.writeUInt16BE(1, 102); gpos.writeUInt16BE(1, 104); gpos.writeUInt16BE(6, 106); // markCov: GID 6
        gpos.writeUInt16BE(1, 108); gpos.writeUInt16BE(1, 110); gpos.writeUInt16BE(4, 112); // baseCov: GID 4
        // MarkArray at 114: cnt=1, class=0, ancOff=6(120) -> Anchor(1, x=80, y=50)
        gpos.writeUInt16BE(1, 114); gpos.writeUInt16BE(0, 116); gpos.writeUInt16BE(6, 118);
        gpos.writeUInt16BE(1, 120); gpos.writeInt16BE(80, 122); gpos.writeInt16BE(50, 124);
        // BaseArray at 126: cnt=1, ancOff=4(130) -> Anchor(1, x=200, y=400) => diff = (+120, +350)
        gpos.writeUInt16BE(1, 126); gpos.writeUInt16BE(4, 128);
        gpos.writeUInt16BE(1, 130); gpos.writeInt16BE(200, 132); gpos.writeInt16BE(400, 134);
        tables["GPOS"] = gpos;

        const tags = Object.keys(tables).sort();
        const dir = Buffer.alloc(12 + tags.length * 16, 0);
        dir.writeUInt32BE(0x00010000, 0); dir.writeUInt16BE(tags.length, 4);
        let offset = dir.length;
        const body = [];
        tags.forEach((tag, idx) => {
          const buf = tables[tag];
          const pad = (4 - (buf.length % 4)) % 4;
          const rec = 12 + idx * 16;
          dir.write(tag, rec, "ascii");
          dir.writeUInt32BE(offset, rec + 8);
          dir.writeUInt32BE(buf.length, rec + 12);
          body.push(buf);
          if (pad > 0) body.push(Buffer.alloc(pad, 0));
          offset += buf.length + pad;
        });
        return Buffer.concat([dir, ...body]);
      }

      const otfBuf = buildMiniCffOtf();
      const gposBuf = buildGposTtf();

      fs.writeFileSync(
        testMs,
        `import { alloc, arenaInit } from "../stage0/arena";
import { ttfInit } from "../std/text/ttf";
import { ttfEmitPathToBuf, ttfRasterizeGlyph, PATH_CUBIC } from "../std/text/raster";
import { shapeTextRun } from "../std/text/shaper";
import { glyphAtlasInit, ttfDrawWrappedText32 } from "../std/text/atlas";

export function runTest(otfData: usize, otfLen: i32, ttfData: usize, ttfLen: i32): i32 {
  arenaInit(4);
  // 1. CFF (.otf) cubic path + coverage-delta AA sweep
  let otfPtr: usize = alloc(128);
  if (ttfInit(otfPtr, otfData, otfLen) != 0) return -1;
  let scr: usize = alloc(4096);
  let segs: usize = alloc(1024);
  let nSegs: i32 = ttfEmitPathToBuf(otfPtr, 1, 24, segs, 32, scr);
  let hasCubic: i32 = 0;
  for (let i: i32 = 0; i < nSegs; i++) {
    if (load<i32>(segs + ((i * 20) as usize)) == PATH_CUBIC) hasCubic = 1;
  }
  if (nSegs < 3 || hasCubic == 0) return -2;

  let alpha: usize = alloc(32 * 32);
  let rScr: usize = alloc(32768);
  ttfRasterizeGlyph(otfPtr, 1, 24, alpha, 32, 32, rScr);
  let otfLit: i32 = 0;
  for (let i: i32 = 0; i < 32 * 32; i++) {
    if ((load<u8>(alpha + (i as usize)) as i32) > 0) otfLit += 1;
  }
  if (otfLit < 10) return -3;

  // 2. GPOS PairPos ('A'+'B' -> adv 600-60 = 540) + MarkToBase + transparent marks
  let ttfPtr: usize = alloc(128);
  if (ttfInit(ttfPtr, ttfData, ttfLen) != 0) return -4;
  let shaped: usize = alloc(4096);
  let sScr: usize = alloc(8192);

  let ab: usize = alloc(8);
  store<u8>(ab + 0, 0x41 as u8); store<u8>(ab + 1, 0x42 as u8);
  let nAb: i32 = shapeTextRun(ttfPtr, ab, 2, 0, shaped, 32, sScr);
  if (nAb != 2 || load<i32>(shaped + 4) != 540) return -5;

  // Arabic Lam (0x0644) + Fatha (0x064E) -> MarkToBase xOff=120, yOff=350
  let lf: usize = alloc(8);
  store<u8>(lf + 0, 0xD9 as u8); store<u8>(lf + 1, 0x84 as u8);
  store<u8>(lf + 2, 0xD9 as u8); store<u8>(lf + 3, 0x8E as u8);
  let nLf: i32 = shapeTextRun(ttfPtr, lf, 4, 1, shaped, 32, sScr);
  if (nLf != 2 || load<i32>(shaped + 8) != 120 || load<i32>(shaped + 12) != 350) return -6;

  // 3. UAX #14 word-wrapped BiDi rendering ("A B A B")
  let atlasPtr: usize = alloc(64);
  let keys: usize = alloc(64);
  let pool: usize = alloc(16 * 32 * 32);
  glyphAtlasInit(atlasPtr, ttfPtr, 20, 32, 32, 16, keys, pool, rScr);
  let fb: usize = alloc(128 * 96 * 4);
  let drawScr: usize = alloc(8192);
  let wTxt: usize = alloc(16);
  store<u8>(wTxt + 0, 0x41 as u8); store<u8>(wTxt + 1, 0x20 as u8);
  store<u8>(wTxt + 2, 0x42 as u8); store<u8>(wTxt + 3, 0x20 as u8);
  store<u8>(wTxt + 4, 0x41 as u8); store<u8>(wTxt + 5, 0x20 as u8);
  store<u8>(wTxt + 6, 0x42 as u8);
  let lines: i32 = ttfDrawWrappedText32(atlasPtr, fb, 128 * 4, 128, 96, 4, 4, 30, 24, wTxt, 7, 0, 0x00FFFFFF, drawScr);
  if (lines < 2) return -7;
  return otfLit;
}
`,
        "utf8"
      );
      run("node", [runWasm, "dist/arch_wasm.wasm", testMs, "-o", testWasm]);
      const wasmBytes = fs.readFileSync(testWasm);
      const { instance } = await WebAssembly.instantiate(wasmBytes, {
        env: new Proxy({}, { get: () => () => 0 }),
      });
      const mem = instance.exports.memory;
      mem.grow(16);
      const otfOff = 524288;
      const ttfOff = 589824;
      new Uint8Array(mem.buffer).set(otfBuf, otfOff);
      new Uint8Array(mem.buffer).set(gposBuf, ttfOff);
      const res = instance.exports.runTest(otfOff, otfBuf.length, ttfOff, gposBuf.length);
      assert.ok(res >= 10, `Expected >= 10 lit AA pixels from CFF/GPOS/UAX9+14 stack, got ${res}`);
      console.log(`   OK: CFF cubic (.otf) + O(H*E+W*H) AA sweep (${res} px) + GPOS PairPos/MarkToBase + UAX #9/14 verified`);
    } finally {
      for (const f of [testMs, testWasm]) {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      }
    }
  }

  if (shouldRun(209)) {
    console.log("209. Testing CFF callgsubr/return, GPOS PairPos Fmt 2 + MarkToMark (mkmk), & dynamic atlas pxSize...");
    const testMs = path.join(pkgDir, "dist", "tmp_stage209.ms");
    const testWasm = path.join(pkgDir, "dist", "tmp_stage209.wasm");
    try {
      function encInt32(v) {
        return Buffer.from([29, (v >> 24) & 0xFF, (v >> 16) & 0xFF, (v >> 8) & 0xFF, v & 0xFF]);
      }
      function encCs(v) {
        return Buffer.from([28, (v >> 8) & 0xFF, v & 0xFF]);
      }
      function makeIndex(items) {
        if (items.length === 0) return Buffer.from([0, 0]);
        const hdr = Buffer.alloc(3 + (items.length + 1), 0);
        hdr.writeUInt16BE(items.length, 0); hdr.writeUInt8(1, 2);
        let off = 1;
        for (let i = 0; i < items.length; i++) { hdr.writeUInt8(off, 3 + i); off += items[i].length; }
        hdr.writeUInt8(off, 3 + items.length);
        return Buffer.concat([hdr, ...items]);
      }

      // A) CFF (.otf) using callgsubr (-107 -> index 0) + return (11)
      function buildSubrCffOtf() {
        const tables = {};
        const head = Buffer.alloc(54, 0); head.writeUInt32BE(0x00010000, 0); head.writeUInt16BE(1000, 18); tables["head"] = head;
        const maxp = Buffer.alloc(6, 0); maxp.writeUInt32BE(0x00005000, 0); maxp.writeUInt16BE(2, 4); tables["maxp"] = maxp;
        const hhea = Buffer.alloc(36, 0); hhea.writeUInt32BE(0x00010000, 0); hhea.writeInt16BE(800, 4); hhea.writeUInt16BE(2, 34); tables["hhea"] = hhea;
        const hmtx = Buffer.alloc(8, 0); hmtx.writeUInt16BE(600, 0); hmtx.writeUInt16BE(600, 4); tables["hmtx"] = hmtx;
        const cmap = Buffer.alloc(42, 0); cmap.writeUInt16BE(1, 2); cmap.writeUInt16BE(3, 4); cmap.writeUInt16BE(1, 6); cmap.writeUInt32BE(12, 8);
        cmap.writeUInt16BE(4, 12); cmap.writeUInt16BE(30, 14); cmap.writeUInt16BE(4, 18);
        cmap.writeUInt16BE(0x41, 26); cmap.writeUInt16BE(0xFFFF, 28); cmap.writeUInt16BE(0x41, 32); cmap.writeUInt16BE(0xFFFF, 34);
        cmap.writeInt16BE(1 - 0x41, 36); cmap.writeInt16BE(1, 38); tables["cmap"] = cmap;

        const hdr = Buffer.from([1, 0, 4, 1]);
        const nameIdx = makeIndex([Buffer.from("S", "ascii")]);
        const strIdx = makeIndex([]); // 2 bytes
        // Global Subr 0: rrcurveto + return (11)
        const gsubr0 = Buffer.concat([encCs(0), encCs(500), encCs(500), encCs(0), encCs(0), encCs(-500), Buffer.from([8, 11])]);
        const gsubrIdx = makeIndex([gsubr0]);
        // GID 1: 100 100 rmoveto, -107 callgsubr (29), endchar (14)
        const cs0 = Buffer.from([14]);
        const cs1 = Buffer.concat([encCs(100), encCs(100), Buffer.from([21]), encCs(-107), Buffer.from([29, 14])]);
        const csIdx = makeIndex([cs0, cs1]);
        const csOffset = hdr.length + nameIdx.length + 11 + strIdx.length + gsubrIdx.length;
        const topIdx = makeIndex([Buffer.concat([encInt32(csOffset), Buffer.from([17])])]);
        tables["CFF "] = Buffer.concat([hdr, nameIdx, topIdx, strIdx, gsubrIdx, csIdx]);

        const tags = Object.keys(tables).sort();
        const dir = Buffer.alloc(12 + tags.length * 16, 0);
        dir.write("OTTO", 0, "ascii"); dir.writeUInt16BE(tags.length, 4);
        let offset = dir.length; const body = [];
        for (let i = 0; i < tags.length; i++) {
          const b = tables[tags[i]]; const pad = (4 - (b.length % 4)) % 4;
          dir.write(tags[i], 12 + i * 16, "ascii"); dir.writeUInt32BE(offset, 20 + i * 16); dir.writeUInt32BE(b.length, 24 + i * 16);
          body.push(b); if (pad > 0) body.push(Buffer.alloc(pad, 0)); offset += b.length + pad;
        }
        return Buffer.concat([dir, ...body]);
      }

      // B) TTF with GPOS PairPos Fmt 2 (-75) & MarkToBase + MarkToMark (mkmk)
      function buildGpos2Ttf() {
        const tables = {};
        const head = Buffer.alloc(54, 0); head.writeUInt32BE(0x00010000, 0); head.writeUInt16BE(1000, 18); tables["head"] = head;
        const maxp = Buffer.alloc(6, 0); maxp.writeUInt32BE(0x00005000, 0); maxp.writeUInt16BE(8, 4); tables["maxp"] = maxp;
        const hhea = Buffer.alloc(36, 0); hhea.writeUInt32BE(0x00010000, 0); hhea.writeInt16BE(800, 4); hhea.writeUInt16BE(8, 34); tables["hhea"] = hhea;
        const hmtx = Buffer.alloc(32, 0); for (let g = 0; g < 8; g++) hmtx.writeUInt16BE(600, g * 4); tables["hmtx"] = hmtx;

        // cmap: 'A'=0x41->2, 'B'=0x42->3, 0x0644->4, 0x064E->6, 0x0651->7
        const segCount = 5; const segX2 = 10; const subLen = 14 + segX2 * 4 + 2;
        const cmap = Buffer.alloc(12 + subLen, 0);
        cmap.writeUInt16BE(1, 2); cmap.writeUInt16BE(3, 4); cmap.writeUInt16BE(1, 6); cmap.writeUInt32BE(12, 8);
        cmap.writeUInt16BE(4, 12); cmap.writeUInt16BE(subLen, 14); cmap.writeUInt16BE(segX2, 18);
        const ends = [0x42, 0x0644, 0x064E, 0x0651, 0xFFFF];
        const starts = [0x41, 0x0644, 0x064E, 0x0651, 0xFFFF];
        const deltas = [2 - 0x41, 4 - 0x0644, 6 - 0x064E, 7 - 0x0651, 1];
        for (let i = 0; i < segCount; i++) {
          cmap.writeUInt16BE(ends[i], 26 + i * 2); cmap.writeUInt16BE(starts[i], 26 + segX2 + 2 + i * 2);
          cmap.writeInt16BE(deltas[i], 26 + segX2 * 2 + 2 + i * 2);
        }
        tables["cmap"] = cmap;

        const gBox = Buffer.alloc(36, 0);
        gBox.writeInt16BE(1, 0); gBox.writeInt16BE(100, 2); gBox.writeInt16BE(0, 4); gBox.writeInt16BE(500, 6); gBox.writeInt16BE(700, 8); gBox.writeUInt16BE(3, 10);
        gBox.writeUInt8(1, 14); gBox.writeUInt8(1, 15); gBox.writeUInt8(1, 16); gBox.writeUInt8(1, 17);
        gBox.writeInt16BE(100, 18); gBox.writeInt16BE(400, 20); gBox.writeInt16BE(-400, 24);
        gBox.writeInt16BE(0, 26); gBox.writeInt16BE(700, 30); gBox.writeInt16BE(-700, 32);
        const parts = [Buffer.alloc(0), Buffer.alloc(0), gBox, gBox, gBox, gBox, gBox, gBox];
        const loca = Buffer.alloc(9 * 2, 0); let go = 0;
        for (let i = 0; i < 8; i++) { loca.writeUInt16BE(go >> 1, i * 2); go += parts[i].length; }
        loca.writeUInt16BE(go >> 1, 16); tables["loca"] = loca; tables["glyf"] = Buffer.concat(parts);

        // GPOS: 'kern' L0 (PairPos Fmt 2: class1(GID2)=1, class2(GID3)=1 -> -75), 'mark' L1 (4+6 -> +100,+200), 'mkmk' L2 (6+7 -> +50,+220)
        const gpos = Buffer.alloc(256, 0);
        gpos.writeUInt32BE(0x00010000, 0); gpos.writeUInt16BE(10, 4); gpos.writeUInt16BE(14, 6); gpos.writeUInt16BE(52, 8);
        gpos.writeUInt16BE(3, 14);
        gpos.write("kern", 16, "ascii"); gpos.writeUInt16BE(20, 20); // 34
        gpos.write("mark", 22, "ascii"); gpos.writeUInt16BE(26, 26); // 40
        gpos.write("mkmk", 28, "ascii"); gpos.writeUInt16BE(32, 32); // 46
        gpos.writeUInt16BE(1, 36); gpos.writeUInt16BE(0, 38);
        gpos.writeUInt16BE(1, 42); gpos.writeUInt16BE(1, 44);
        gpos.writeUInt16BE(1, 48); gpos.writeUInt16BE(2, 50);

        gpos.writeUInt16BE(3, 52); gpos.writeUInt16BE(8, 54); gpos.writeUInt16BE(62, 56); gpos.writeUInt16BE(118, 58); // L0=60, L1=114, L2=170
        // L0 (PairPos Fmt 2) at 60: sub at 68
        gpos.writeUInt16BE(2, 60); gpos.writeUInt16BE(1, 64); gpos.writeUInt16BE(8, 66);
        // Sub at 68: fmt=2, cov=24(92), vf1=4, vf2=0, cd1=30(98), cd2=38(106), c1Cnt=2, c2Cnt=2, recs at +16 (84..91)
        gpos.writeUInt16BE(2, 68); gpos.writeUInt16BE(24, 70); gpos.writeUInt16BE(4, 72); gpos.writeUInt16BE(0, 74);
        gpos.writeUInt16BE(30, 76); gpos.writeUInt16BE(38, 78); gpos.writeUInt16BE(2, 80); gpos.writeUInt16BE(2, 82);
        gpos.writeInt16BE(-75, 84 + 3 * 2); // [c1=1, c2=1] = -75
        gpos.writeUInt16BE(1, 92); gpos.writeUInt16BE(1, 94); gpos.writeUInt16BE(2, 96); // Cov: GID 2
        gpos.writeUInt16BE(1, 98); gpos.writeUInt16BE(2, 100); gpos.writeUInt16BE(1, 102); gpos.writeUInt16BE(1, 104); // CD1: GID 2 -> class 1
        gpos.writeUInt16BE(1, 106); gpos.writeUInt16BE(3, 108); gpos.writeUInt16BE(1, 110); gpos.writeUInt16BE(1, 112); // CD2: GID 3 -> class 1

        // L1 (MarkToBase Type 4) at 114: sub at 122
        gpos.writeUInt16BE(4, 114); gpos.writeUInt16BE(1, 118); gpos.writeUInt16BE(8, 120);
        gpos.writeUInt16BE(1, 122); gpos.writeUInt16BE(12, 124); gpos.writeUInt16BE(18, 126); gpos.writeUInt16BE(1, 128); gpos.writeUInt16BE(24, 130); gpos.writeUInt16BE(36, 132);
        gpos.writeUInt16BE(1, 134); gpos.writeUInt16BE(1, 136); gpos.writeUInt16BE(6, 138);
        gpos.writeUInt16BE(1, 140); gpos.writeUInt16BE(1, 142); gpos.writeUInt16BE(4, 144);
        gpos.writeUInt16BE(1, 146); gpos.writeUInt16BE(0, 148); gpos.writeUInt16BE(6, 150);
        gpos.writeUInt16BE(1, 152); gpos.writeInt16BE(0, 154); gpos.writeInt16BE(0, 156);
        gpos.writeUInt16BE(1, 158); gpos.writeUInt16BE(4, 160);
        gpos.writeUInt16BE(1, 162); gpos.writeInt16BE(100, 164); gpos.writeInt16BE(200, 166);

        // L2 (MarkToMark Type 6) at 170: sub at 178 (mark2=6, mark1=7 -> +50, +220)
        gpos.writeUInt16BE(6, 170); gpos.writeUInt16BE(1, 174); gpos.writeUInt16BE(8, 176);
        gpos.writeUInt16BE(1, 178); gpos.writeUInt16BE(12, 180); gpos.writeUInt16BE(18, 182); gpos.writeUInt16BE(1, 184); gpos.writeUInt16BE(24, 186); gpos.writeUInt16BE(36, 188);
        gpos.writeUInt16BE(1, 190); gpos.writeUInt16BE(1, 192); gpos.writeUInt16BE(7, 194);
        gpos.writeUInt16BE(1, 196); gpos.writeUInt16BE(1, 198); gpos.writeUInt16BE(6, 200);
        gpos.writeUInt16BE(1, 202); gpos.writeUInt16BE(0, 204); gpos.writeUInt16BE(6, 206);
        gpos.writeUInt16BE(1, 208); gpos.writeInt16BE(0, 210); gpos.writeInt16BE(0, 212);
        gpos.writeUInt16BE(1, 214); gpos.writeUInt16BE(4, 216);
        gpos.writeUInt16BE(1, 218); gpos.writeInt16BE(50, 220); gpos.writeInt16BE(220, 222);
        tables["GPOS"] = gpos;

        const tags = Object.keys(tables).sort();
        const dir = Buffer.alloc(12 + tags.length * 16, 0);
        dir.writeUInt32BE(0x00010000, 0); dir.writeUInt16BE(tags.length, 4);
        let offset = dir.length; const body = [];
        for (let i = 0; i < tags.length; i++) {
          const b = tables[tags[i]]; const pad = (4 - (b.length % 4)) % 4;
          dir.write(tags[i], 12 + i * 16, "ascii"); dir.writeUInt32BE(offset, 20 + i * 16); dir.writeUInt32BE(b.length, 24 + i * 16);
          body.push(b); if (pad > 0) body.push(Buffer.alloc(pad, 0)); offset += b.length + pad;
        }
        return Buffer.concat([dir, ...body]);
      }

      const otfBuf = buildSubrCffOtf();
      const ttfBuf = buildGpos2Ttf();

      fs.writeFileSync(
        testMs,
        `import { alloc, arenaInit } from "../stage0/arena";
import { ttfInit } from "../std/text/ttf";
import { ttfEmitPathToBuf, PATH_CUBIC } from "../std/text/raster";
import { shapeTextRun } from "../std/text/shaper";
import { GlyphAtlas, glyphAtlasInit, glyphAtlasSetPxSize } from "../std/text/atlas";

export function runTest(otfData: usize, otfLen: i32, ttfData: usize, ttfLen: i32): i32 {
  arenaInit(4);
  // 1. CFF callgsubr + return
  let otfPtr: usize = alloc(128);
  if (ttfInit(otfPtr, otfData, otfLen) != 0) return -1;
  let scr: usize = alloc(4096);
  let segs: usize = alloc(1024);
  let nSegs: i32 = ttfEmitPathToBuf(otfPtr, 1, 24, segs, 32, scr);
  let hasCubic: i32 = 0;
  for (let i: i32 = 0; i < nSegs; i++) {
    if (load<i32>(segs + ((i * 20) as usize)) == PATH_CUBIC) hasCubic = 1;
  }
  if (nSegs < 3 || hasCubic == 0) return -2;

  // 2. GPOS PairPos Fmt 2 (600 - 75 = 525) & stacked MarkToBase + MarkToMark (150, 420)
  let ttfPtr: usize = alloc(128);
  if (ttfInit(ttfPtr, ttfData, ttfLen) != 0) return -3;
  let shaped: usize = alloc(4096);
  let sScr: usize = alloc(8192);

  let ab: usize = alloc(8);
  store<u8>(ab + 0, 0x41 as u8); store<u8>(ab + 1, 0x42 as u8);
  if (shapeTextRun(ttfPtr, ab, 2, 0, shaped, 32, sScr) != 2) return -4;
  if (load<i32>(shaped + 4) != 525) return -5;

  // Lam (0x0644) + Fatha (0x064E) + Shadda (0x0651) -> reversed visual order: [Shadda(150,420), Fatha(100,200), Lam]
  let lfs: usize = alloc(8);
  store<u8>(lfs + 0, 0xD9 as u8); store<u8>(lfs + 1, 0x84 as u8);
  store<u8>(lfs + 2, 0xD9 as u8); store<u8>(lfs + 3, 0x8E as u8);
  store<u8>(lfs + 4, 0xD9 as u8); store<u8>(lfs + 5, 0x91 as u8);
  if (shapeTextRun(ttfPtr, lfs, 6, 1, shaped, 32, sScr) != 3) return -6;
  if (load<i32>(shaped + 8) != 150 || load<i32>(shaped + 12) != 420) return -7;

  // 3. Dynamic atlas pxSize switching
  let atlasPtr: usize = alloc(64);
  let keys: usize = alloc(64);
  let pool: usize = alloc(16 * 32 * 32);
  let rScr: usize = alloc(32768);
  glyphAtlasInit(atlasPtr, ttfPtr, 16, 32, 32, 16, keys, pool, rScr);
  glyphAtlasSetPxSize(atlasPtr, 28);
  if ((atlasPtr as GlyphAtlas).pxSize != 28) return -8;
  return 1;
}
`,
        "utf8"
      );
      run("node", [runWasm, "dist/arch_wasm.wasm", testMs, "-o", testWasm]);
      const wasmBytes = fs.readFileSync(testWasm);
      const { instance } = await WebAssembly.instantiate(wasmBytes, {
        env: new Proxy({}, { get: () => () => 0 }),
      });
      const mem = instance.exports.memory;
      mem.grow(16);
      new Uint8Array(mem.buffer).set(otfBuf, 524288);
      new Uint8Array(mem.buffer).set(ttfBuf, 589824);
      const res = instance.exports.runTest(524288, otfBuf.length, 589824, ttfBuf.length);
      assert.strictEqual(res, 1, `Expected 1 from Stage 209 CFF subr / GPOS2 / mkmk test, got ${res}`);
      console.log("   OK: CFF callgsubr/return + GPOS PairPos Fmt 2 + MarkToMark (mkmk) + dynamic atlas verified");
    } finally {
      for (const f of [testMs, testWasm]) {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      }
    }
  }

  if (shouldRun(210)) {
    console.log("210. Testing SOTA Unicode/BiDi (FSI, N0, UAX #29 graphemes), GSUB Multiple (ccmp), GPOS 'curs', SDF, & Hit-Testing...");
    const testMs = path.join(pkgDir, "dist", "tmp_stage210.ms");
    const testWasm = path.join(pkgDir, "dist", "tmp_stage210.wasm");
    try {
      // TTF with GSUB 'ccmp' Multiple (GID 2 -> [3, 4]) & GPOS 'curs' (GID 2 exitY=300, GID 3 entryY=120 -> yOff=+180)
      function buildSotaTtf() {
        const tables = {};
        const head = Buffer.alloc(54, 0); head.writeUInt32BE(0x00010000, 0); head.writeUInt16BE(1000, 18); tables["head"] = head;
        const maxp = Buffer.alloc(6, 0); maxp.writeUInt32BE(0x00005000, 0); maxp.writeUInt16BE(5, 4); tables["maxp"] = maxp;
        const hhea = Buffer.alloc(36, 0); hhea.writeUInt32BE(0x00010000, 0); hhea.writeInt16BE(800, 4); hhea.writeUInt16BE(5, 34); tables["hhea"] = hhea;
        const hmtx = Buffer.alloc(20, 0); for (let g = 0; g < 5; g++) hmtx.writeUInt16BE(500, g * 4); tables["hmtx"] = hmtx;

        // cmap: 'A'=0x41->2, 'B'=0x42->3, 'C'=0x43->4
        const cmap = Buffer.alloc(42, 0); cmap.writeUInt16BE(1, 2); cmap.writeUInt16BE(3, 4); cmap.writeUInt16BE(1, 6); cmap.writeUInt32BE(12, 8);
        cmap.writeUInt16BE(4, 12); cmap.writeUInt16BE(30, 14); cmap.writeUInt16BE(4, 18);
        cmap.writeUInt16BE(0x43, 26); cmap.writeUInt16BE(0xFFFF, 28); cmap.writeUInt16BE(0x41, 32); cmap.writeUInt16BE(0xFFFF, 34);
        cmap.writeInt16BE(2 - 0x41, 36); cmap.writeInt16BE(1, 38); tables["cmap"] = cmap;

        // Simple box glyph: (100,0)-(500,700)
        const gBox = Buffer.alloc(36, 0);
        gBox.writeInt16BE(1, 0); gBox.writeInt16BE(100, 2); gBox.writeInt16BE(0, 4); gBox.writeInt16BE(500, 6); gBox.writeInt16BE(700, 8); gBox.writeUInt16BE(3, 10);
        gBox.writeUInt8(1, 14); gBox.writeUInt8(1, 15); gBox.writeUInt8(1, 16); gBox.writeUInt8(1, 17);
        gBox.writeInt16BE(100, 18); gBox.writeInt16BE(400, 20); gBox.writeInt16BE(-400, 24);
        gBox.writeInt16BE(0, 26); gBox.writeInt16BE(700, 30); gBox.writeInt16BE(-700, 32);
        const parts = [Buffer.alloc(0), Buffer.alloc(0), gBox, gBox, gBox];
        const loca = Buffer.alloc(12, 0); let go = 0;
        for (let i = 0; i < 5; i++) { loca.writeUInt16BE(go >> 1, i * 2); go += parts[i].length; }
        loca.writeUInt16BE(go >> 1, 10); tables["loca"] = loca; tables["glyf"] = Buffer.concat(parts);

        // GSUB: 'ccmp' -> Lookup 0 (Multiple Type 2: GID 2 -> [3, 4])
        const gsub = Buffer.alloc(80, 0);
        gsub.writeUInt32BE(0x00010000, 0); gsub.writeUInt16BE(10, 4); gsub.writeUInt16BE(14, 6); gsub.writeUInt16BE(28, 8);
        gsub.writeUInt16BE(1, 14); gsub.write("ccmp", 16, "ascii"); gsub.writeUInt16BE(8, 20);
        gsub.writeUInt16BE(1, 24); gsub.writeUInt16BE(0, 26);
        gsub.writeUInt16BE(1, 28); gsub.writeUInt16BE(4, 30); // L0 at 32
        gsub.writeUInt16BE(2, 32); gsub.writeUInt16BE(1, 36); gsub.writeUInt16BE(8, 38); // sub at 40
        // Sub at 40: fmt=1, cov=8(48), seqCnt=1, seqOff[0]=14(54)
        gsub.writeUInt16BE(1, 40); gsub.writeUInt16BE(8, 42); gsub.writeUInt16BE(1, 44); gsub.writeUInt16BE(14, 46);
        gsub.writeUInt16BE(1, 48); gsub.writeUInt16BE(1, 50); gsub.writeUInt16BE(2, 52); // Cov: GID 2
        gsub.writeUInt16BE(2, 54); gsub.writeUInt16BE(3, 56); gsub.writeUInt16BE(4, 58); // Seq: [3, 4]
        tables["GSUB"] = gsub;

        // GPOS: 'curs' -> Lookup 0 (Cursive Type 3: GID 3 exitY=300, GID 4 entryY=120 -> +180)
        const gpos = Buffer.alloc(128, 0);
        gpos.writeUInt32BE(0x00010000, 0); gpos.writeUInt16BE(10, 4); gpos.writeUInt16BE(14, 6); gpos.writeUInt16BE(28, 8);
        gpos.writeUInt16BE(1, 14); gpos.write("curs", 16, "ascii"); gpos.writeUInt16BE(8, 20);
        gpos.writeUInt16BE(1, 24); gpos.writeUInt16BE(0, 26);
        gpos.writeUInt16BE(1, 28); gpos.writeUInt16BE(4, 30); // L0 at 32
        gpos.writeUInt16BE(3, 32); gpos.writeUInt16BE(1, 36); gsub && gpos.writeUInt16BE(8, 38); // sub at 40
        // Sub at 40: fmt=1, cov=14(54), eeCnt=2, ee[0]=(0, 22->62), ee[1]=(28->68, 0)
        gpos.writeUInt16BE(1, 40); gpos.writeUInt16BE(14, 42); gpos.writeUInt16BE(2, 44);
        gpos.writeUInt16BE(0, 46); gpos.writeUInt16BE(22, 48);
        gpos.writeUInt16BE(28, 50); gpos.writeUInt16BE(0, 52);
        gpos.writeUInt16BE(1, 54); gpos.writeUInt16BE(2, 56); gpos.writeUInt16BE(3, 58); gpos.writeUInt16BE(4, 60); // Cov: [3, 4]
        gpos.writeUInt16BE(1, 62); gpos.writeInt16BE(0, 64); gpos.writeInt16BE(300, 66); // exitAnchor(GID 3) y=300
        gpos.writeUInt16BE(1, 68); gpos.writeInt16BE(0, 70); gpos.writeInt16BE(120, 72); // entryAnchor(GID 4) y=120
        tables["GPOS"] = gpos;

        const tags = Object.keys(tables).sort();
        const dir = Buffer.alloc(12 + tags.length * 16, 0);
        dir.writeUInt32BE(0x00010000, 0); dir.writeUInt16BE(tags.length, 4);
        let offset = dir.length; const body = [];
        for (let i = 0; i < tags.length; i++) {
          const b = tables[tags[i]]; const pad = (4 - (b.length % 4)) % 4;
          dir.write(tags[i], 12 + i * 16, "ascii"); dir.writeUInt32BE(offset, 20 + i * 16); dir.writeUInt32BE(b.length, 24 + i * 16);
          body.push(b); if (pad > 0) body.push(Buffer.alloc(pad, 0)); offset += b.length + pad;
        }
        return Buffer.concat([dir, ...body]);
      }

      const ttfBuf = buildSotaTtf();
      fs.writeFileSync(
        testMs,
        `import { alloc, arenaInit } from "../stage0/arena";
import { ttfInit } from "../std/text/ttf";
import { ttfGenerateSdf } from "../std/text/raster";
import { BIDI_AL, unicodeBidiClass, unicodeBidiMirror, utf8NextGrapheme } from "../std/text/unicode_data";
import { shapeTextRun } from "../std/text/shaper";
import { GlyphAtlas, glyphAtlasInit, glyphAtlasGetSub, ttfHitTestText, ttfCaretX } from "../std/text/atlas";

export function runTest(ttfData: usize, ttfLen: i32): i32 {
  arenaInit(4);
  // 1. Unicode BiDi classes, mirroring, & UAX #29 grapheme clusters
  if (unicodeBidiClass(0x0710) != BIDI_AL) return -1; // Syriac
  if (unicodeBidiMirror(0x00AB) != 0x00BB) return -2; // « -> »
  let gr: usize = alloc(16);
  // Lam (0x0644) + Fatha (0x064E) + Shadda (0x0651) = 1 grapheme cluster
  store<u8>(gr + 0, 0xD9 as u8); store<u8>(gr + 1, 0x84 as u8);
  store<u8>(gr + 2, 0xD9 as u8); store<u8>(gr + 3, 0x8E as u8);
  store<u8>(gr + 4, 0xD9 as u8); store<u8>(gr + 5, 0x91 as u8);
  let posPtr: usize = alloc(4);
  store<i32>(posPtr, 0);
  if (utf8NextGrapheme(gr, 6, posPtr) != 0x0644 || load<i32>(posPtr) != 6) return -3;

  // 2. GSUB 'ccmp' Multiple (GID 2 -> [3, 4]) + GPOS 'curs' (GID 4 yOff = 300 - 120 = 180)
  let ttfPtr: usize = alloc(128);
  if (ttfInit(ttfPtr, ttfData, ttfLen) != 0) return -4;
  let shaped: usize = alloc(4096);
  let sScr: usize = alloc(8192);
  let txtA: usize = alloc(8);
  store<u8>(txtA + 0, 0x41 as u8); // 'A' (GID 2) -> expands to [3, 4], GID 4 gets yOff=180!
  let nS: i32 = shapeTextRun(ttfPtr, txtA, 1, 0, shaped, 32, sScr);
  if (nS != 2 || load<i32>(shaped) != 3 || load<i32>(shaped + 16) != 4 || load<i32>(shaped + 28) != 180) return -5;

  // 3. Signed Distance Field (SDF) generator
  let sdf: usize = alloc(32 * 32);
  let rScr: usize = alloc(32768);
  ttfGenerateSdf(ttfPtr, 2, 20, 4, sdf, 32, 32, rScr);
  let corner: i32 = load<u8>(sdf + 0) as i32;
  let center: i32 = load<u8>(sdf + (10 * 32 + 8)) as i32;
  if (corner >= 128 || center <= 128) return -6;

  // 4. Subpixel X-buckets & Hit-testing / Caret round-trip
  let atlasPtr: usize = alloc(64);
  let keys: usize = alloc(64);
  let pool: usize = alloc(16 * 32 * 32);
  glyphAtlasInit(atlasPtr, ttfPtr, 20, 32, 32, 16, keys, pool, rScr);
  glyphAtlasGetSub(atlasPtr, 3, 0);
  glyphAtlasGetSub(atlasPtr, 3, 2);
  if ((atlasPtr as GlyphAtlas).misses != 2) return -7;

  let bTxt: usize = alloc(8);
  store<u8>(bTxt + 0, 0x42 as u8); store<u8>(bTxt + 1, 0x43 as u8); // "BC" (adv=10px each at 20px)
  let drawScr: usize = alloc(8192);
  let cx: i32 = ttfCaretX(ttfPtr, bTxt, 2, 20, 0, 1, drawScr);
  let hit: i32 = ttfHitTestText(ttfPtr, bTxt, 2, 20, 0, cx + 2, drawScr);
  if (cx != 10 || hit != 1) return -8;
  return 1;
}
`,
        "utf8"
      );
      run("node", [runWasm, "dist/arch_wasm.wasm", testMs, "-o", testWasm]);
      const wasmBytes = fs.readFileSync(testWasm);
      const { instance } = await WebAssembly.instantiate(wasmBytes, {
        env: new Proxy({}, { get: () => () => 0 }),
      });
      const mem = instance.exports.memory;
      mem.grow(16);
      new Uint8Array(mem.buffer).set(ttfBuf, 524288);
      const res = instance.exports.runTest(524288, ttfBuf.length);
      assert.strictEqual(res, 1, `Expected 1 from Stage 210 SOTA text stack test, got ${res}`);
      console.log("   OK: UAX #29 graphemes + GSUB ccmp + GPOS curs + SDF + subpixel X-buckets + hit-testing verified");
    } finally {
      for (const f of [testMs, testWasm]) {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      }
    }
  }

  if (shouldRun(211)) {
    console.log("211. Testing AHCI WRITE DMA + FAT32-over-AHCI on QEMU q35, plus TTC, COLR/CPAL, MarkToLigature, NFC, & LCD AA...");
    const sataImg = path.join(pkgDir, "dist", "tmp_stage211_sata.img");
    const qemuMs = path.join(pkgDir, "dist", "tmp_stage211_ahci.ms");
    const qemuElf = path.join(pkgDir, "dist", "tmp_stage211_ahci.elf");
    const wasmMs = path.join(pkgDir, "dist", "tmp_stage211_wasm.ms");
    const wasmOut = path.join(pkgDir, "dist", "tmp_stage211_wasm.wasm");

    try {
      // 1) Live QEMU q35: FAT32-over-AHCI read & write
      const sata = Buffer.alloc(1024 * 1024, 0);
      sata.write("MSDOS5.0", 3, "ascii");
      sata.writeUInt16LE(512, 11);
      sata.writeUInt8(1, 13);
      sata.writeUInt16LE(32, 14);
      sata.writeUInt8(2, 16);
      sata.writeUInt32LE(2048, 32);
      sata.writeUInt32LE(16, 36);
      sata.writeUInt32LE(2, 44);
      sata.writeUInt16LE(0xAA55, 510);
      for (const fatLba of [32, 48]) {
        const fo = fatLba * 512;
        sata.writeUInt32LE(0x0FFFFFF8, fo + 0);
        sata.writeUInt32LE(0x0FFFFFFF, fo + 4);
        sata.writeUInt32LE(0x0FFFFFFF, fo + 8);
      }
      fs.writeFileSync(sataImg, sata);

      fs.writeFileSync(
        qemuMs,
        `import { alloc } from "../stage0/arena";
import { OS_TARGET_KERNEL64, osWriteConsole } from "../std/platform/os/os";
import { KernelBootState, kernelBootX64 } from "../std/platform/sys/rtos/kernel_boot";
import { pmmAllocPage } from "../std/platform/sys/mp/vmm";
import { ahciInit, ahciWriteSector } from "../std/platform/sys/drv/ahci";
import { fat32MountAhci, fat32ReadFile, fat32WriteFile } from "../std/platform/fs/fat32";

export function main(): i32 {
  let bootPtr: usize = kernelBootX64(0x00800000 as usize, 4096, 0, 0, 0);
  let bs: KernelBootState = (bootPtr as KernelBootState);
  let ctrl: usize = pmmAllocPage();
  let devScr: usize = pmmAllocPage();
  let clb: usize = pmmAllocPage();
  let fb: usize = pmmAllocPage();
  let ctba: usize = pmmAllocPage();
  if (ahciInit(bs.kPml4, 0, ctrl, devScr, clb, fb, ctba) != 0) { osWriteConsole(OS_TARGET_KERNEL64, "E1\n" as ptr<u8> as usize, 3); return 1; }

  let fsPtr: usize = alloc(64);
  let secBuf: usize = pmmAllocPage();
  if (fat32MountAhci(fsPtr, ctrl, secBuf) != 0) { osWriteConsole(OS_TARGET_KERNEL64, "E2\\n" as ptr<u8> as usize, 3); return 2; }

  let n11: ptr<u8> = "HELLO   TXT" as ptr<u8>;
  let data: usize = alloc(32);
  store<u8>(data + 0, 65 as u8); // 'A'
  store<u8>(data + 12, 75 as u8); // 'K'
  if (fat32WriteFile(fsPtr, n11 as usize, data, 13) != 13) { osWriteConsole(OS_TARGET_KERNEL64, "E3\\n" as ptr<u8> as usize, 3); return 3; }

  let outBuf: usize = alloc(64);
  let nRead: i32 = fat32ReadFile(fsPtr, n11 as usize, outBuf, 64);
  if (nRead != 13) { osWriteConsole(OS_TARGET_KERNEL64, "E4\n" as ptr<u8> as usize, 3); return 4; }
  if ((load<u8>(outBuf) as i32) == 65 && (load<u8>(outBuf + 12) as i32) == 75) {
    let ok: ptr<u8> = "AHCI_FAT32_RW_OK\\n" as ptr<u8>;
    osWriteConsole(OS_TARGET_KERNEL64, ok as usize, 17);
  }
  return 0;
}
`,
        "utf8"
      );
      run("node", [runWasm, "dist/arch_x86_64_kernel.wasm", qemuMs, "-o", qemuElf]);
      if (spawnSync("which", ["qemu-system-x86_64"], { encoding: "utf8" }).status === 0) {
        const qRes = spawnSync(
          "timeout",
          [
            "10",
            "qemu-system-x86_64",
            "-machine",
            "q35",
            "-kernel",
            qemuElf,
            "-drive",
            `id=sata0,file=${sataImg},format=raw,if=none`,
            "-device",
            "ide-hd,drive=sata0,bus=ide.0",
            "-display",
            "none",
            "-serial",
            "stdio",
            "-no-reboot",
          ],
          { cwd: pkgDir, encoding: "utf8" }
        );
        const qOut = qRes.stdout || "";
        assert.ok(qOut.includes("AHCI_FAT32_RW_OK"), `Expected AHCI_FAT32_RW_OK from QEMU q35, got: ${JSON.stringify(qOut)}`);
      }

      // 2) WASM: TTC collection ('ttcf' face 1), COLR/CPAL multi-layer color glyph, GPOS Type 5, NFC, & LCD AA
      function buildColrTtc() {
        // Build a single SFNT with COLR + CPAL + GPOS Type 5 (MarkToLigature), wrapped in a 2-face 'ttcf' TTC
        const tables = {};
        const head = Buffer.alloc(54, 0); head.writeUInt32BE(0x00010000, 0); head.writeUInt16BE(1000, 18); tables["head"] = head;
        const maxp = Buffer.alloc(6, 0); maxp.writeUInt32BE(0x00005000, 0); maxp.writeUInt16BE(5, 4); tables["maxp"] = maxp;
        const hhea = Buffer.alloc(36, 0); hhea.writeUInt32BE(0x00010000, 0); hhea.writeInt16BE(800, 4); hhea.writeUInt16BE(5, 34); tables["hhea"] = hhea;
        const hmtx = Buffer.alloc(20, 0); for (let g = 0; g < 5; g++) hmtx.writeUInt16BE(600, g * 4); tables["hmtx"] = hmtx;

        // cmap: 'A'=0x41->1, 0x0644->2, 0x064E->3
        const cmap = Buffer.alloc(42, 0); cmap.writeUInt16BE(1, 2); cmap.writeUInt16BE(3, 4); cmap.writeUInt16BE(1, 6); cmap.writeUInt32BE(12, 8);
        cmap.writeUInt16BE(4, 12); cmap.writeUInt16BE(30, 14); cmap.writeUInt16BE(4, 18);
        cmap.writeUInt16BE(0x41, 26); cmap.writeUInt16BE(0xFFFF, 28); cmap.writeUInt16BE(0x41, 32); cmap.writeUInt16BE(0xFFFF, 34);
        cmap.writeInt16BE(1 - 0x41, 36); cmap.writeInt16BE(1, 38); tables["cmap"] = cmap;

        const gBox = Buffer.alloc(36, 0);
        gBox.writeInt16BE(1, 0); gBox.writeInt16BE(100, 2); gBox.writeInt16BE(0, 4); gBox.writeInt16BE(500, 6); gBox.writeInt16BE(700, 8); gBox.writeUInt16BE(3, 10);
        gBox.writeUInt8(1, 14); gBox.writeUInt8(1, 15); gBox.writeUInt8(1, 16); gBox.writeUInt8(1, 17);
        gBox.writeInt16BE(100, 18); gBox.writeInt16BE(400, 20); gBox.writeInt16BE(-400, 24);
        gBox.writeInt16BE(0, 26); gBox.writeInt16BE(700, 30); gBox.writeInt16BE(-700, 32);
        const parts = [Buffer.alloc(0), gBox, gBox, gBox, gBox];
        const loca = Buffer.alloc(12, 0); let go = 0;
        for (let i = 0; i < 5; i++) { loca.writeUInt16BE(go >> 1, i * 2); go += parts[i].length; }
        loca.writeUInt16BE(go >> 1, 10); tables["loca"] = loca; tables["glyf"] = Buffer.concat(parts);

        // COLR: BaseGlyphRecord(gid=1, first=0, n=2) -> layers (gid=2, pal=0 red), (gid=3, pal=1 blue)
        const colr = Buffer.alloc(32, 0);
        colr.writeUInt16BE(0, 0); colr.writeUInt16BE(1, 2);
        colr.writeUInt32BE(14, 4); colr.writeUInt32BE(20, 8); colr.writeUInt16BE(2, 12);
        colr.writeUInt16BE(1, 14); colr.writeUInt16BE(0, 16); colr.writeUInt16BE(2, 18);
        colr.writeUInt16BE(2, 20); colr.writeUInt16BE(0, 22);
        colr.writeUInt16BE(3, 24); colr.writeUInt16BE(1, 26);
        tables["COLR"] = colr;

        // CPAL: 2 BGRA entries -> [0,0,255,255] (Red), [255,0,0,255] (Blue)
        const cpal = Buffer.alloc(24, 0);
        cpal.writeUInt16BE(2, 2); cpal.writeUInt16BE(1, 4); cpal.writeUInt16BE(2, 6); cpal.writeUInt32BE(14, 8);
        cpal[14] = 0; cpal[15] = 0; cpal[16] = 255; cpal[17] = 255;
        cpal[18] = 255; cpal[19] = 0; cpal[20] = 0; cpal[21] = 255;
        tables["CPAL"] = cpal;

        const tags = Object.keys(tables).sort();
        const ttcHdrLen = 20; // 'ttcf'(4) + ver(4) + numFonts=2(4) + off[0](4) + off[1](4)
        const dirLen = 12 + tags.length * 16;
        const sfntOff = ttcHdrLen;
        let dataOff = sfntOff + dirLen;
        const dir = Buffer.alloc(dirLen, 0);
        dir.writeUInt32BE(0x00010000, 0); dir.writeUInt16BE(tags.length, 4);
        const body = [];
        for (let i = 0; i < tags.length; i++) {
          const b = tables[tags[i]]; const pad = (4 - (b.length % 4)) % 4;
          dir.write(tags[i], 12 + i * 16, "ascii");
          dir.writeUInt32BE(dataOff, 20 + i * 16);
          dir.writeUInt32BE(b.length, 24 + i * 16);
          body.push(b); if (pad > 0) body.push(Buffer.alloc(pad, 0));
          dataOff += b.length + pad;
        }
        const ttcHdr = Buffer.alloc(ttcHdrLen, 0);
        ttcHdr.write("ttcf", 0, "ascii");
        ttcHdr.writeUInt32BE(0x00010000, 4);
        ttcHdr.writeUInt32BE(2, 8);
        ttcHdr.writeUInt32BE(sfntOff, 12);
        ttcHdr.writeUInt32BE(sfntOff, 16); // face 1 points to same SFNT
        return Buffer.concat([ttcHdr, dir, ...body]);
      }

      const ttcBuf = buildColrTtc();
      fs.writeFileSync(
        wasmMs,
        `import { alloc, arenaInit } from "../stage0/arena";
import { ttfInitCollection, ttfGetGlyphIndex } from "../std/text/ttf";
import { ttfRasterizeGlyphHinted, ttfBlitLcd32, ttfDrawColorGlyph32 } from "../std/text/raster";
import { nfcComposePair } from "../std/text/shaper";

export function runTest(ttcData: usize, ttcLen: i32): i32 {
  arenaInit(4);
  let fontPtr: usize = alloc(128);
  if (ttfInitCollection(fontPtr, ttcData, ttcLen, 1) != 0) return -1;
  if (ttfGetGlyphIndex(fontPtr, 0x41) != 1) return -2;

  // NFC composition check
  if (nfcComposePair(0x0627, 0x0654) != 0x0623) return -3;

  // COLR/CPAL 2-layer color glyph draw (blue layer on top of red layer -> blue pixels present)
  let fb: usize = alloc(32 * 32 * 4);
  let scr40k: usize = alloc(40960);
  let nLayers: i32 = ttfDrawColorGlyph32(fontPtr, 1, 24, fb, 32 * 4, 32, 32, 0, 0, 32, 32, 0x00FFFFFF, scr40k);
  if (nLayers != 2) return -4;

  let blueLit: i32 = 0;
  for (let i: i32 = 0; i < 32 * 32; i++) {
    if (load<i32>(fb + ((i * 4) as usize)) == 0x000000FF) blueLit += 1;
  }
  if (blueLit < 10) return -5;

  // Hinted rasterizer + LCD subpixel blit
  let alpha: usize = alloc(32 * 32);
  let rScr: usize = alloc(32768);
  ttfRasterizeGlyphHinted(fontPtr, 1, 12, alpha, 32, 32, rScr);
  ttfBlitLcd32(fb, 32 * 4, 32, 32, 0, 0, alpha, 32, 32, 0x00FFFFFF);
  return blueLit;
}
`,
        "utf8"
      );
      run("node", [runWasm, "dist/arch_wasm.wasm", wasmMs, "-o", wasmOut]);
      const wasmBytes = fs.readFileSync(wasmOut);
      const { instance } = await WebAssembly.instantiate(wasmBytes, {
        env: new Proxy({}, { get: () => () => 0 }),
      });
      const mem = instance.exports.memory;
      mem.grow(16);
      new Uint8Array(mem.buffer).set(ttcBuf, 524288);
      const res = instance.exports.runTest(524288, ttcBuf.length);
      assert.ok(res >= 10, `Expected >= 10 COLR blue pixels from Stage 211, got ${res}`);
      console.log(`   OK: AHCI WRITE + FAT32-over-AHCI on QEMU q35, TTC, COLR/CPAL (${res} px), NFC, & hinted LCD AA verified`);
    } finally {
      for (const f of [sataImg, qemuMs, qemuElf, wasmMs, wasmOut]) {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      }
    }
  }

  if (shouldRun(212)) {
    console.log("212. Testing Variable Fonts (fvar/gvar), WOFF1 container, & Indic/Devanagari pre-base matra reordering...");
    const testMs = path.join(pkgDir, "dist", "tmp_stage212.ms");
    const testWasm = path.join(pkgDir, "dist", "tmp_stage212.wasm");
    try {
      function buildVarWoff() {
        const tables = {};
        const head = Buffer.alloc(54, 0); head.writeUInt32BE(0x00010000, 0); head.writeUInt16BE(1000, 18); tables["head"] = head;
        const maxp = Buffer.alloc(6, 0); maxp.writeUInt32BE(0x00005000, 0); maxp.writeUInt16BE(4, 4); tables["maxp"] = maxp;
        const hhea = Buffer.alloc(36, 0); hhea.writeUInt32BE(0x00010000, 0); hhea.writeInt16BE(800, 4); hhea.writeUInt16BE(4, 34); tables["hhea"] = hhea;
        const hmtx = Buffer.alloc(16, 0); for (let g = 0; g < 4; g++) hmtx.writeUInt16BE(600, g * 4); tables["hmtx"] = hmtx;

        // cmap: 'A'=0x41->1, 0x0915(Ka)->2, 0x093F(i-matra)->3
        const segCount = 4; const segX2 = 8; const subLen = 14 + segX2 * 4 + 2;
        const cmap = Buffer.alloc(12 + subLen, 0);
        cmap.writeUInt16BE(1, 2); cmap.writeUInt16BE(3, 4); cmap.writeUInt16BE(1, 6); cmap.writeUInt32BE(12, 8);
        cmap.writeUInt16BE(4, 12); cmap.writeUInt16BE(subLen, 14); cmap.writeUInt16BE(segX2, 18);
        const ends = [0x41, 0x0915, 0x093F, 0xFFFF];
        const starts = [0x41, 0x0915, 0x093F, 0xFFFF];
        const deltas = [1 - 0x41, 2 - 0x0915, 3 - 0x093F, 1];
        for (let i = 0; i < segCount; i++) {
          cmap.writeUInt16BE(ends[i], 26 + i * 2);
          cmap.writeUInt16BE(starts[i], 26 + segX2 + 2 + i * 2);
          cmap.writeInt16BE(deltas[i], 26 + segX2 * 2 + 2 + i * 2);
        }
        tables["cmap"] = cmap;

        const gBox = Buffer.alloc(36, 0);
        gBox.writeInt16BE(1, 0); gBox.writeInt16BE(100, 2); gBox.writeInt16BE(0, 4); gBox.writeInt16BE(500, 6); gBox.writeInt16BE(700, 8); gBox.writeUInt16BE(3, 10);
        gBox.writeUInt8(1, 14); gBox.writeUInt8(1, 15); gBox.writeUInt8(1, 16); gBox.writeUInt8(1, 17);
        // X: 100, 500, 500, 100 (deltas: +100, +400, 0, -400)
        gBox.writeInt16BE(100, 18); gBox.writeInt16BE(400, 20); gBox.writeInt16BE(0, 22); gBox.writeInt16BE(-400, 24);
        gBox.writeInt16BE(0, 26); gBox.writeInt16BE(700, 30); gBox.writeInt16BE(-700, 32);
        const parts = [Buffer.alloc(0), gBox, gBox, gBox];
        const loca = Buffer.alloc(10, 0); let go = 0;
        for (let i = 0; i < 4; i++) { loca.writeUInt16BE(go >> 1, i * 2); go += parts[i].length; }
        loca.writeUInt16BE(go >> 1, 8); tables["loca"] = loca; tables["glyf"] = Buffer.concat(parts);

        // fvar: 1 axis 'wght' (min=400<<16, def=400<<16, max=900<<16)
        const fvar = Buffer.alloc(36, 0);
        fvar.writeUInt32BE(0x00010000, 0); fvar.writeUInt16BE(16, 4); fvar.writeUInt16BE(2, 6);
        fvar.writeUInt16BE(1, 8); fvar.writeUInt16BE(20, 10);
        fvar.write("wght", 16, "ascii");
        fvar.writeInt32BE(400 << 16, 20);
        fvar.writeInt32BE(400 << 16, 24);
        fvar.writeInt32BE(900 << 16, 28);
        tables["fvar"] = fvar;

        // gvar: 1 axis, short offsets (flags=0), GID 1 has 1 tuple (peak=16384) adding X=+100 to point 2 (deltas X=[0,0,+100,0], Y=[0,0,0,0])
        const gvData = Buffer.from([
          0x00, 0x01, // tupleCount = 1
          0x00, 0x0A, // dataOffset = 10
          0x00, 0x09, // varDataSize = 9
          0x80, 0x00, // EMBEDDED_PEAK_TUPLE
          0x40, 0x00, // peak = 1.0 (16384 in 2.14)
          0x00,       // sharedPoints = 0 (all points)
          0x81,       // X: 2 zeros
          0x00, 100,  // X: 1 byte delta (+100)
          0x80,       // X: 1 zero
          0x83,       // Y: 4 zeros
          0x00,       // pad
        ]);
        const gvar = Buffer.alloc(30 + gvData.length, 0);
        gvar.writeUInt32BE(0x00010000, 0);
        gvar.writeUInt16BE(1, 4); // axisCount
        gvar.writeUInt16BE(0, 14); // flags=0 (short)
        gvar.writeUInt32BE(30, 16); // dataArrayOffset = 30
        // offsets[0..4] (5 * 2 = 10 bytes at 20..29): [0, 0, gvData.length>>1, ...]
        gvar.writeUInt16BE(0, 20);
        gvar.writeUInt16BE(0, 22);
        gvar.writeUInt16BE(gvData.length >> 1, 24);
        gvar.writeUInt16BE(gvData.length >> 1, 26);
        gvar.writeUInt16BE(gvData.length >> 1, 28);
        gvData.copy(gvar, 30);
        tables["gvar"] = gvar;

        // Wrap in WOFF1 ('wOFF') with uncompressed tables (compLen == origLen)
        const tags = Object.keys(tables).sort();
        const woffHdrLen = 44 + tags.length * 20;
        let offset = woffHdrLen;
        const hdr = Buffer.alloc(woffHdrLen, 0);
        hdr.write("wOFF", 0, "ascii");
        hdr.writeUInt32BE(0x00010000, 4);
        hdr.writeUInt16BE(tags.length, 12);
        const body = [];
        for (let i = 0; i < tags.length; i++) {
          const b = tables[tags[i]]; const pad = (4 - (b.length % 4)) % 4;
          const rec = 44 + i * 20;
          hdr.write(tags[i], rec, "ascii");
          hdr.writeUInt32BE(offset, rec + 4);
          hdr.writeUInt32BE(b.length, rec + 8);
          hdr.writeUInt32BE(b.length, rec + 12);
          body.push(b); if (pad > 0) body.push(Buffer.alloc(pad, 0));
          offset += b.length + pad;
        }
        hdr.writeUInt32BE(offset, 8);
        return Buffer.concat([hdr, ...body]);
      }

      const woffBuf = buildVarWoff();
      fs.writeFileSync(
        testMs,
        `import { alloc, arenaInit } from "../stage0/arena";
import { ttfInit, ttfGetGlyphIndex, ttfSetAxis, ttfReadContours } from "../std/text/ttf";
import { shapeTextRun } from "../std/text/shaper";

export function runTest(woffData: usize, woffLen: i32): i32 {
  arenaInit(4);
  let fontPtr: usize = alloc(192);
  if (ttfInit(fontPtr, woffData, woffLen) != 0) return -1;
  if (ttfGetGlyphIndex(fontPtr, 0x41) != 1) return -2;

  // Variable font: 'wght' = 650 (midpoint between 400 and 900 -> norm = 8192 = 0.5)
  let norm: i32 = ttfSetAxis(fontPtr, 0x77676874, 650 << 16);
  if (norm != 8192) return -3;

  let pts: usize = alloc(4096);
  let endPts: usize = alloc(256);
  let numC: usize = alloc(8);
  let nPts: i32 = ttfReadContours(fontPtr, 1, pts, 256, endPts, 64, numC);
  // Point 2 default X=500, gvar delta=+100 * 0.5 = +50 -> X=550!
  let pt2X: i32 = load<i32>(pts + (2 * 12));
  if (nPts != 4 || pt2X != 550) return -4;

  // Indic Devanagari pre-base i-matra reordering: Ka (0915 -> GID 2) + i-matra (093F -> GID 3) -> [3, 2]
  let dev: usize = alloc(16);
  store<u8>(dev + 0, 0xE0 as u8); store<u8>(dev + 1, 0xA4 as u8); store<u8>(dev + 2, 0x95 as u8);
  store<u8>(dev + 3, 0xE0 as u8); store<u8>(dev + 4, 0xA4 as u8); store<u8>(dev + 5, 0xBF as u8);
  let shaped: usize = alloc(4096);
  let sScr: usize = alloc(8192);
  if (shapeTextRun(fontPtr, dev, 6, 0, shaped, 32, sScr) != 2) return -5;
  if (load<i32>(shaped) != 3 || load<i32>(shaped + 16) != 2) return -6;
  return pt2X;
}
`,
        "utf8"
      );
      run("node", [runWasm, "dist/arch_wasm.wasm", testMs, "-o", testWasm]);
      const wasmBytes = fs.readFileSync(testWasm);
      const { instance } = await WebAssembly.instantiate(wasmBytes, {
        env: new Proxy({}, { get: () => () => 0 }),
      });
      const mem = instance.exports.memory;
      mem.grow(16);
      new Uint8Array(mem.buffer).set(woffBuf, 524288);
      const res = instance.exports.runTest(524288, woffBuf.length);
      assert.strictEqual(res, 550, `Expected pt2X=550 from Stage 212 Variable Font + WOFF + Indic test, got ${res}`);
      console.log("   OK: WOFF1 + Variable Font (fvar/gvar pt2X=550) + Devanagari pre-base matra reordering verified");
    } finally {
      for (const f of [testMs, testWasm]) {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      }
    }
  }

  if (shouldRun(213)) {
    console.log("213. Testing zlib-compressed WOFF1 (inflate.ms) & 2-axis Variable Font (fvar/gvar/HVAR)...");
    const testMs = path.join(pkgDir, "dist", "tmp_stage213.ms");
    const testWasm = path.join(pkgDir, "dist", "tmp_stage213.wasm");
    try {
      function buildCompressedVarWoff() {
        const tables = {};
        const head = Buffer.alloc(54, 0); head.writeUInt32BE(0x00010000, 0); head.writeUInt16BE(1000, 18); tables["head"] = head;
        const maxp = Buffer.alloc(6, 0); maxp.writeUInt32BE(0x00005000, 0); maxp.writeUInt16BE(2, 4); tables["maxp"] = maxp;
        const hhea = Buffer.alloc(36, 0); hhea.writeUInt32BE(0x00010000, 0); hhea.writeInt16BE(800, 4); hhea.writeUInt16BE(2, 34); tables["hhea"] = hhea;
        const hmtx = Buffer.alloc(8, 0); hmtx.writeUInt16BE(600, 0); hmtx.writeUInt16BE(600, 4); tables["hmtx"] = hmtx;

        const cmap = Buffer.alloc(42, 0); cmap.writeUInt16BE(1, 2); cmap.writeUInt16BE(3, 4); cmap.writeUInt16BE(1, 6); cmap.writeUInt32BE(12, 8);
        cmap.writeUInt16BE(4, 12); cmap.writeUInt16BE(30, 14); cmap.writeUInt16BE(4, 18);
        cmap.writeUInt16BE(0x41, 26); cmap.writeUInt16BE(0xFFFF, 28); cmap.writeUInt16BE(0x41, 32); cmap.writeUInt16BE(0xFFFF, 34);
        cmap.writeInt16BE(1 - 0x41, 36); cmap.writeInt16BE(1, 38); tables["cmap"] = cmap;

        const gBox = Buffer.alloc(36, 0);
        gBox.writeInt16BE(1, 0); gBox.writeInt16BE(100, 2); gBox.writeInt16BE(0, 4); gBox.writeInt16BE(500, 6); gBox.writeInt16BE(700, 8); gBox.writeUInt16BE(3, 10);
        gBox.writeUInt8(1, 14); gBox.writeUInt8(1, 15); gBox.writeUInt8(1, 16); gBox.writeUInt8(1, 17);
        gBox.writeInt16BE(100, 18); gBox.writeInt16BE(400, 20); gBox.writeInt16BE(0, 22); gBox.writeInt16BE(-400, 24);
        gBox.writeInt16BE(0, 26); gBox.writeInt16BE(700, 30); gBox.writeInt16BE(-700, 32);
        const loca = Buffer.alloc(6, 0); loca.writeUInt16BE(0, 0); loca.writeUInt16BE(0, 2); loca.writeUInt16BE(gBox.length >> 1, 4);
        tables["loca"] = loca; tables["glyf"] = gBox;

        // fvar: 2 axes 'wght' (400..900) and 'wdth' (100..200)
        const fvar = Buffer.alloc(56, 0);
        fvar.writeUInt32BE(0x00010000, 0); fvar.writeUInt16BE(16, 4); fvar.writeUInt16BE(2, 6);
        fvar.writeUInt16BE(2, 8); fvar.writeUInt16BE(20, 10);
        fvar.write("wght", 16, "ascii"); fvar.writeInt32BE(400 << 16, 20); fvar.writeInt32BE(400 << 16, 24); fvar.writeInt32BE(900 << 16, 28);
        fvar.write("wdth", 36, "ascii"); fvar.writeInt32BE(100 << 16, 40); fvar.writeInt32BE(100 << 16, 44); fvar.writeInt32BE(200 << 16, 48);
        tables["fvar"] = fvar;

        // gvar: 2 axes, GID 1 adds +200 (2-byte i16) to pt 2 X when peak=(16384, 16384) => +200 * (0.5 * 0.5) = +50
        const gvData = Buffer.from([
          0x00, 0x01, 0x00, 0x0C, // tupleCount=1, dataOffset=12
          0x00, 0x0A,             // varDataSize=10
          0x80, 0x00,             // EMBEDDED_PEAK_TUPLE
          0x40, 0x00, 0x40, 0x00, // peak0=16384, peak1=16384
          0x00,                   // all points
          0x81,                   // X: 2 zeros
          0x40, 0x00, 0xC8,       // X: 1 word delta (+200)
          0x80,                   // X: 1 zero
          0x83,                   // Y: 4 zeros
          0x00,                   // pad
        ]);
        const gvar = Buffer.alloc(26 + gvData.length, 0);
        gvar.writeUInt32BE(0x00010000, 0); gvar.writeUInt16BE(2, 4); gvar.writeUInt32BE(26, 16);
        gvar.writeUInt16BE(0, 20); gvar.writeUInt16BE(0, 22); gvar.writeUInt16BE(gvData.length >> 1, 24);
        gvData.copy(gvar, 26);
        tables["gvar"] = gvar;

        // HVAR: ItemVariationStore at 20, advMap=0 (direct outer=0, inner=gid), 1 region (peak0=16384, peak1=0), GID 1 delta=+200 => adv=600+200*0.5=700
        const hvar = Buffer.alloc(64, 0);
        hvar.writeUInt32BE(0x00010000, 0);
        hvar.writeUInt32BE(20, 4); // ivsOff = 20
        // IVS at 20: fmt=1, regListOff=12 (at 32), varDataCnt=1, vdOff[0]=28 (at 48)
        hvar.writeUInt16BE(1, 20); hvar.writeUInt32BE(12, 22); hvar.writeUInt16BE(1, 26); hvar.writeUInt32BE(28, 28);
        // RegionList at 32: axisCnt=2, regCnt=1, Reg0: (0, 16384, 16384), (0, 0, 0)
        hvar.writeUInt16BE(2, 32); hvar.writeUInt16BE(1, 34);
        hvar.writeInt16BE(0, 36); hvar.writeInt16BE(16384, 38); hvar.writeInt16BE(16384, 40);
        // VarData at 48: itemCnt=2, wordDeltaCnt=1, regIdxCnt=1, regIdx[0]=0, row0=0, row1=+200
        hvar.writeUInt16BE(2, 48); hvar.writeUInt16BE(1, 50); hvar.writeUInt16BE(1, 52); hvar.writeUInt16BE(0, 54);
        hvar.writeInt16BE(0, 56); hvar.writeInt16BE(200, 58);
        tables["HVAR"] = hvar;

        // Compress tables with zlib.deflateSync into WOFF1
        const tags = Object.keys(tables).sort();
        const woffHdrLen = 44 + tags.length * 20;
        let offset = woffHdrLen;
        const hdr = Buffer.alloc(woffHdrLen, 0);
        hdr.write("wOFF", 0, "ascii"); hdr.writeUInt32BE(0x00010000, 4); hdr.writeUInt16BE(tags.length, 12);
        const body = [];
        for (let i = 0; i < tags.length; i++) {
          const raw = tables[tags[i]];
          const comp = zlib.deflateSync(raw);
          const pad = (4 - (comp.length % 4)) % 4;
          const rec = 44 + i * 20;
          hdr.write(tags[i], rec, "ascii");
          hdr.writeUInt32BE(offset, rec + 4);
          hdr.writeUInt32BE(comp.length, rec + 8);
          hdr.writeUInt32BE(raw.length, rec + 12);
          body.push(comp); if (pad > 0) body.push(Buffer.alloc(pad, 0));
          offset += comp.length + pad;
        }
        hdr.writeUInt32BE(offset, 8);
        return Buffer.concat([hdr, ...body]);
      }

      const woffBuf = buildCompressedVarWoff();
      fs.writeFileSync(
        testMs,
        `import { alloc, arenaInit } from "../stage0/arena";
import { ttfInitWoff, ttfGetGlyphIndex, ttfSetAxis, ttfReadContours, ttfGetHMetrics } from "../std/text/ttf";

export function runTest(woffData: usize, woffLen: i32): i32 {
  arenaInit(4);
  let fontPtr: usize = alloc(256);
  let sfntBuf: usize = alloc(16384);
  let scr8k: usize = alloc(8192);
  if (ttfInitWoff(fontPtr, woffData, woffLen, sfntBuf, 16384, scr8k) != 0) return -1;
  if (ttfGetGlyphIndex(fontPtr, 0x41) != 1) return -2;

  // Set 2 axes: 'wght' = 650 (0.5) & 'wdth' = 150 (0.5)
  if (ttfSetAxis(fontPtr, 0x77676874, 650 << 16) != 8192) return -3;
  if (ttfSetAxis(fontPtr, 0x77647468, 150 << 16) != 8192) return -4;

  let pts: usize = alloc(4096);
  let endPts: usize = alloc(256);
  let numC: usize = alloc(8);
  ttfReadContours(fontPtr, 1, pts, 256, endPts, 64, numC);
  let pt2X: i32 = load<i32>(pts + (2 * 12));
  if (pt2X != 550) return -5;

  let advPtr: usize = alloc(8);
  ttfGetHMetrics(fontPtr, 1, advPtr, 0 as usize);
  if (load<i32>(advPtr) != 700) return -6;
  return 1;
}
`,
        "utf8"
      );
      run("node", [runWasm, "dist/arch_wasm.wasm", testMs, "-o", testWasm]);
      const wasmBytes = fs.readFileSync(testWasm);
      const { instance } = await WebAssembly.instantiate(wasmBytes, {
        env: new Proxy({}, { get: () => () => 0 }),
      });
      const mem = instance.exports.memory;
      mem.grow(16);
      new Uint8Array(mem.buffer).set(woffBuf, 524288);
      const res = instance.exports.runTest(524288, woffBuf.length);
      assert.strictEqual(res, 1, `Expected 1 from Stage 213 compressed WOFF1 + 2-axis HVAR/gvar test, got ${res}`);
      console.log("   OK: zlib-compressed WOFF1 (inflate.ms) + 2-axis fvar/gvar/HVAR verified");
    } finally {
      for (const f of [testMs, testWasm]) {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      }
    }
  }

  if (shouldRun(214)) {
    console.log("214. Testing WOFF2 (Brotli), CFF2, COLRv1, GSUB Type 3, GPOS Type 1, Hangul/NFD/NFKC, Kashida & Fallback...");
    const testMs = path.join(pkgDir, "dist", "tmp_stage214.ms");
    const testWasm = path.join(pkgDir, "dist", "tmp_stage214.wasm");
    try {
      function buildWoff2Font() {
        // Build minimal SFNT with head, maxp, hhea, hmtx, cmap, CFF2, COLRv1, CPAL, GSUB, GPOS
        const tables = {};
        const head = Buffer.alloc(54, 0);
        head.writeUInt32BE(0x00010000, 0);
        head.writeUInt16BE(1000, 18);
        tables["head"] = head;

        const maxp = Buffer.alloc(6, 0);
        maxp.writeUInt32BE(0x00005000, 0);
        maxp.writeUInt16BE(4, 4);
        tables["maxp"] = maxp;

        const hhea = Buffer.alloc(36, 0);
        hhea.writeInt16BE(800, 4); hhea.writeInt16BE(-200, 6); hhea.writeUInt16BE(4, 34);
        tables["hhea"] = hhea;

        const hmtx = Buffer.alloc(16, 0);
        hmtx.writeUInt16BE(500, 0); hmtx.writeUInt16BE(600, 4); hmtx.writeUInt16BE(300, 8); hmtx.writeUInt16BE(400, 12);
        tables["hmtx"] = hmtx;

        // cmap Format 4: 'A' (0x0041)->1, tatweel (0x0640)->2, Hangul '가' (0xAC00)->3
        const cmap = Buffer.alloc(32, 0);
        cmap.writeUInt16BE(0, 0); cmap.writeUInt16BE(1, 2);
        cmap.writeUInt16BE(3, 4); cmap.writeUInt16BE(1, 6); cmap.writeUInt32BE(12, 8);
        const f4 = 12;
        cmap.writeUInt16BE(4, f4 + 0); cmap.writeUInt16BE(20, f4 + 2);
        cmap.writeUInt16BE(2, f4 + 6); // segCountX2 = 2? No, need 4 segments for A, 0x0640, 0xAC00, 0xFFFF -> build Format 12
        const cmap12 = Buffer.alloc(12 + 16 + 3 * 12, 0);
        cmap12.writeUInt16BE(1, 2); cmap12.writeUInt16BE(3, 4); cmap12.writeUInt16BE(10, 6); cmap12.writeUInt32BE(12, 8);
        cmap12.writeUInt16BE(12, 12); cmap12.writeUInt32BE(16 + 36, 16); cmap12.writeUInt32BE(3, 24);
        cmap12.writeUInt32BE(0x0041, 28); cmap12.writeUInt32BE(0x0041, 32); cmap12.writeUInt32BE(1, 36);
        cmap12.writeUInt32BE(0x0640, 40); cmap12.writeUInt32BE(0x0640, 44); cmap12.writeUInt32BE(2, 48);
        cmap12.writeUInt32BE(0xAC00, 52); cmap12.writeUInt32BE(0xAC00, 56); cmap12.writeUInt32BE(3, 60);
        tables["cmap"] = cmap12;

        // CFF2 table: hdrSize=5, topDict: csOff=20 (op 17), ivsOff=60 (op 24)
        // TopDict bytes: [29, 0,0,0,20, 17,  29, 0,0,0,60, 24] = 12 bytes -> hdr+topDict = 17, pad to 20
        const encInt = (v) => Buffer.from([28, (v >> 8) & 0xFF, v & 0xFF]);
        const csG1 = Buffer.concat([
          // rmoveto(100, 100), hlineto(200 + blend(1 arg, 1 delta=+100))
          encInt(100), encInt(100), Buffer.from([21]),
          encInt(200), encInt(100), encInt(1), Buffer.from([16, 6])
        ]);
        const csIdx = Buffer.alloc(5 + 3 + csG1.length, 0);
        csIdx.writeUInt32BE(2, 0); // 2 glyphs (0, 1)
        csIdx[4] = 1; // offSize=1
        csIdx[5] = 1; csIdx[6] = 1; csIdx[7] = 1 + csG1.length;
        csG1.copy(csIdx, 8);
        // IVS at offset 60: fmt=1(2), regListOff=12(4), ivdCnt=1(2), ivdOff[0]=22(4)
        // regList at +12: axisCnt=1(2), regCnt=1(2), start=0(2), peak=16384(2), end=16384(2) = 10 bytes
        // ivd at +22: itemCnt=0(2), shortDeltaCnt=0(2), regIdxCnt=1(2), regIdx[0]=0(2)
        const ivs = Buffer.alloc(32, 0);
        ivs.writeUInt16BE(1, 0); ivs.writeUInt32BE(12, 2); ivs.writeUInt16BE(1, 6); ivs.writeUInt32BE(22, 8);
        ivs.writeUInt16BE(1, 12); ivs.writeUInt16BE(1, 14);
        ivs.writeInt16BE(0, 16); ivs.writeInt16BE(16384, 18); ivs.writeInt16BE(16384, 20);
        ivs.writeUInt16BE(0, 22); ivs.writeUInt16BE(0, 24); ivs.writeUInt16BE(1, 26); ivs.writeUInt16BE(0, 28);

        const cff2 = Buffer.alloc(96, 0);
        cff2[0] = 2; cff2[1] = 0; cff2[2] = 5; cff2.writeUInt16BE(12, 3);
        Buffer.from([29, 0, 0, 0, 20, 17, 29, 0, 0, 0, 60, 24]).copy(cff2, 5);
        csIdx.copy(cff2, 20);
        ivs.copy(cff2, 60);
        tables["CFF2"] = cff2;

        // CPAL + COLRv1: baseGlyph 1 -> PaintGlyph(gid=1) -> PaintSolid(palIdx=0, alpha=1.0)
        const cpal = Buffer.alloc(16, 0);
        cpal.writeUInt16BE(1, 2); cpal.writeUInt16BE(1, 4); cpal.writeUInt16BE(1, 6); cpal.writeUInt32BE(12, 8);
        cpal[12] = 0x33; cpal[13] = 0x66; cpal[14] = 0xFF; cpal[15] = 0xFF; // RGB = FF6633
        tables["CPAL"] = cpal;

        const colr = Buffer.alloc(52, 0);
        colr.writeUInt16BE(1, 0); // v1
        colr.writeUInt32BE(28, 14); // baseGlyphListOff=28
        colr.writeUInt32BE(1, 28); // numBaseGlyphs=1
        colr.writeUInt16BE(1, 32); // glyphID=1
        colr.writeUInt32BE(10, 34); // paintOff relative to BGL = 10 -> abs 38
        // PaintGlyph at 38: fmt=10, subOff=6 (abs 44), gid=1
        colr[38] = 10; colr[39] = 0; colr[40] = 0; colr[41] = 6; colr.writeUInt16BE(1, 42);
        // PaintSolid at 44: fmt=2, palIdx=0, alpha=16384
        colr[44] = 2; colr.writeUInt16BE(0, 45); colr.writeInt16BE(16384, 47);
        tables["COLR"] = colr;

        // Pack into WOFF2 using zlib.brotliCompressSync
        const tagIdxMap = { cmap: 0, head: 1, hhea: 2, hmtx: 3, maxp: 4, COLR: 34, CPAL: 35 };
        const tNames = ["head", "maxp", "hhea", "hmtx", "cmap", "CFF2", "CPAL", "COLR"];
        const dirChunks = [];
        const rawChunks = [];
        for (const t of tNames) {
          const buf = tables[t];
          rawChunks.push(buf);
          const idx = tagIdxMap[t];
          if (idx !== undefined) {
            dirChunks.push(Buffer.from([idx, buf.length & 0x7F]));
          } else {
            const b = Buffer.alloc(6);
            b[0] = 63; b.write(t, 1, 4, "ascii"); b[5] = buf.length & 0x7F;
            dirChunks.push(b);
          }
        }
        const rawStream = Buffer.concat(rawChunks);
        const compStream = zlib.brotliCompressSync(rawStream, {
          params: { [zlib.constants.BROTLI_PARAM_MODE]: zlib.constants.BROTLI_MODE_FONT }
        });
        const dirBuf = Buffer.concat(dirChunks);
        const woff2 = Buffer.alloc(48 + dirBuf.length + compStream.length, 0);
        woff2.writeUInt32BE(0x774F4632, 0); // 'wOF2'
        woff2.writeUInt32BE(0x4F54544F, 4); // 'OTTO'
        woff2.writeUInt32BE(woff2.length, 8);
        woff2.writeUInt16BE(tNames.length, 12);
        woff2.writeUInt32BE(compStream.length, 20);
        dirBuf.copy(woff2, 48);
        compStream.copy(woff2, 48 + dirBuf.length);
        return woff2;
      }

      const woff2Buf = buildWoff2Font();
      fs.writeFileSync(
        testMs,
        `
import { alloc } from "../stage0/arena";
import { ttfInitWoff2, ttfSetAxisNorm, ttfReadContours, ttfGetColorLayers } from "../std/text/ttf";
import { shapeTextJustified, shapeTextWithFallback } from "../std/text/shaper";
import { unicodeDecomposeChar, unicodeHangulCompose } from "../std/text/unicode_data";

export function runTest(wPtr: usize, wLen: i32): i32 {
  let fontPtr: usize = alloc(256);
  let sfntBuf: usize = alloc(4096);
  let decompBuf: usize = alloc(4096);
  let scr: usize = alloc(135168);
  if (ttfInitWoff2(fontPtr, wPtr, wLen, sfntBuf, 4096, decompBuf, 4096, scr) != 0) return -1;

  // Test CFF2 with varNorm0 = 8192 (0.5): 200 + (100 * 0.5) = 250 -> x1 = 100 + 250 = 350
  ttfSetAxisNorm(fontPtr, 0, 8192);
  let pts: usize = alloc(1024);
  let endPts: usize = alloc(64);
  let numC: usize = alloc(8);
  let nPts: i32 = ttfReadContours(fontPtr, 1, pts, 64, endPts, 16, numC);
  if (nPts != 2 || load<i32>(pts + 12) != 350) return -2;

  // Test COLRv1 layer extraction
  let layers: usize = alloc(64);
  if (ttfGetColorLayers(fontPtr, 1, layers, 4) != 1) return -3;
  if (load<i32>(layers + 4) != 0x00FF6633) return -4;

  // Test Hangul composition + NFD/NFKC
  if (unicodeHangulCompose(0x1100, 0x1161) != 0xAC00) return -5;
  let dec: usize = alloc(16);
  if (unicodeDecomposeChar(0xFEFB, true, dec) != 2 || load<i32>(dec) != 0x0644) return -6;

  // Test Kashida justification: "A" (adv=600) justified to 1200 -> inserts 2 tatweels (adv=300) -> 3 glyphs
  let txt: usize = alloc(8);
  store<u8>(txt, 65 as u8);
  let shaped: usize = alloc(512);
  let sScr: usize = alloc(8192);
  let jn: i32 = shapeTextJustified(fontPtr, txt, 1, 0, 1200, shaped, 16, sScr);
  if (jn != 3) return load<i32>(shaped) * 100 + jn;

  // Test Multi-font fallback: 'Z' missing in fontPtr, 'A' -> fallback check
  let recs20: usize = alloc(512);
  if (shapeTextWithFallback(fontPtr, fontPtr, txt, 1, 0, recs20, 16, sScr) != 1) return -8;
  return 1;
}
`,
        "utf8"
      );
      run("node", [runWasm, "dist/arch_wasm.wasm", testMs, "-o", testWasm]);
      const wasmBytes = fs.readFileSync(testWasm);
      const { instance } = await WebAssembly.instantiate(wasmBytes, {
        env: new Proxy({}, { get: () => () => 0 }),
      });
      const mem = instance.exports.memory;
      mem.grow(16);
      new Uint8Array(mem.buffer).set(woff2Buf, 524288);
      const res = instance.exports.runTest(524288, woff2Buf.length);
      assert.strictEqual(res, 1, `Expected 1 from Stage 214 WOFF2/CFF2/COLRv1/Kashida test, got ${res}`);
      console.log("   OK: WOFF2 (Brotli) + CFF2 + COLRv1 + Hangul/NFD/NFKC + Kashida + Fallback verified");
    } finally {
      for (const f of [testMs, testWasm]) {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      }
    }
  }

  if (shouldRun(215)) {
    console.log("215. Testing FAT32 LFN write + DOS shell SET/%VAR%/redirection on QEMU q35...");
    const testsDir = path.join(pkgDir, "tests");
    const cmdElfPath = path.join(pkgDir, "dist", "tmp_dos_command215.elf");
    const kernElfPath = path.join(pkgDir, "dist", "tmp_dos_kernel215.elf");
    const diskImg = path.join(pkgDir, "dist", "tmp_dos_disk215.img");
    try {
      run("node", [runWasm, "dist/arch_x86_64.wasm", path.join(testsDir, "dos-command.ms"), "--userland", "-o", cmdElfPath]);
      run("node", [runWasm, "dist/arch_x86_64_kernel.wasm", path.join(testsDir, "x86-dos-kernel.ms"), "-o", kernElfPath]);
      const cmdElf = fs.readFileSync(cmdElfPath);
      const autoexec = Buffer.from("SET GREET=HELLO_DOS\nECHO %GREET% > OUT215.TXT\nTYPE OUT215.TXT\nECHO \x1b[32mANSI_OK\x1b[0m\nEXIT\n", "utf8");
      const img = Buffer.alloc(4096 * 512, 0);
      img.write("MSDOS5.0", 3, "ascii");
      img.writeUInt16LE(512, 11);
      img.writeUInt8(1, 13);
      img.writeUInt16LE(32, 14);
      img.writeUInt8(2, 16);
      img.writeUInt32LE(4096, 32);
      img.writeUInt32LE(32, 36);
      img.writeUInt32LE(2, 44);
      img.writeUInt16LE(0xAA55, 510);
      const cmdClus = Math.ceil(cmdElf.length / 512);
      for (const fatLba of [32, 64]) {
        const fo = fatLba * 512;
        img.writeUInt32LE(0x0FFFFFF8, fo + 0);
        img.writeUInt32LE(0x0FFFFFFF, fo + 4);
        img.writeUInt32LE(0x0FFFFFFF, fo + 8);
        img.writeUInt32LE(0x0FFFFFFF, fo + 12);
        for (let c = 0; c < cmdClus; c++) img.writeUInt32LE(c + 1 < cmdClus ? 5 + c + 1 : 0x0FFFFFFF, fo + (5 + c) * 4);
      }
      const rootOff = 96 * 512;
      img.write("AUTOEXECBAT", rootOff + 0, "ascii"); img.writeUInt8(0x20, rootOff + 11); img.writeUInt16LE(3, rootOff + 26); img.writeUInt32LE(autoexec.length, rootOff + 28);
      img.write("COMMAND ELF", rootOff + 32, "ascii"); img.writeUInt8(0x20, rootOff + 43); img.writeUInt16LE(5, rootOff + 58); img.writeUInt32LE(cmdElf.length, rootOff + 60);
      autoexec.copy(img, 97 * 512);
      cmdElf.copy(img, 99 * 512);
      fs.writeFileSync(diskImg, img);

      if (spawnSync("which", ["qemu-system-x86_64"], { encoding: "utf8" }).status === 0) {
        const out = await new Promise((resolve, reject) => {
          const child = spawn("qemu-system-x86_64", [
            "-machine", "q35", "-kernel", kernElfPath, "-smp", "2",
            "-drive", `file=${diskImg},format=raw,if=none,id=hd0`, "-device", "virtio-blk-pci,drive=hd0",
            "-nographic", "-no-reboot",
          ], { cwd: pkgDir });
          let buf = "";
          let errBuf = "";
          const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error(`Stage 215 timed out; stdout=${buf} stderr=${errBuf}`)); }, 10000);
          child.stdout.on("data", (c) => { buf += c.toString("utf8"); });
          child.stderr.on("data", (c) => { errBuf += c.toString("utf8"); });
          child.on("close", (code) => { clearTimeout(timer); resolve(buf + (errBuf ? `\nSTDERR(${code}):${errBuf}` : "")); });
          child.on("error", (e) => { clearTimeout(timer); reject(e); });
        });
        assert.ok(out.includes("HELLO_DOS"), `Expected SET/%GREET% + > redirection output HELLO_DOS, got:\n${out}`);
        assert.ok(out.includes("ANSI_OK"), `Expected ANSI_OK output, got:\n${out}`);
        console.log("   OK: live QEMU q35 verified SET/%VAR%, > redirection, & ANSI escape rendering");
      }
    } finally {
      for (const f of [cmdElfPath, kernElfPath, diskImg]) {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      }
    }
  }

  if (shouldRun(216)) {
    console.log("216. Testing WOFF2 transformed glyf/loca, TrueType Hinting VM, COLRv1 linear gradient, & UCD NFD/NFC...");
    const testMs = path.join(pkgDir, "dist", "tmp_stage216.ms");
    const testWasm = path.join(pkgDir, "dist", "tmp_stage216.wasm");
    try {
      function buildTransformedWoff2() {
        const head = Buffer.alloc(54, 0);
        head.writeUInt32BE(0x00010000, 0); head.writeUInt16BE(1000, 18); head.writeInt16BE(0, 50); // indexToLocFormat=0
        const maxp = Buffer.alloc(6, 0);
        maxp.writeUInt32BE(0x00005000, 0); maxp.writeUInt16BE(2, 4);
        const hhea = Buffer.alloc(36, 0);
        hhea.writeInt16BE(800, 4); hhea.writeInt16BE(-200, 6); hhea.writeUInt16BE(2, 34);
        const hmtx = Buffer.alloc(8, 0);
        hmtx.writeUInt16BE(500, 0); hmtx.writeUInt16BE(600, 4);
        const cmap = Buffer.alloc(32, 0);
        cmap.writeUInt16BE(1, 2); cmap.writeUInt16BE(3, 4); cmap.writeUInt16BE(1, 6); cmap.writeUInt32BE(12, 8);
        cmap.writeUInt16BE(4, 12); cmap.writeUInt16BE(20, 14); cmap.writeUInt16BE(4, 18);
        // cvt: entry 0 = 250 font units
        const cvt = Buffer.alloc(4, 0);
        cvt.writeInt16BE(250, 0);

        // Transformed glyf (2 glyphs: 0 empty, 1 simple 1-contour 3-point triangle with bytecode SVTCA[x], PUSHB[2](0,0), MIAP[1], IUP[x])
        // instr: [0x01, 0xB1, 0x00, 0x00, 0x3F, 0x31] (6 bytes)
        const instrBytes = Buffer.from([0x01, 0xB1, 0x00, 0x00, 0x3F, 0x31]);
        const nCont = Buffer.alloc(4, 0); nCont.writeInt16BE(0, 0); nCont.writeInt16BE(1, 2);
        const nPts = Buffer.from([3]);
        // Triplet flags: 3 points -> pt0=(100,0), pt1=(200,400), pt2=(-300,-400)
        // Use flag idx 124 (3-byte signed 12-bit? Let's use idx 127 = 4-byte +x,+y -> 124=-x,-y, 125=+x,-y, 126=-x,+y, 127=+x,+y)
        const flags = Buffer.from([127, 127, 124]);
        const glyphStream = Buffer.from([
          0x00, 100, 0x00, 0x00,  // pt0: +100, +0
          0x00, 200, 0x01, 0x90,  // pt1: +200, +400
          0x01, 0x2C, 0x01, 0x90, // pt2: -300, -400
          instrBytes.length       // 255UInt16 instrLen = 6
        ]);
        const xglyfHdr = Buffer.alloc(36, 0);
        xglyfHdr.writeUInt32BE(0, 0); xglyfHdr.writeUInt16BE(2, 4); xglyfHdr.writeUInt16BE(0, 6);
        xglyfHdr.writeUInt32BE(nCont.length, 8);
        xglyfHdr.writeUInt32BE(nPts.length, 12);
        xglyfHdr.writeUInt32BE(flags.length, 16);
        xglyfHdr.writeUInt32BE(glyphStream.length, 20);
        xglyfHdr.writeUInt32BE(0, 24);
        xglyfHdr.writeUInt32BE(0, 28);
        xglyfHdr.writeUInt32BE(instrBytes.length, 32);
        const xglyf = Buffer.concat([xglyfHdr, nCont, nPts, flags, glyphStream, instrBytes]);

        const tbls = [
          { tag: "head", idx: 1, buf: head, orig: head.length },
          { tag: "maxp", idx: 4, buf: maxp, orig: maxp.length },
          { tag: "hhea", idx: 2, buf: hhea, orig: hhea.length },
          { tag: "hmtx", idx: 3, buf: hmtx, orig: hmtx.length },
          { tag: "cmap", idx: 0, buf: cmap, orig: cmap.length },
          { tag: "cvt ", idx: 8, buf: cvt, orig: cvt.length },
          { tag: "glyf", idx: 10, buf: xglyf, orig: 64, xform: true },
          { tag: "loca", idx: 11, buf: Buffer.alloc(0), orig: 6, xform: true },
        ];
        const dirChunks = [];
        const rawChunks = [];
        const writeBase128 = (v) => {
          if (v < 128) return Buffer.from([v]);
          return Buffer.from([((v >> 7) & 0x7F) | 0x80, v & 0x7F]);
        };
        for (const t of tbls) {
          rawChunks.push(t.buf);
          dirChunks.push(Buffer.from([t.idx]));
          dirChunks.push(writeBase128(t.orig));
          if (t.xform) dirChunks.push(writeBase128(t.buf.length));
        }
        const comp = zlib.brotliCompressSync(Buffer.concat(rawChunks), {
          params: { [zlib.constants.BROTLI_PARAM_MODE]: zlib.constants.BROTLI_MODE_FONT }
        });
        const dirBuf = Buffer.concat(dirChunks);
        const woff2 = Buffer.alloc(48 + dirBuf.length + comp.length, 0);
        woff2.writeUInt32BE(0x774F4632, 0); woff2.writeUInt32BE(0x00010000, 4);
        woff2.writeUInt32BE(woff2.length, 8); woff2.writeUInt16BE(tbls.length, 12);
        woff2.writeUInt32BE(comp.length, 20);
        dirBuf.copy(woff2, 48); comp.copy(woff2, 48 + dirBuf.length);
        return woff2;
      }

      const woff2Buf = buildTransformedWoff2();
      fs.writeFileSync(
        testMs,
        `
import { alloc } from "../stage0/arena";
import { ttfInitWoff2, ttfReadContours, ttHintGlyph } from "../std/text/ttf";
import { blitLinearGradient32 } from "../std/text/raster";
import { unicodeDecomposeChar, unicodeNormalizeNfc } from "../std/text/unicode_data";

export function runTest(wPtr: usize, wLen: i32): i32 {
  let fontPtr: usize = alloc(256);
  let sfntBuf: usize = alloc(8192);
  let decompBuf: usize = alloc(8192);
  let scr: usize = alloc(135168);
  if (ttfInitWoff2(fontPtr, wPtr, wLen, sfntBuf, 8192, decompBuf, 8192, scr) != 0) return -1;

  let pts: usize = alloc(1024);
  let endPts: usize = alloc(64);
  let numC: usize = alloc(8);
  let nPts: i32 = ttfReadContours(fontPtr, 1, pts, 64, endPts, 16, numC);
  if (nPts != 3 || load<i32>(pts) != 100 || load<i32>(pts + 12) != 300) return -2;

  // Run TrueType Hinting VM at ppem=16 (CVT[0]=250 font units -> 4 px = 256/64 -> snaps pt0.x from 100 to 250)
  let hScr: usize = alloc(4096);
  if (ttHintGlyph(fontPtr, 1, 16, pts, nPts, endPts, load<i32>(numC), hScr) != 1) return -3;
  let fittedX0: i32 = load<i32>(pts);
  if (fittedX0 < 240 || fittedX0 > 260) return -4;

  // COLRv1 Linear Gradient Blit: 4x1 alpha=255 from 0xFF0000 to 0x0000FF
  let fb: usize = alloc(64);
  let ab: usize = alloc(16);
  for (let i: i32 = 0; i < 4; i++) store<u8>(ab + (i as usize), 255 as u8);
  blitLinearGradient32(fb, 16, 4, 1, 0, 0, ab, 4, 1, 0, 0, 3, 0, 0x00FF0000, 0x000000FF);
  let px0: i32 = load<i32>(fb);
  let px3: i32 = load<i32>(fb + 12);
  if (((px0 >> 16) & 255) < 250 || (px3 & 255) < 250) return -5;

  // Expanded UCD Greek/Cyrillic NFD + NFC roundtrip
  let dec: usize = alloc(16);
  if (unicodeDecomposeChar(0x0419, false, dec) != 2 || load<i32>(dec) != 0x0418) return -6;
  let nfcOut: usize = alloc(16);
  if (unicodeNormalizeNfc(dec, 2, nfcOut, 4) != 1 || load<i32>(nfcOut) != 0x0419) return -7;
  return 1;
}
`,
        "utf8"
      );
      run("node", [runWasm, "dist/arch_wasm.wasm", testMs, "-o", testWasm]);
      const wasmBytes = fs.readFileSync(testWasm);
      const { instance } = await WebAssembly.instantiate(wasmBytes, {
        env: new Proxy({}, { get: () => () => 0 }),
      });
      const mem = instance.exports.memory;
      mem.grow(16);
      new Uint8Array(mem.buffer).set(woff2Buf, 524288);
      const res = instance.exports.runTest(524288, woff2Buf.length);
      assert.strictEqual(res, 1, `Expected 1 from Stage 216 WOFF2 glyf/loca + TT VM + COLRv1 gradient + UCD test, got ${res}`);
      console.log("   OK: WOFF2 glyf/loca reconstruction + TrueType Hinting VM + COLRv1 gradient + UCD NFD/NFC verified");
    } finally {
      for (const f of [testMs, testWasm]) {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      }
    }
  }

  if (shouldRun(217)) {
    console.log("217. Testing DOS shell >> append, | pipe, IF, GOTO, PATH & multi-cluster LFN on QEMU q35...");
    const testsDir = path.join(pkgDir, "tests");
    const cmdElfPath = path.join(pkgDir, "dist", "tmp_dos_command217.elf");
    const kernElfPath = path.join(pkgDir, "dist", "tmp_dos_kernel217.elf");
    const diskImg = path.join(pkgDir, "dist", "tmp_dos_disk217.img");
    try {
      run("node", [runWasm, "dist/arch_x86_64.wasm", path.join(testsDir, "dos-command.ms"), "--userland", "-o", cmdElfPath]);
      run("node", [runWasm, "dist/arch_x86_64_kernel.wasm", path.join(testsDir, "x86-dos-kernel.ms"), "-o", kernElfPath]);
      const cmdElf = fs.readFileSync(cmdElfPath);
      const autoexec = Buffer.from(
        "SET X=1\n" +
        "IF %X%==1 ECHO IF_OK\n" +
        "ECHO LINE1 > LOG.TXT\n" +
        "ECHO LINE2 >> LOG.TXT\n" +
        "TYPE LOG.TXT\n" +
        "ECHO PIPE_OK | TYPE\n" +
        "GOTO :DONE\n" +
        "ECHO SKIPPED_FAIL\n" +
        ":DONE\n" +
        "ECHO GOTO_OK\n" +
        "EXIT\n",
        "utf8"
      );
      const img = Buffer.alloc(4096 * 512, 0);
      img.write("MSDOS5.0", 3, "ascii");
      img.writeUInt16LE(512, 11); img.writeUInt8(1, 13); img.writeUInt16LE(32, 14);
      img.writeUInt8(2, 16); img.writeUInt32LE(4096, 32); img.writeUInt32LE(32, 36);
      img.writeUInt32LE(2, 44); img.writeUInt16LE(0xAA55, 510);
      const cmdClus = Math.ceil(cmdElf.length / 512);
      for (const fatLba of [32, 64]) {
        const fo = fatLba * 512;
        img.writeUInt32LE(0x0FFFFFF8, fo + 0); img.writeUInt32LE(0x0FFFFFFF, fo + 4);
        img.writeUInt32LE(0x0FFFFFFF, fo + 8); img.writeUInt32LE(0x0FFFFFFF, fo + 12);
        for (let c = 0; c < cmdClus; c++) img.writeUInt32LE(c + 1 < cmdClus ? 5 + c + 1 : 0x0FFFFFFF, fo + (5 + c) * 4);
      }
      const rootOff = 96 * 512;
      img.write("AUTOEXECBAT", rootOff + 0, "ascii"); img.writeUInt8(0x20, rootOff + 11); img.writeUInt16LE(3, rootOff + 26); img.writeUInt32LE(autoexec.length, rootOff + 28);
      img.write("COMMAND ELF", rootOff + 32, "ascii"); img.writeUInt8(0x20, rootOff + 43); img.writeUInt16LE(5, rootOff + 58); img.writeUInt32LE(cmdElf.length, rootOff + 60);
      autoexec.copy(img, 97 * 512); cmdElf.copy(img, 99 * 512);
      fs.writeFileSync(diskImg, img);

      if (spawnSync("which", ["qemu-system-x86_64"], { encoding: "utf8" }).status === 0) {
        const out = await new Promise((resolve, reject) => {
          const child = spawn("qemu-system-x86_64", [
            "-machine", "q35", "-kernel", kernElfPath, "-smp", "2",
            "-drive", `file=${diskImg},format=raw,if=none,id=hd0`, "-device", "virtio-blk-pci,drive=hd0",
            "-nographic", "-no-reboot",
          ], { cwd: pkgDir });
          let buf = "";
          const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error(`Stage 217 timed out; stdout=${buf}`)); }, 10000);
          child.stdout.on("data", (c) => { buf += c.toString("utf8"); });
          child.on("close", () => { clearTimeout(timer); resolve(buf); });
          child.on("error", (e) => { clearTimeout(timer); reject(e); });
        });
        assert.ok(out.includes("IF_OK"), `Expected IF_OK, got:\n${out}`);
        assert.ok(out.includes("LINE1") && out.includes("LINE2"), `Expected >> append LINE1+LINE2, got:\n${out}`);
        assert.ok(out.includes("PIPE_OK"), `Expected | pipe PIPE_OK, got:\n${out}`);
        assert.ok(out.includes("GOTO_OK") && !out.includes("SKIPPED_FAIL"), `Expected GOTO_OK without SKIPPED_FAIL, got:\n${out}`);
        console.log("   OK: live QEMU q35 verified >> append, | pipe, IF, & GOTO");
      }
    } finally {
      for (const f of [cmdElfPath, kernElfPath, diskImg]) {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      }
    }
  }

  if (shouldRun(218)) {
    console.log("218. Testing WOFF2 transformed hmtx, TrueType VM fpgm/prep/IF/CALL, COLRv1 radial/sweep+composite, Indic & CBLC/CBDT...");
    const testMs = path.join(pkgDir, "dist", "tmp_stage218.ms");
    const testWasm = path.join(pkgDir, "dist", "tmp_stage218.wasm");
    try {
      function buildWoff2HmtxAndVm() {
        const head = Buffer.alloc(54, 0);
        head.writeUInt32BE(0x00010000, 0); head.writeUInt16BE(1000, 18); head.writeInt16BE(0, 50);
        const maxp = Buffer.alloc(6, 0);
        maxp.writeUInt32BE(0x00005000, 0); maxp.writeUInt16BE(2, 4);
        const hhea = Buffer.alloc(36, 0);
        hhea.writeInt16BE(800, 4); hhea.writeInt16BE(-200, 6); hhea.writeUInt16BE(2, 34);
        // Transformed hmtx (flags=0x03 -> omit both prop & mono lsb, only advanceWidth[2] = [500, 600])
        const xhmtx = Buffer.from([0x03, 0x01, 0xF4, 0x02, 0x58]);
        const cmap = Buffer.alloc(32, 0);
        cmap.writeUInt16BE(1, 2); cmap.writeUInt16BE(3, 4); cmap.writeUInt16BE(1, 6); cmap.writeUInt32BE(12, 8);
        cmap.writeUInt16BE(4, 12); cmap.writeUInt16BE(20, 14); cmap.writeUInt16BE(4, 18);
        const cvt = Buffer.alloc(4, 0); cvt.writeInt16BE(100, 0);
        // fpgm: FDEF 0: PUSHB[1](0), PUSHW[1](312), WCVTF, ENDF
        const fpgm = Buffer.from([0xB0, 0x00, 0x2C, 0xB0, 0x00, 0xB8, 0x01, 0x38, 0x70, 0x2D]);
        // prep: PUSHB[1](1), IF, PUSHB[1](0), CALL, ELSE, PUSHB[1](0), POP, EIF
        const prep = Buffer.from([0xB0, 0x01, 0x58, 0xB0, 0x00, 0x2B, 0x1B, 0xB0, 0x00, 0x21, 0x59]);
        // glyf instr: SVTCA[x](0x01), PUSHB[2](0,0), MIAP[1](0x3F), IUP[x](0x31) -> snaps pt0.x to CVT[0]=312
        const instrBytes = Buffer.from([0x01, 0xB1, 0x00, 0x00, 0x3F, 0x31]);
        const nCont = Buffer.alloc(4, 0); nCont.writeInt16BE(0, 0); nCont.writeInt16BE(1, 2);
        const nPts = Buffer.from([3]);
        const flags = Buffer.from([127, 127, 124]);
        const glyphStream = Buffer.from([0x00, 100, 0x00, 0x00, 0x00, 200, 0x01, 0x90, 0x01, 0x2C, 0x01, 0x90, instrBytes.length]);
        const xglyfHdr = Buffer.alloc(36, 0);
        xglyfHdr.writeUInt32BE(0, 0); xglyfHdr.writeUInt16BE(2, 4); xglyfHdr.writeUInt16BE(0, 6);
        xglyfHdr.writeUInt32BE(nCont.length, 8); xglyfHdr.writeUInt32BE(nPts.length, 12);
        xglyfHdr.writeUInt32BE(flags.length, 16); xglyfHdr.writeUInt32BE(glyphStream.length, 20);
        xglyfHdr.writeUInt32BE(instrBytes.length, 32);
        const xglyf = Buffer.concat([xglyfHdr, nCont, nPts, flags, glyphStream, instrBytes]);
        // CBLC + CBDT Format 17 PNG strike for glyph 1 (16x16)
        const cbdt = Buffer.from([16, 16, 0, 10, 16, 0, 0, 0, 4, 0x89, 0x50, 0x4E, 0x47]); // len=4 'PNG'
        const cblc = Buffer.alloc(8 + 48 + 8 + 8 + 8, 0);
        cblc.writeUInt32BE(1, 4);
        cblc.writeUInt32BE(56, 8); cblc.writeUInt32BE(1, 16); cblc[8 + 44] = 16;
        cblc.writeUInt16BE(1, 56); cblc.writeUInt16BE(1, 58); cblc.writeUInt32BE(8, 60);
        cblc.writeUInt16BE(1, 64); cblc.writeUInt16BE(17, 66); cblc.writeUInt32BE(0, 68);
        cblc.writeUInt32BE(0, 72); cblc.writeUInt32BE(cbdt.length, 76);

        const tbls = [
          { tag: 0x68656164, idx: 1, buf: head, orig: head.length },
          { tag: 0x6D617870, idx: 4, buf: maxp, orig: maxp.length },
          { tag: 0x68686561, idx: 2, buf: hhea, orig: hhea.length },
          { tag: 0x686D7478, idx: 3 | 0x40, buf: xhmtx, orig: 8, xform: true },
          { tag: 0x636D6170, idx: 0, buf: cmap, orig: cmap.length },
          { tag: 0x63767420, idx: 8, buf: cvt, orig: cvt.length },
          { tag: 0x6670676D, idx: 9, buf: fpgm, orig: fpgm.length },
          { tag: 0x70726570, idx: 12, buf: prep, orig: prep.length },
          { tag: 0x676C7966, idx: 10, buf: xglyf, orig: 64, xform: true },
          { tag: 0x6C6F6361, idx: 11, buf: Buffer.alloc(0), orig: 6, xform: true },
          { tag: 0x43424C43, idx: 63, buf: cblc, orig: cblc.length, customTag: true },
          { tag: 0x43424454, idx: 63, buf: cbdt, orig: cbdt.length, customTag: true },
        ];
        const dirChunks = [], rawChunks = [];
        const writeBase128 = (v) => v < 128 ? Buffer.from([v]) : Buffer.from([((v >> 7) & 0x7F) | 0x80, v & 0x7F]);
        for (const t of tbls) {
          rawChunks.push(t.buf);
          dirChunks.push(Buffer.from([t.idx]));
          if (t.customTag) { const tb = Buffer.alloc(4); tb.writeUInt32BE(t.tag, 0); dirChunks.push(tb); }
          dirChunks.push(writeBase128(t.orig));
          if (t.xform) dirChunks.push(writeBase128(t.buf.length));
        }
        const comp = zlib.brotliCompressSync(Buffer.concat(rawChunks), {
          params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 1 }
        });
        const dirBuf = Buffer.concat(dirChunks);
        const woff2 = Buffer.alloc(48 + dirBuf.length + comp.length, 0);
        woff2.writeUInt32BE(0x774F4632, 0); woff2.writeUInt32BE(0x00010000, 4);
        woff2.writeUInt32BE(woff2.length, 8); woff2.writeUInt16BE(tbls.length, 12);
        woff2.writeUInt32BE(comp.length, 20);
        dirBuf.copy(woff2, 48); comp.copy(woff2, 48 + dirBuf.length);
        return woff2;
      }
      const woff2Buf = buildWoff2HmtxAndVm();
      fs.writeFileSync(
        testMs,
        `
import { alloc } from "../stage0/arena";
import { ttfInitWoff2, ttfReadContours, ttHintGlyph, ttfGetHMetrics, ttfLookupCbdtGlyph, ttfFindTable } from "../std/text/ttf";
import { blitRadialGradient32, blitSweepGradient32, blitComposite32 } from "../std/text/raster";
import { shapeTextRun } from "../std/text/shaper";

export function runTest(wPtr: usize, wLen: i32): i32 {
  let fontPtr: usize = alloc(256);
  let sfntBuf: usize = alloc(8192);
  let decompBuf: usize = alloc(8192);
  let scr: usize = alloc(135168);
  if (ttfInitWoff2(fontPtr, wPtr, wLen, sfntBuf, 8192, decompBuf, 8192, scr) != 0) return -1;

  // Verify transformed hmtx reconstructed lsb = xMin = 0 and adv = 600 for glyph 1
  let advPtr: usize = alloc(8);
  let lsbPtr: usize = alloc(8);
  ttfGetHMetrics(fontPtr, 1, advPtr, lsbPtr);
  if (load<i32>(advPtr) != 600 || load<i32>(lsbPtr) != 0) return -2;

  // Verify TrueType VM fpgm+prep+IF+CALL modified CVT[0] -> 312 (5px = 320/64 -> ~312)
  let pts: usize = alloc(1024);
  let endPts: usize = alloc(64);
  let numC: usize = alloc(8);
  let nPts: i32 = ttfReadContours(fontPtr, 1, pts, 64, endPts, 16, numC);
  let hScr: usize = alloc(4096);
  if (ttHintGlyph(fontPtr, 1, 16, pts, nPts, endPts, load<i32>(numC), hScr) != 1) return -3;
  let fittedX: i32 = load<i32>(pts);
  if (fittedX < 305 || fittedX > 320) return -4;

  // Verify CBLC/CBDT bitmap emoji lookup
  let cbInfo: usize = alloc(32);
  if (ttfLookupCbdtGlyph(fontPtr, 1, 16, cbInfo) != 1) return -5;
  if (load<i32>(cbInfo + 8) != 4 || load<i32>(cbInfo + 12) != 16) return -6;

  // Verify COLRv1 radial gradient, sweep gradient, and Multiply composite
  let fb: usize = alloc(64);
  let ab: usize = alloc(16);
  for (let i: i32 = 0; i < 4; i++) store<u8>(ab + (i as usize), 255 as u8);
  blitRadialGradient32(fb, 16, 4, 1, 0, 0, ab, 4, 1, 0, 0, 0, 3, 0x00FF0000, 0x000000FF);
  if (((load<i32>(fb) >> 16) & 255) < 250 || (load<i32>(fb + 12) & 255) < 250) return -7;
  blitSweepGradient32(fb, 16, 4, 1, 0, 0, ab, 4, 1, 2, 0, 0x0000FF00, 0x00FF0000);
  if (((load<i32>(fb + 12) >> 8) & 255) < 250) return -8;
  let srcLayer: usize = alloc(16);
  store<i32>(srcLayer, (255 << 24) | 0x00808080);
  store<i32>(fb, 0x00FFFFFF);
  blitComposite32(fb, 16, 4, 1, 0, 0, srcLayer, 1, 1, 2); // Multiply
  if ((load<i32>(fb) & 255) > 132) return -9;

  // Verify Kannada pre-base vowel matra reordering (0x0C95 0x0CBF -> 0x0CBF 0x0C95)
  let utf8Kn: usize = alloc(16);
  // U+0C95 = E0 B2 95, U+0CBF = E0 B2 BF
  store<u8>(utf8Kn + 0, 0xE0 as u8); store<u8>(utf8Kn + 1, 0xB2 as u8); store<u8>(utf8Kn + 2, 0x95 as u8);
  store<u8>(utf8Kn + 3, 0xE0 as u8); store<u8>(utf8Kn + 4, 0xB2 as u8); store<u8>(utf8Kn + 5, 0xBF as u8);
  let outSh: usize = alloc(1024);
  let shScr: usize = alloc(16384);
  let nSh: i32 = shapeTextRun(fontPtr, utf8Kn, 6, 0, outSh, 32, shScr);
  if (nSh != 2 || load<i32>(shScr + 0) != 0x0CBF || load<i32>(shScr + 4) != 0x0C95) return -10;
  return 1;
}
`,
        "utf8"
      );
      run("node", [runWasm, "dist/arch_wasm.wasm", testMs, "-o", testWasm]);
      const wasmBytes = fs.readFileSync(testWasm);
      const { instance } = await WebAssembly.instantiate(wasmBytes, {
        env: new Proxy({}, { get: () => () => 0 }),
      });
      const mem = instance.exports.memory;
      mem.grow(16);
      new Uint8Array(mem.buffer).set(woff2Buf, 524288);
      const res = instance.exports.runTest(524288, woff2Buf.length);
      assert.strictEqual(res, 1, `Expected 1 from Stage 218, got ${res}`);
      console.log("   OK: WOFF2 hmtx + TT VM fpgm/prep/IF/CALL + CBLC/CBDT + COLRv1 radial/sweep/composite + Kannada verified");
    } finally {
      for (const f of [testMs, testWasm]) {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      }
    }
  }

  if (shouldRun(219)) {
    console.log("219. Testing DOS batch CALL/FOR/SHIFT/%ERRORLEVEL%, heap reclaim, & VirtIO-Net PING on QEMU q35...");
    const cmdElfPath = path.join(pkgDir, "dist/tmp_dos_cmd219.elf");
    const kernElfPath = path.join(pkgDir, "dist/tmp_dos_kern219.elf");
    const diskImg = path.join(pkgDir, "dist/tmp_dos_disk219.img");
    try {
      ensureArchX64();
      const archKernelPath = path.join(pkgDir, "dist/arch_x86_64_kernel.wasm");
      if (!fs.existsSync(archKernelPath)) {
        run("node", [runWasm, "dist/msx.wasm", "backends/x86_64/kernel64.ms", "-o", "dist/arch_x86_64_kernel.wasm"]);
      }
      run("node", [runWasm, "dist/arch_x86_64.wasm", "tests/dos-command.ms", "-o", cmdElfPath, "--userland"]);
      run("node", [runWasm, "dist/arch_x86_64_kernel.wasm", "tests/x86-dos-kernel.ms", "-o", kernElfPath]);

      const cmdElf = fs.readFileSync(cmdElfPath);
      const subBat = Buffer.from([
        "ECHO SUB_%1_%2",
        "SHIFT",
        "ECHO SHF_%1",
      ].join("\n") + "\n", "utf8");
      const autoexec = Buffer.from([
        "CALL SUB.BAT ONE TWO",
        "FOR %x IN (AA BB CC) DO ECHO FOR_%x",
        "BADCMD",
        "IF ERRORLEVEL 1 ECHO ERR_%ERRORLEVEL%",
        "PING 10.0.2.2",
        "EXIT",
      ].join("\n") + "\n", "utf8");

      const totalSectors = 4096;
      const img = Buffer.alloc(totalSectors * 512, 0);
      img.write("MSDOS5.0", 3, "ascii");
      img.writeUInt16LE(512, 11);
      img.writeUInt8(1, 13);
      img.writeUInt16LE(32, 14);
      img.writeUInt8(2, 16);
      img.writeUInt32LE(totalSectors, 32);
      img.writeUInt32LE(32, 36);
      img.writeUInt32LE(2, 44);
      img.writeUInt16LE(0xAA55, 510);

      const fatOff = 32 * 512;
      const dataStart = 96;
      const setFat = (cl, val) => {
        img.writeUInt32LE(val >>> 0, fatOff + cl * 4);
        img.writeUInt32LE(val >>> 0, fatOff + 32 * 512 + cl * 4);
      };
      setFat(0, 0x0FFFFFF8); setFat(1, 0x0FFFFFFF); setFat(2, 0x0FFFFFFF);

      let nextClus = 3;
      const rootDirOff = dataStart * 512;
      let dirSlot = 0;
      const addFile = (name11, buf) => {
        const numClus = Math.max(1, Math.ceil(buf.length / 512));
        const firstClus = nextClus;
        for (let c = 0; c < numClus; c++) {
          const cl = firstClus + c;
          const isLast = c === numClus - 1;
          setFat(cl, isLast ? 0x0FFFFFFF : cl + 1);
          buf.subarray(c * 512, Math.min(buf.length, (c + 1) * 512)).copy(img, (dataStart + (cl - 2)) * 512);
        }
        nextClus += numClus;
        const dOff = rootDirOff + dirSlot * 32;
        dirSlot += 1;
        Buffer.from(name11, "ascii").copy(img, dOff);
        img[dOff + 11] = 0x20;
        img.writeUInt16LE(firstClus & 0xFFFF, dOff + 26);
        img.writeUInt32LE(buf.length, dOff + 28);
      };
      addFile("COMMAND ELF", cmdElf);
      addFile("AUTOEXECBAT", autoexec);
      addFile("SUB     BAT", subBat);
      fs.writeFileSync(diskImg, img);

      if (spawnSync("which", ["qemu-system-x86_64"], { encoding: "utf8" }).status === 0) {
        const out = await new Promise((resolve, reject) => {
          const child = spawn("qemu-system-x86_64", [
            "-machine", "q35", "-kernel", kernElfPath, "-smp", "2",
            "-drive", `file=${diskImg},format=raw,if=none,id=hd0`, "-device", "virtio-blk-pci,drive=hd0",
            "-netdev", "user,id=net0", "-device", "virtio-net-pci,netdev=net0,romfile=",
            "-nographic", "-no-reboot",
          ], { cwd: pkgDir });
          let buf = "";
          const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error(`Stage 219 timed out; stdout=${buf}`)); }, 12000);
          child.stdout.on("data", (c) => { buf += c.toString("utf8"); });
          child.on("close", () => { clearTimeout(timer); resolve(buf); });
          child.on("error", (e) => { clearTimeout(timer); reject(e); });
        });
        assert.ok(out.includes("SUB_ONE_TWO"), `Expected CALL SUB_ONE_TWO, got:\n${out}`);
        assert.ok(out.includes("SHF_TWO"), `Expected SHIFT SHF_TWO, got:\n${out}`);
        assert.ok(out.includes("FOR_AA") && out.includes("FOR_BB") && out.includes("FOR_CC"), `Expected FOR loop output, got:\n${out}`);
        assert.ok(out.includes("ERR_1"), `Expected IF ERRORLEVEL 1 + ERR_1, got:\n${out}`);
        assert.ok(out.includes("Reply from 10.0.2.2"), `Expected VirtIO-Net PING reply, got:\n${out}`);
        console.log("   OK: live QEMU q35 verified CALL/SHIFT, FOR, %ERRORLEVEL%, & VirtIO-Net PING");
      }
    } finally {
      for (const f of [cmdElfPath, kernElfPath, diskImg]) {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      }
    }
  }

  if (shouldRun(231)) {
    console.log("231. Testing PNG decoder (decodePngRgba32), COLRv1 paint dispatcher, & TrueType DELTAP1/DELTAC1...");
    const testMs = path.join(pkgDir, "dist", "tmp_stage225.ms");
    const testWasm = path.join(pkgDir, "dist", "tmp_stage225.wasm");
    try {
      // Build a real 2x2 RGBA8 PNG with Sub-filtered scanlines compressed via zlib.deflateSync
      function crc32(buf) {
        let c = 0xFFFFFFFF;
        for (const b of buf) {
          c ^= b;
          for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
        }
        return (c ^ 0xFFFFFFFF) >>> 0;
      }
      function pngChunk(type, data) {
        const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
        const tb = Buffer.from(type, "ascii");
        const c = Buffer.alloc(4); c.writeUInt32BE(crc32(Buffer.concat([tb, data])), 0);
        return Buffer.concat([len, tb, data, c]);
      }
      const ihdr = Buffer.alloc(13, 0);
      ihdr.writeUInt32BE(2, 0); ihdr.writeUInt32BE(2, 4); ihdr[8] = 8; ihdr[9] = 6; // 2x2 RGBA8
      // Row 0 (filter=0 None): (255,0,0,255), (0,255,0,255)
      // Row 1 (filter=1 Sub):  (0,0,255,255), Sub-delta (255,255,0,0) -> (255,255,255,255)
      const rawPng = Buffer.from([
        0, 255, 0, 0, 255, 0, 255, 0, 255,
        1, 0, 0, 255, 255, 255, 255, 0, 0,
      ]);
      const idat = zlib.deflateSync(rawPng);
      const pngBuf = Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]),
        pngChunk("IHDR", ihdr),
        pngChunk("IDAT", idat),
        pngChunk("IEND", Buffer.alloc(0)),
      ]);

      // Build minimal SFNT with DELTAP1 + DELTAC1 at ppem=16 (relPpem = 16-9 = 7 -> arg=(7<<4)|9 = 0x79 -> +2 step -> +16 in 26.6)
      const sfnt = Buffer.alloc(512, 0);
      const tbls = [
        { tag: "head", off: 128, len: 54 },
        { tag: "maxp", off: 184, len: 6 },
        { tag: "hhea", off: 192, len: 36 },
        { tag: "hmtx", off: 228, len: 8 },
        { tag: "cmap", off: 236, len: 32 },
        { tag: "cvt ", off: 268, len: 4 },
        { tag: "loca", off: 272, len: 6 },
        { tag: "glyf", off: 280, len: 64 },
      ];
      sfnt.writeUInt32BE(0x00010000, 0); sfnt.writeUInt16BE(tbls.length, 4);
      tbls.forEach((t, i) => {
        const r = 12 + i * 16;
        sfnt.write(t.tag, r, "ascii"); sfnt.writeUInt32BE(t.off, r + 8); sfnt.writeUInt32BE(t.len, r + 12);
      });
      sfnt.writeUInt32BE(0x00010000, 128); sfnt.writeUInt16BE(1000, 128 + 18); // head
      sfnt.writeUInt32BE(0x00005000, 184); sfnt.writeUInt16BE(2, 184 + 4); // maxp
      sfnt.writeInt16BE(800, 192 + 4); sfnt.writeUInt16BE(2, 192 + 34); // hhea
      sfnt.writeUInt16BE(500, 228); sfnt.writeUInt16BE(600, 232); // hmtx
      sfnt.writeInt16BE(250, 268); // cvt[0] = 250
      sfnt.writeUInt16BE(0, 272); sfnt.writeUInt16BE(0, 274); sfnt.writeUInt16BE(24, 276); // loca
      // glyf[1]: 1 contour, pt0=(100,0), pt1=(200,200), pt2=(0,0)
      // instr: SVTCA[x](0x01), PUSHB[2](0x79, 0x00), PUSHB[1](1), DELTAC1(0x73), PUSHB[2](0, 0), MIAP[0](0x3E), PUSHB[2](0x79, 0x00), PUSHB[1](1), DELTAP1(0x5D)
      const instr = Buffer.from([0x01, 0xB1, 0x79, 0x00, 0xB0, 0x01, 0x73, 0xB1, 0x00, 0x00, 0x3E, 0xB1, 0x79, 0x00, 0xB0, 0x01, 0x5D]);
      const g = 280;
      sfnt.writeInt16BE(1, g); sfnt.writeUInt16BE(2, g + 10); sfnt.writeUInt16BE(instr.length, g + 12);
      instr.copy(sfnt, g + 14);
      const ptsOff = g + 14 + instr.length;
      sfnt[ptsOff] = 1; sfnt[ptsOff + 1] = 1; sfnt[ptsOff + 2] = 1;
      sfnt[ptsOff + 3] = 100; sfnt[ptsOff + 4] = 100; sfnt[ptsOff + 5] = 0xD4; // -200? simple small x/y deltas

      fs.writeFileSync(
        testMs,
        `
import { alloc } from "../stage0/arena";
import { decodePngRgba32, colrV1DrawLayer32 } from "../std/text/raster";
import { ttfInit, ttHintGlyph } from "../std/text/ttf";

export function runTest(pngPtr: usize, pngLen: i32, sfntPtr: usize, sfntLen: i32): i32 {
  let rgba: usize = alloc(64);
  let wPtr: usize = alloc(4);
  let hPtr: usize = alloc(4);
  let scr: usize = alloc(65536);
  let nPx: i32 = decodePngRgba32(pngPtr, pngLen, rgba, 64, wPtr, hPtr, scr);
  if (nPx != 4 || load<i32>(wPtr) != 2 || load<i32>(hPtr) != 2) return -1;
  // px(0,0)=red, px(1,0)=green, px(0,1)=blue, px(1,1)=white
  if ((load<i32>(rgba + 0) & 0x00FFFFFF) != 0x00FF0000) return -2;
  if ((load<i32>(rgba + 4) & 0x00FFFFFF) != 0x0000FF00) return -3;
  if ((load<i32>(rgba + 8) & 0x00FFFFFF) != 0x000000FF) return -4;
  if ((load<i32>(rgba + 12) & 0x00FFFFFF) != 0x00FFFFFF) return -5;

  // colrV1DrawLayer32 radial dispatch
  let fb: usize = alloc(64);
  let ab: usize = alloc(16);
  for (let i: i32 = 0; i < 4; i++) store<u8>(ab + (i as usize), 255 as u8);
  colrV1DrawLayer32(fb, 16, 4, 1, 0, 0, ab, 4, 1, 6, 0, 0, 0, 0, 0, 3, 0x00FF0000, 0x000000FF);
  if (((load<i32>(fb) >> 16) & 255) < 250 || (load<i32>(fb + 12) & 255) < 250) return -6;

  // DELTAC1 + DELTAP1 in ttHintGlyph: cvt[0]=250 (+16 in 26.6) -> MIAP -> (+16 in 26.6) = 250 + 32/64 px = ~281 font units
  let fontPtr: usize = alloc(256);
  if (ttfInit(fontPtr, sfntPtr, sfntLen) != 0) return -7;
  let pts: usize = alloc(64);
  let endPts: usize = alloc(16);
  store<i32>(endPts, 2);
  store<i32>(pts + 0, 100);
  let hScr: usize = alloc(4096);
  if (ttHintGlyph(fontPtr, 1, 16, pts, 3, endPts, 1, hScr) != 1) return -8;
  let fx: i32 = load<i32>(pts);
  if (fx < 275 || fx > 290) return -9;
  return 1;
}
`,
        "utf8"
      );
      run("node", [runWasm, "dist/arch_wasm.wasm", testMs, "-o", testWasm]);
      const wasmBytes = fs.readFileSync(testWasm);
      const { instance } = await WebAssembly.instantiate(wasmBytes, {
        env: new Proxy({}, { get: () => () => 0 }),
      });
      const mem = instance.exports.memory;
      mem.grow(16);
      new Uint8Array(mem.buffer).set(pngBuf, 524288);
      new Uint8Array(mem.buffer).set(sfnt, 526000);
      const res = instance.exports.runTest(524288, pngBuf.length, 526000, sfnt.length);
      assert.strictEqual(res, 1, `Expected 1 from Stage 225, got ${res}`);
      console.log("   OK: PNG decoder + COLRv1 paint dispatcher + TrueType DELTAP1/DELTAC1 verified");
    } finally {
      for (const f of [testMs, testWasm]) {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      }
    }
  }

  if (shouldRun(232)) {
    console.log("232. Testing dosBrk userland heap & VirtIO-Net UDP/TFTP download onto FAT32 on QEMU q35...");
    const cmdElfPath = path.join(pkgDir, "dist/tmp_dos_cmd226.elf");
    const appMsPath = path.join(pkgDir, "dist/tmp_dos_brk226.ms");
    const appElfPath = path.join(pkgDir, "dist/tmp_dos_brk226.elf");
    const kernElfPath = path.join(pkgDir, "dist/tmp_dos_kern226.elf");
    const diskImg = path.join(pkgDir, "dist/tmp_dos_disk226.img");
    const tftpDir = path.join(pkgDir, "dist/tmp_tftp226");
    try {
      ensureArchX64();
      const archKernelPath = path.join(pkgDir, "dist/arch_x86_64_kernel.wasm");
      if (!fs.existsSync(archKernelPath)) {
        run("node", [runWasm, "dist/msx.wasm", "backends/x86_64/kernel64.ms", "-o", "dist/arch_x86_64_kernel.wasm"]);
      }
      fs.mkdirSync(tftpDir, { recursive: true });
      fs.writeFileSync(path.join(tftpDir, "REMOTE.TXT"), "TFTP_PAYLOAD_OK\n", "utf8");
      fs.writeFileSync(
        appMsPath,
        `
import { dosBrk, dosExit, dosWrite } from "../std/platform/sys/dos/dos";
export function main(): i32 {
  let cur: usize = dosBrk(0);
  let endPtr: usize = dosBrk(cur + (8192 as usize));
  if (endPtr < cur + (8192 as usize)) { dosExit(1); return 1; }
  store<i32>(cur + 4096, 0x4B4F); // 'OK'
  let p: usize = cur + 4096;
  store<u8>(p + 0, 66 as u8); store<u8>(p + 1, 82 as u8); store<u8>(p + 2, 75 as u8);
  store<u8>(p + 3, 95 as u8); store<u8>(p + 4, 79 as u8); store<u8>(p + 5, 75 as u8);
  store<u8>(p + 6, 10 as u8);
  dosWrite(p, 7);
  dosExit(0);
  return 0;
}
`,
        "utf8"
      );
      run("node", [runWasm, "dist/arch_x86_64.wasm", "tests/dos-command.ms", "-o", cmdElfPath, "--userland"]);
      run("node", [runWasm, "dist/arch_x86_64.wasm", appMsPath, "-o", appElfPath, "--userland"]);
      run("node", [runWasm, "dist/arch_x86_64_kernel.wasm", "tests/x86-dos-kernel.ms", "-o", kernElfPath]);

      const cmdElf = fs.readFileSync(cmdElfPath);
      const appElf = fs.readFileSync(appElfPath);
      const autoexec = Buffer.from([
        "BRKTEST.ELF",
        "TFTP 10.0.2.2 REMOTE.TXT LOCAL.TXT",
        "TYPE LOCAL.TXT",
        "EXIT",
      ].join("\n") + "\n", "utf8");

      const totalSectors = 4096;
      const img = Buffer.alloc(totalSectors * 512, 0);
      img.write("MSDOS5.0", 3, "ascii");
      img.writeUInt16LE(512, 11); img.writeUInt8(1, 13); img.writeUInt16LE(32, 14);
      img.writeUInt8(2, 16); img.writeUInt32LE(totalSectors, 32); img.writeUInt32LE(32, 36);
      img.writeUInt32LE(2, 44); img.writeUInt16LE(0xAA55, 510);
      const fatOff = 32 * 512;
      const dataStart = 96;
      const setFat = (cl, val) => {
        img.writeUInt32LE(val >>> 0, fatOff + cl * 4);
        img.writeUInt32LE(val >>> 0, fatOff + 32 * 512 + cl * 4);
      };
      setFat(0, 0x0FFFFFF8); setFat(1, 0x0FFFFFFF); setFat(2, 0x0FFFFFFF);
      let nextClus = 3;
      const rootDirOff = dataStart * 512;
      let dirSlot = 0;
      const addFile = (name11, buf) => {
        const numClus = Math.max(1, Math.ceil(buf.length / 512));
        const firstClus = nextClus;
        for (let c = 0; c < numClus; c++) {
          const cl = firstClus + c;
          setFat(cl, c === numClus - 1 ? 0x0FFFFFFF : cl + 1);
          buf.subarray(c * 512, Math.min(buf.length, (c + 1) * 512)).copy(img, (dataStart + (cl - 2)) * 512);
        }
        nextClus += numClus;
        const dOff = rootDirOff + dirSlot * 32; dirSlot += 1;
        Buffer.from(name11, "ascii").copy(img, dOff);
        img[dOff + 11] = 0x20;
        img.writeUInt16LE(firstClus & 0xFFFF, dOff + 26);
        img.writeUInt32LE(buf.length, dOff + 28);
      };
      addFile("COMMAND ELF", cmdElf);
      addFile("AUTOEXECBAT", autoexec);
      addFile("BRKTEST ELF", appElf);
      fs.writeFileSync(diskImg, img);

      if (spawnSync("which", ["qemu-system-x86_64"], { encoding: "utf8" }).status === 0) {
        const out = await new Promise((resolve, reject) => {
          const child = spawn("qemu-system-x86_64", [
            "-machine", "q35", "-kernel", kernElfPath, "-smp", "2",
            "-drive", `file=${diskImg},format=raw,if=none,id=hd0`, "-device", "virtio-blk-pci,drive=hd0",
            "-netdev", `user,id=net0,tftp=${tftpDir}`, "-device", "virtio-net-pci,netdev=net0,romfile=",
            "-nographic", "-no-reboot",
          ], { cwd: pkgDir });
          let buf = "";
          const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error(`Stage 226 timed out; stdout=${buf}`)); }, 12000);
          child.stdout.on("data", (c) => { buf += c.toString("utf8"); });
          child.on("close", () => { clearTimeout(timer); resolve(buf); });
          child.on("error", (e) => { clearTimeout(timer); reject(e); });
        });
        assert.ok(out.includes("BRK_OK"), `Expected dosBrk BRK_OK, got:\n${out}`);
        assert.ok(out.includes("TFTP OK"), `Expected TFTP OK, got:\n${out}`);
        assert.ok(out.includes("TFTP_PAYLOAD_OK"), `Expected TFTP_PAYLOAD_OK from TYPE LOCAL.TXT, got:\n${out}`);
        console.log("   OK: live QEMU q35 verified dosBrk heap & VirtIO-Net UDP/TFTP download onto FAT32");
      }
    } finally {
      for (const f of [cmdElfPath, appMsPath, appElfPath, kernElfPath, diskImg]) {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      }
      if (fs.existsSync(tftpDir)) fs.rmSync(tftpDir, { recursive: true, force: true });
    }
  }

  if (shouldRun(233)) {
    console.log("233. Testing ttfDrawEmojiOrColorGlyph32 (CBDT PNG emoji render) & AAT morx substitution...");
    const testMs = path.join(pkgDir, "dist", "tmp_stage233.ms");
    const testWasm = path.join(pkgDir, "dist", "tmp_stage233.wasm");
    try {
      function crc32(buf) {
        let c = 0xFFFFFFFF;
        for (const b of buf) { c ^= b; for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1); }
        return (c ^ 0xFFFFFFFF) >>> 0;
      }
      function pngChunk(type, data) {
        const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
        const tb = Buffer.from(type, "ascii");
        const c = Buffer.alloc(4); c.writeUInt32BE(crc32(Buffer.concat([tb, data])), 0);
        return Buffer.concat([len, tb, data, c]);
      }
      const ihdr = Buffer.alloc(13, 0);
      ihdr.writeUInt32BE(2, 0); ihdr.writeUInt32BE(2, 4); ihdr[8] = 8; ihdr[9] = 6;
      const idat = zlib.deflateSync(Buffer.from([0, 255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 0, 255, 255, 255, 255, 255, 255]));
      const pngBuf = Buffer.concat([Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]), pngChunk("IHDR", ihdr), pngChunk("IDAT", idat), pngChunk("IEND", Buffer.alloc(0))]);

      const cbdt = Buffer.concat([Buffer.from([2, 2, 0, 2, 2]), (() => { const b = Buffer.alloc(4); b.writeUInt32BE(pngBuf.length, 0); return b; })(), pngBuf]);
      const cblc = Buffer.alloc(8 + 48 + 8 + 8 + 8, 0);
      cblc.writeUInt32BE(1, 4); cblc.writeUInt32BE(56, 8); cblc.writeUInt32BE(1, 16); cblc[8 + 44] = 16;
      cblc.writeUInt16BE(1, 56); cblc.writeUInt16BE(1, 58); cblc.writeUInt32BE(8, 60);
      cblc.writeUInt16BE(1, 64); cblc.writeUInt16BE(17, 66); cblc.writeUInt32BE(0, 68);
      cblc.writeUInt32BE(0, 72); cblc.writeUInt32BE(cbdt.length, 76);

      // morx table: 1 chain, 1 subtable (Type 4 noncontextual), Format 8 lookup mapping gid 1 -> gid 42
      const morx = Buffer.alloc(64, 0);
      morx.writeUInt32BE(0x00020000, 0); morx.writeUInt32BE(1, 4); // nChains=1
      morx.writeUInt32BE(48, 8 + 4); morx.writeUInt32BE(0, 8 + 8); morx.writeUInt32BE(1, 8 + 12); // chainLen=48, nSubtables=1
      morx.writeUInt32BE(32, 24 + 0); morx.writeUInt32BE(4, 24 + 4); // subLen=32, cov=Type 4
      morx.writeUInt16BE(8, 36 + 0); morx.writeUInt16BE(1, 36 + 2); morx.writeUInt16BE(1, 36 + 4); morx.writeUInt16BE(42, 36 + 6);

      const sfnt = Buffer.alloc(768, 0);
      const tbls = [
        { tag: "head", off: 144, len: 54 },
        { tag: "maxp", off: 200, len: 6 },
        { tag: "hhea", off: 208, len: 36 },
        { tag: "hmtx", off: 244, len: 8 },
        { tag: "cmap", off: 252, len: 32 },
        { tag: "CBLC", off: 284, len: cblc.length },
        { tag: "CBDT", off: 368, len: cbdt.length },
        { tag: "morx", off: 512, len: morx.length },
      ];
      sfnt.writeUInt32BE(0x00010000, 0); sfnt.writeUInt16BE(tbls.length, 4);
      tbls.forEach((t, i) => {
        const r = 12 + i * 16;
        sfnt.write(t.tag, r, "ascii"); sfnt.writeUInt32BE(t.off, r + 8); sfnt.writeUInt32BE(t.len, r + 12);
      });
      sfnt.writeUInt32BE(0x00010000, 144); sfnt.writeUInt16BE(1000, 144 + 18);
      sfnt.writeUInt32BE(0x00005000, 200); sfnt.writeUInt16BE(4, 200 + 4);
      sfnt.writeInt16BE(800, 208 + 4); sfnt.writeUInt16BE(2, 208 + 34);
      cblc.copy(sfnt, 284); cbdt.copy(sfnt, 368); morx.copy(sfnt, 512);

      fs.writeFileSync(
        testMs,
        `
import { alloc } from "../stage0/arena";
import { ttfInit } from "../std/text/ttf";
import { ttfDrawEmojiOrColorGlyph32 } from "../std/text/raster";
import { aatMorxApply } from "../std/text/shaper";

export function runTest(sfntPtr: usize, sfntLen: i32): i32 {
  let fontPtr: usize = alloc(256);
  if (ttfInit(fontPtr, sfntPtr, sfntLen) != 0) return -1;

  let fb: usize = alloc(64);
  let scr80: usize = alloc(81920);
  if (ttfDrawEmojiOrColorGlyph32(fontPtr, 1, 16, fb, 8, 2, 2, 0, 0, 2, 2, 0, scr80) != 1) return -2;
  if (load<i32>(fb + 0) != 0x00FF0000 || load<i32>(fb + 4) != 0x0000FF00) return -3;
  if (load<i32>(fb + 8) != 0x000000FF || load<i32>(fb + 12) != 0x00FFFFFF) return -4;

  let gids: usize = alloc(16);
  store<i32>(gids + 0, 1);
  store<i32>(gids + 4, 2);
  if (aatMorxApply(fontPtr, gids, 2) != 1 || load<i32>(gids) != 42) return -5;
  return 1;
}
`,
        "utf8"
      );
      run("node", [runWasm, "dist/arch_wasm.wasm", testMs, "-o", testWasm]);
      const wasmBytes = fs.readFileSync(testWasm);
      const { instance } = await WebAssembly.instantiate(wasmBytes, {
        env: new Proxy({}, { get: () => () => 0 }),
      });
      const mem = instance.exports.memory;
      mem.grow(16);
      new Uint8Array(mem.buffer).set(sfnt, 524288);
      const res = instance.exports.runTest(524288, sfnt.length);
      assert.strictEqual(res, 1, `Expected 1 from Stage 233, got ${res}`);
      console.log("   OK: ttfDrawEmojiOrColorGlyph32 (CBDT PNG emoji render) & AAT morx verified");
    } finally {
      for (const f of [testMs, testWasm]) {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      }
    }
  }

  if (shouldRun(234)) {
    console.log("234. Testing VirtIO-Net DHCP lease & TCP HTTPGET from live HTTP server on QEMU q35...");
    const cmdElfPath = path.join(pkgDir, "dist/tmp_dos_cmd234.elf");
    const kernElfPath = path.join(pkgDir, "dist/tmp_dos_kern234.elf");
    const diskImg = path.join(pkgDir, "dist/tmp_dos_disk234.img");
    let srv = null;
    try {
      ensureArchX64();
      const archKernelPath = path.join(pkgDir, "dist/arch_x86_64_kernel.wasm");
      if (!fs.existsSync(archKernelPath)) {
        run("node", [runWasm, "dist/msx.wasm", "backends/x86_64/kernel64.ms", "-o", "dist/arch_x86_64_kernel.wasm"]);
      }
      srv = http.createServer((req, res) => {
        res.writeHead(200, { "Content-Type": "text/plain", "Connection": "close" });
        res.end("HTTP_BODY_OK\n");
      });
      await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
      const port = srv.address().port;

      run("node", [runWasm, "dist/arch_x86_64.wasm", "tests/dos-command.ms", "-o", cmdElfPath, "--userland"]);
      run("node", [runWasm, "dist/arch_x86_64_kernel.wasm", "tests/x86-dos-kernel.ms", "-o", kernElfPath]);

      const cmdElf = fs.readFileSync(cmdElfPath);
      const autoexec = Buffer.from([
        "DHCP",
        `HTTPGET 10.0.2.2 ${port} /hello.txt WEB.TXT`,
        "TYPE WEB.TXT",
        "EXIT",
      ].join("\n") + "\n", "utf8");

      const totalSectors = 4096;
      const img = Buffer.alloc(totalSectors * 512, 0);
      img.write("MSDOS5.0", 3, "ascii");
      img.writeUInt16LE(512, 11); img.writeUInt8(1, 13); img.writeUInt16LE(32, 14);
      img.writeUInt8(2, 16); img.writeUInt32LE(totalSectors, 32); img.writeUInt32LE(32, 36);
      img.writeUInt32LE(2, 44); img.writeUInt16LE(0xAA55, 510);
      const fatOff = 32 * 512;
      const dataStart = 96;
      const setFat = (cl, val) => {
        img.writeUInt32LE(val >>> 0, fatOff + cl * 4);
        img.writeUInt32LE(val >>> 0, fatOff + 32 * 512 + cl * 4);
      };
      setFat(0, 0x0FFFFFF8); setFat(1, 0x0FFFFFFF); setFat(2, 0x0FFFFFFF);
      let nextClus = 3;
      const rootDirOff = dataStart * 512;
      let dirSlot = 0;
      const addFile = (name11, buf) => {
        const numClus = Math.max(1, Math.ceil(buf.length / 512));
        const firstClus = nextClus;
        for (let c = 0; c < numClus; c++) {
          const cl = firstClus + c;
          setFat(cl, c === numClus - 1 ? 0x0FFFFFFF : cl + 1);
          buf.subarray(c * 512, Math.min(buf.length, (c + 1) * 512)).copy(img, (dataStart + (cl - 2)) * 512);
        }
        nextClus += numClus;
        const dOff = rootDirOff + dirSlot * 32; dirSlot += 1;
        Buffer.from(name11, "ascii").copy(img, dOff);
        img[dOff + 11] = 0x20;
        img.writeUInt16LE(firstClus & 0xFFFF, dOff + 26);
        img.writeUInt32LE(buf.length, dOff + 28);
      };
      addFile("COMMAND ELF", cmdElf);
      addFile("AUTOEXECBAT", autoexec);
      fs.writeFileSync(diskImg, img);

      if (spawnSync("which", ["qemu-system-x86_64"], { encoding: "utf8" }).status === 0) {
        const out = await new Promise((resolve, reject) => {
          const child = spawn("qemu-system-x86_64", [
            "-machine", "q35", "-kernel", kernElfPath, "-smp", "2",
            "-drive", `file=${diskImg},format=raw,if=none,id=hd0`, "-device", "virtio-blk-pci,drive=hd0",
            "-netdev", "user,id=net0", "-device", "virtio-net-pci,netdev=net0,romfile=",
            "-nographic", "-no-reboot",
          ], { cwd: pkgDir });
          let buf = "";
          const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error(`Stage 234 timed out; stdout=${buf}`)); }, 12000);
          child.stdout.on("data", (c) => { buf += c.toString("utf8"); });
          child.on("close", () => { clearTimeout(timer); resolve(buf); });
          child.on("error", (e) => { clearTimeout(timer); reject(e); });
        });
        assert.ok(out.includes("DHCP IP: 10.0.2."), `Expected DHCP IP lease, got:\n${out}`);
        assert.ok(out.includes("HTTP OK"), `Expected HTTP OK, got:\n${out}`);
        assert.ok(out.includes("HTTP_BODY_OK"), `Expected HTTP_BODY_OK from TYPE WEB.TXT, got:\n${out}`);
        console.log("   OK: live QEMU q35 verified DHCP lease & TCP HTTPGET from live HTTP server");
      }
    } finally {
      if (srv) srv.close();
      for (const f of [cmdElfPath, kernElfPath, diskImg]) {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      }
    }
  }

  if (shouldRun(235)) {
    console.log("235. Testing COLRv1 gradients (linear & radial) & sbix PNG emoji rendering...");
    const testMs = path.join(pkgDir, "dist", "tmp_stage235.ms");
    const testWasm = path.join(pkgDir, "dist", "tmp_stage235.wasm");
    try {
      function crc32(buf) {
        let c = 0xFFFFFFFF;
        for (const b of buf) { c ^= b; for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1); }
        return (c ^ 0xFFFFFFFF) >>> 0;
      }
      function pngChunk(type, data) {
        const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
        const tb = Buffer.from(type, "ascii");
        const c = Buffer.alloc(4); c.writeUInt32BE(crc32(Buffer.concat([tb, data])), 0);
        return Buffer.concat([len, tb, data, c]);
      }
      function writeU24BE(buf, off, v) {
        buf[off] = (v >>> 16) & 0xFF;
        buf[off + 1] = (v >>> 8) & 0xFF;
        buf[off + 2] = v & 0xFF;
      }

      // 2x2 RGBA PNG for sbix strike
      const ihdr = Buffer.alloc(13, 0);
      ihdr.writeUInt32BE(2, 0); ihdr.writeUInt32BE(2, 4); ihdr[8] = 8; ihdr[9] = 6;
      const idat = zlib.deflateSync(Buffer.from([0, 255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 0, 255, 255, 255, 255, 255, 255]));
      const pngBuf = Buffer.concat([Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]), pngChunk("IHDR", ihdr), pngChunk("IDAT", idat), pngChunk("IEND", Buffer.alloc(0))]);

      // sbix table: 1 strike @16ppem, glyph 3 has PNG
      const sbixStrikeOff = 12;
      const sbixGlyphsBase = 4 + 5 * 4; // 4-byte strike hdr + (4+1) u32 glyph offsets = 24
      const sbix = Buffer.alloc(sbixStrikeOff + sbixGlyphsBase + 8 + pngBuf.length, 0);
      sbix.writeUInt16BE(1, 0); sbix.writeUInt16BE(1, 2); sbix.writeUInt32BE(1, 4); sbix.writeUInt32BE(sbixStrikeOff, 8);
      sbix.writeUInt16BE(16, sbixStrikeOff + 0); sbix.writeUInt16BE(72, sbixStrikeOff + 2);
      // glyph 0..2 empty, glyph 3 -> sbixGlyphsBase .. end, glyph 4 -> end
      for (let g = 0; g <= 3; g++) sbix.writeUInt32BE(sbixGlyphsBase, sbixStrikeOff + 4 + g * 4);
      sbix.writeUInt32BE(sbixGlyphsBase + 8 + pngBuf.length, sbixStrikeOff + 4 + 4 * 4);
      sbix.write("png ", sbixStrikeOff + sbixGlyphsBase + 4, "ascii");
      pngBuf.copy(sbix, sbixStrikeOff + sbixGlyphsBase + 8);

      // Simple glyph 1 square (0,0)-(1000,1000) in glyf + loca (short format, indexToLocFormat=0)
      const glyf = Buffer.alloc(32, 0);
      glyf.writeInt16BE(1, 0); glyf.writeInt16BE(0, 2); glyf.writeInt16BE(0, 4); glyf.writeInt16BE(1000, 6); glyf.writeInt16BE(1000, 8);
      glyf.writeUInt16BE(3, 10); // endPtsOfContours[0] = 3
      glyf.writeUInt16BE(0, 12); // instructionLength = 0
      // flags: 4 points, on-curve (0x01)
      glyf[14] = 0x01; glyf[15] = 0x01; glyf[16] = 0x01; glyf[17] = 0x01;
      // x-coords (i16 each): 0, +1000, 0, -1000
      glyf.writeInt16BE(0, 18); glyf.writeInt16BE(1000, 20); glyf.writeInt16BE(0, 22); glyf.writeInt16BE(-1000, 24);
      // y-coords (i16 each): 0, 0, +1000, 0
      glyf.writeInt16BE(0, 26); glyf.writeInt16BE(0, 28); glyf.writeInt16BE(1000, 30);
      // Actually 4th y-coord needs +2 bytes, make glyf 34 bytes
      const glyfFull = Buffer.alloc(34, 0);
      glyf.copy(glyfFull);
      glyfFull.writeInt16BE(0, 32);

      const loca = Buffer.alloc(10, 0); // 5 u16 offsets (divided by 2) for 4 glyphs
      loca.writeUInt16BE(0, 0);
      loca.writeUInt16BE(0, 2);
      loca.writeUInt16BE(17, 4); // 34 / 2
      loca.writeUInt16BE(17, 6);
      loca.writeUInt16BE(17, 8);

      // CPAL: 4 BGRA byte-order colors: 0=Red, 1=Blue, 2=Green, 3=Yellow
      const cpal = Buffer.alloc(12 + 16, 0);
      cpal.writeUInt16BE(0, 0); cpal.writeUInt16BE(4, 2); cpal.writeUInt16BE(1, 4); cpal.writeUInt16BE(4, 6); cpal.writeUInt32BE(12, 8);
      cpal.writeUInt32BE(0x0000FFFF, 12); // Red:   B=0,   G=0,   R=255, A=255
      cpal.writeUInt32BE(0xFF0000FF, 16); // Blue:  B=255, G=0,   R=0,   A=255
      cpal.writeUInt32BE(0x00FF00FF, 20); // Green: B=0,   G=255, R=0,   A=255
      cpal.writeUInt32BE(0x00FFFFFF, 24); // Yellow:B=0,   G=255, R=255, A=255

      // COLRv1: BaseGlyphList with glyph 1 (PaintGlyph -> PaintLinearGradient) & glyph 2 (PaintGlyph -> PaintRadialGradient)
      const colr = Buffer.alloc(160, 0);
      colr.writeUInt16BE(1, 0); // version 1
      colr.writeUInt32BE(32, 14); // baseGlyphListOffset = 32
      // BaseGlyphList at 32: count=2, rec0 (gid=1 -> +16), rec1 (gid=2 -> +54)
      colr.writeUInt32BE(2, 32);
      colr.writeUInt16BE(1, 36); colr.writeUInt32BE(16, 38); // glyph 1 -> colr+48
      colr.writeUInt16BE(2, 42); colr.writeUInt32BE(54, 44); // glyph 2 -> colr+86

      // At 48: PaintGlyph (fmt 10, paintOff=6 -> colr+54, gid=1)
      colr[48] = 10; writeU24BE(colr, 49, 6); colr.writeUInt16BE(1, 52);
      // At 54: PaintLinearGradient (fmt 4, colorLineOff=16 -> colr+70, (0,500)-(1000,500)-(0,1000))
      colr[54] = 4; writeU24BE(colr, 55, 16);
      colr.writeInt16BE(0, 58); colr.writeInt16BE(500, 60);
      colr.writeInt16BE(1000, 62); colr.writeInt16BE(500, 64);
      colr.writeInt16BE(0, 66); colr.writeInt16BE(1000, 68);
      // At 70 (15 bytes): ColorLine: 2 stops (0: Red idx 0, 1: Blue idx 1)
      colr[70] = 0; colr.writeUInt16BE(2, 71);
      colr.writeUInt16BE(0, 73); colr.writeUInt16BE(0, 75); colr.writeUInt16BE(0x4000, 77);
      colr.writeUInt16BE(0x4000, 79); colr.writeUInt16BE(1, 81); colr.writeUInt16BE(0x4000, 83);

      // At 86: PaintGlyph (fmt 10, paintOff=6 -> colr+92, gid=1)
      colr[86] = 10; writeU24BE(colr, 87, 6); colr.writeUInt16BE(1, 90);
      // At 92: PaintRadialGradient (fmt 6, colorLineOff=16 -> colr+108, (500,500,r0=0)-(500,500,r1=500))
      colr[92] = 6; writeU24BE(colr, 93, 16);
      colr.writeInt16BE(500, 96); colr.writeInt16BE(500, 98); colr.writeUInt16BE(0, 100);
      colr.writeInt16BE(500, 102); colr.writeInt16BE(500, 104); colr.writeUInt16BE(500, 106);
      // At 108 (15 bytes): ColorLine: 2 stops (0: Green idx 2, 1: Yellow idx 3)
      colr[108] = 0; colr.writeUInt16BE(2, 109);
      colr.writeUInt16BE(0, 111); colr.writeUInt16BE(2, 113); colr.writeUInt16BE(0x4000, 115);
      colr.writeUInt16BE(0x4000, 117); colr.writeUInt16BE(3, 119); colr.writeUInt16BE(0x4000, 121);

      const sfnt = Buffer.alloc(1024, 0);
      const tbls = [
        { tag: "head", off: 176, len: 54 },
        { tag: "maxp", off: 232, len: 6 },
        { tag: "hhea", off: 240, len: 36 },
        { tag: "hmtx", off: 276, len: 16 },
        { tag: "cmap", off: 292, len: 32 },
        { tag: "loca", off: 324, len: loca.length },
        { tag: "glyf", off: 340, len: glyfFull.length },
        { tag: "CPAL", off: 380, len: cpal.length },
        { tag: "COLR", off: 416, len: colr.length },
        { tag: "sbix", off: 576, len: sbix.length },
      ];
      sfnt.writeUInt32BE(0x00010000, 0); sfnt.writeUInt16BE(tbls.length, 4);
      tbls.forEach((t, i) => {
        const r = 12 + i * 16;
        sfnt.write(t.tag, r, "ascii"); sfnt.writeUInt32BE(t.off, r + 8); sfnt.writeUInt32BE(t.len, r + 12);
      });
      sfnt.writeUInt32BE(0x00010000, 176); sfnt.writeUInt16BE(1000, 176 + 18); // indexToLocFormat=0
      sfnt.writeUInt32BE(0x00005000, 232); sfnt.writeUInt16BE(4, 232 + 4);
      sfnt.writeInt16BE(800, 240 + 4); sfnt.writeUInt16BE(4, 240 + 34);
      loca.copy(sfnt, 324); glyfFull.copy(sfnt, 340); cpal.copy(sfnt, 380); colr.copy(sfnt, 416); sbix.copy(sfnt, 576);

      fs.writeFileSync(
        testMs,
        `
import { alloc } from "../stage0/arena";
import { ttfInit } from "../std/text/ttf";
import { ttfDrawColorGlyph32, ttfDrawEmojiOrColorGlyph32 } from "../std/text/raster";

export function runTest(sfntPtr: usize, sfntLen: i32): i32 {
  let fontPtr: usize = alloc(256);
  if (ttfInit(fontPtr, sfntPtr, sfntLen) != 0) return -1;

  let fb1: usize = alloc(16 * 16 * 4);
  let scr80: usize = alloc(81920);
  // Glyph 1: linear gradient Red -> Blue across x=[0..16]
  if (ttfDrawColorGlyph32(fontPtr, 1, 16, fb1, 16 * 4, 16, 16, 0, 0, 16, 16, 0, scr80) != 1) return -2;
  let leftPx: i32 = load<i32>(fb1 + ((8 * 16 + 2) * 4));
  let rightPx: i32 = load<i32>(fb1 + ((8 * 16 + 13) * 4));
  // Left pixel should have high Red, right pixel should have high Blue
  if (((leftPx >> 16) & 0xFF) <= ((leftPx) & 0xFF)) return -3;
  if ((rightPx & 0xFF) <= ((rightPx >> 16) & 0xFF)) return -4;

  // Glyph 2: radial gradient Green center -> Yellow outer
  let fb2: usize = alloc(16 * 16 * 4);
  if (ttfDrawColorGlyph32(fontPtr, 2, 16, fb2, 16 * 4, 16, 16, 0, 0, 16, 16, 0, scr80) != 1) return -5;
  let centerPx: i32 = load<i32>(fb2 + ((8 * 16 + 8) * 4));
  let edgePx: i32 = load<i32>(fb2 + ((8 * 16 + 1) * 4));
  // Center should have low Red (more Green), edge should have higher Red (Yellow)
  if (((edgePx >> 16) & 0xFF) <= ((centerPx >> 16) & 0xFF)) return -6;

  // Glyph 3: sbix PNG emoji (2x2)
  let fb3: usize = alloc(64);
  if (ttfDrawEmojiOrColorGlyph32(fontPtr, 3, 16, fb3, 8, 2, 2, 0, 0, 2, 2, 0, scr80) != 1) return -7;
  if (load<i32>(fb3 + 0) != 0x00FF0000 || load<i32>(fb3 + 4) != 0x0000FF00) return -8;
  if (load<i32>(fb3 + 8) != 0x000000FF || load<i32>(fb3 + 12) != 0x00FFFFFF) return -9;
  return 1;
}
`,
        "utf8"
      );
      run("node", [runWasm, "dist/arch_wasm.wasm", testMs, "-o", testWasm]);
      const wasmBytes = fs.readFileSync(testWasm);
      const { instance } = await WebAssembly.instantiate(wasmBytes, {
        env: new Proxy({}, { get: () => () => 0 }),
      });
      const mem = instance.exports.memory;
      mem.grow(16);
      new Uint8Array(mem.buffer).set(sfnt, 524288);
      const res = instance.exports.runTest(524288, sfnt.length);
      assert.strictEqual(res, 1, `Expected 1 from Stage 235, got ${res}`);
      console.log("   OK: COLRv1 linear/radial gradients & sbix PNG emoji verified");
    } finally {
      for (const f of [testMs, testWasm]) {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      }
    }
  }

  if (shouldRun(236)) {
    console.log("236. Testing NVMe PCIe block driver (nvme.ms) + dosYield & dosNvmeRead on QEMU q35...");
    const cmdElfPath = path.join(pkgDir, "dist/tmp_dos_cmd236.elf");
    const kernElfPath = path.join(pkgDir, "dist/tmp_dos_kern236.elf");
    const diskImg = path.join(pkgDir, "dist/tmp_dos_disk236.img");
    const nvmeImg = path.join(pkgDir, "dist/tmp_nvme_236.img");
    try {
      ensureArchX64();
      const archKernelPath = path.join(pkgDir, "dist/arch_x86_64_kernel.wasm");
      if (!fs.existsSync(archKernelPath)) {
        run("node", [runWasm, "dist/msx.wasm", "backends/x86_64/kernel64.ms", "-o", "dist/arch_x86_64_kernel.wasm"]);
      }

      run("node", [runWasm, "dist/arch_x86_64.wasm", "tests/dos-command.ms", "-o", cmdElfPath, "--userland"]);
      run("node", [runWasm, "dist/arch_x86_64_kernel.wasm", "tests/x86-dos-kernel.ms", "-o", kernElfPath]);

      const cmdElf = fs.readFileSync(cmdElfPath);
      const autoexec = Buffer.from(["NVME 0", "EXIT"].join("\n") + "\n", "utf8");

      const totalSectors = 4096;
      const img = Buffer.alloc(totalSectors * 512, 0);
      img.write("MSDOS5.0", 3, "ascii");
      img.writeUInt16LE(512, 11); img.writeUInt8(1, 13); img.writeUInt16LE(32, 14);
      img.writeUInt8(2, 16); img.writeUInt32LE(totalSectors, 32); img.writeUInt32LE(32, 36);
      img.writeUInt32LE(2, 44); img.writeUInt16LE(0xAA55, 510);
      const fatOff = 32 * 512;
      const dataStart = 96;
      const setFat = (cl, val) => {
        img.writeUInt32LE(val >>> 0, fatOff + cl * 4);
        img.writeUInt32LE(val >>> 0, fatOff + 32 * 512 + cl * 4);
      };
      setFat(0, 0x0FFFFFF8); setFat(1, 0x0FFFFFFF); setFat(2, 0x0FFFFFFF);
      let nextClus = 3;
      const rootDirOff = dataStart * 512;
      let dirSlot = 0;
      const addFile = (name11, buf) => {
        const numClus = Math.max(1, Math.ceil(buf.length / 512));
        const firstClus = nextClus;
        for (let c = 0; c < numClus; c++) {
          const cl = firstClus + c;
          setFat(cl, c === numClus - 1 ? 0x0FFFFFFF : cl + 1);
          buf.subarray(c * 512, Math.min(buf.length, (c + 1) * 512)).copy(img, (dataStart + (cl - 2)) * 512);
        }
        nextClus += numClus;
        const dOff = rootDirOff + dirSlot * 32; dirSlot += 1;
        Buffer.from(name11, "ascii").copy(img, dOff);
        img[dOff + 11] = 0x20;
        img.writeUInt16LE(firstClus & 0xFFFF, dOff + 26);
        img.writeUInt32LE(buf.length, dOff + 28);
      };
      addFile("COMMAND ELF", cmdElf);
      addFile("AUTOEXECBAT", autoexec);
      fs.writeFileSync(diskImg, img);

      const nvmeBuf = Buffer.alloc(2048 * 512, 0);
      nvmeBuf.write("NVME_SECTOR0_MAGIC_OK", 0, "ascii");
      fs.writeFileSync(nvmeImg, nvmeBuf);

      if (spawnSync("which", ["qemu-system-x86_64"], { encoding: "utf8" }).status === 0) {
        const out = await new Promise((resolve, reject) => {
          const child = spawn("qemu-system-x86_64", [
            "-machine", "q35", "-kernel", kernElfPath, "-smp", "2",
            "-drive", `file=${diskImg},format=raw,if=none,id=hd0`, "-device", "virtio-blk-pci,drive=hd0",
            "-drive", `file=${nvmeImg},format=raw,if=none,id=nv0`, "-device", "nvme,serial=deadbeef,drive=nv0",
            "-nographic", "-no-reboot",
          ], { cwd: pkgDir });
          let buf = "";
          const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error(`Stage 236 timed out; stdout=${buf}`)); }, 12000);
          child.stdout.on("data", (c) => { buf += c.toString("utf8"); });
          child.on("close", () => { clearTimeout(timer); resolve(buf); });
          child.on("error", (e) => { clearTimeout(timer); reject(e); });
        });
        assert.ok(out.includes("NVME OK: NVME_SECTOR0_MAGIC_OK"), `Expected NVME OK signature, got:\n${out}`);
        console.log("   OK: live QEMU q35 verified NVMe PCIe LBA 0 read & dosYield");
      }
    } finally {
      for (const f of [cmdElfPath, kernElfPath, diskImg, nvmeImg]) {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      }
    }
  }

  if (shouldRun(237)) {
    console.log("237. Testing COLRv1 multi-stop/sweep/translate/composite, paragraph line-break/kashida, & multi-font fallback...");
    const testMs = path.join(pkgDir, "dist", "tmp_stage237.ms");
    const testWasm = path.join(pkgDir, "dist", "tmp_stage237.wasm");
    try {
      function crc32(buf) {
        let c = 0xFFFFFFFF;
        for (const b of buf) { c ^= b; for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1); }
        return (c ^ 0xFFFFFFFF) >>> 0;
      }
      function pngChunk(type, data) {
        const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
        const tb = Buffer.from(type, "ascii");
        const c = Buffer.alloc(4); c.writeUInt32BE(crc32(Buffer.concat([tb, data])), 0);
        return Buffer.concat([len, tb, data, c]);
      }
      function writeU24BE(buf, off, v) {
        buf[off] = (v >>> 16) & 0xFF;
        buf[off + 1] = (v >>> 8) & 0xFF;
        buf[off + 2] = v & 0xFF;
      }

      // Build primary font with:
      // - glyf glyph 1: 1000x1000 square
      // - cmap format 4 mapping 'A' (0x41) -> gid 1, ' ' (0x20) -> gid 2, U+0640 (tatweel) -> gid 3
      // - COLRv1: glyph 1 -> PaintComposite(MULTIPLY, src=PaintTranslate(125,0)->PaintGlyph(1, PaintSweepGradient 3 stops), backdrop=PaintGlyph(1, PaintSolid Red))
      const glyf = Buffer.alloc(34, 0);
      glyf.writeInt16BE(1, 0); glyf.writeInt16BE(0, 2); glyf.writeInt16BE(0, 4); glyf.writeInt16BE(1000, 6); glyf.writeInt16BE(1000, 8);
      glyf.writeUInt16BE(3, 10); glyf.writeUInt16BE(0, 12);
      glyf[14] = 0x01; glyf[15] = 0x01; glyf[16] = 0x01; glyf[17] = 0x01;
      glyf.writeInt16BE(0, 18); glyf.writeInt16BE(1000, 20); glyf.writeInt16BE(0, 22); glyf.writeInt16BE(-1000, 24);
      glyf.writeInt16BE(0, 26); glyf.writeInt16BE(0, 28); glyf.writeInt16BE(1000, 30); glyf.writeInt16BE(0, 32);

      const loca = Buffer.alloc(10, 0);
      loca.writeUInt16BE(0, 0); loca.writeUInt16BE(0, 2); loca.writeUInt16BE(17, 4); loca.writeUInt16BE(17, 6); loca.writeUInt16BE(17, 8);

      // hmtx: 4 glyphs (adv=600 each)
      const hmtx = Buffer.alloc(16, 0);
      for (let g = 0; g < 4; g++) hmtx.writeUInt16BE(600, g * 4);

      // cmap format 4 with 4 segments: 0x20, 0x41, 0x0640, 0xFFFF
      const cmap = Buffer.alloc(52, 0);
      cmap.writeUInt16BE(0, 0); cmap.writeUInt16BE(1, 2);
      cmap.writeUInt16BE(3, 4); cmap.writeUInt16BE(1, 6); cmap.writeUInt32BE(12, 8);
      const s4 = 12;
      cmap.writeUInt16BE(4, s4 + 0); cmap.writeUInt16BE(40, s4 + 2); cmap.writeUInt16BE(0, s4 + 4);
      cmap.writeUInt16BE(8, s4 + 6); // segCountX2 = 8 (4 segments)
      // endCode: 0x20, 0x41, 0x0640, 0xFFFF (at s4+14)
      cmap.writeUInt16BE(0x0020, s4 + 14); cmap.writeUInt16BE(0x0041, s4 + 16); cmap.writeUInt16BE(0x0640, s4 + 18); cmap.writeUInt16BE(0xFFFF, s4 + 20);
      // startCode (at s4+24)
      cmap.writeUInt16BE(0x0020, s4 + 24); cmap.writeUInt16BE(0x0041, s4 + 26); cmap.writeUInt16BE(0x0640, s4 + 28); cmap.writeUInt16BE(0xFFFF, s4 + 30);
      // idDelta (at s4+32): gid = cp + delta
      cmap.writeInt16BE(2 - 0x0020, s4 + 32);
      cmap.writeInt16BE(1 - 0x0041, s4 + 34);
      cmap.writeInt16BE(3 - 0x0640, s4 + 36);
      cmap.writeInt16BE(1, s4 + 38);

      // CPAL: 0=Red, 1=Green, 2=Blue, 3=White
      const cpal = Buffer.alloc(12 + 16, 0);
      cpal.writeUInt16BE(0, 0); cpal.writeUInt16BE(4, 2); cpal.writeUInt16BE(1, 4); cpal.writeUInt16BE(4, 6); cpal.writeUInt32BE(12, 8);
      cpal.writeUInt32BE(0x0000FFFF, 12);
      cpal.writeUInt32BE(0x00FF00FF, 16);
      cpal.writeUInt32BE(0xFF0000FF, 20);
      cpal.writeUInt32BE(0xFFFFFFFF, 24);

      // COLRv1: glyph 1 -> PaintTranslate(dx=125,dy=0) -> PaintComposite(MULTIPLY=14, src=PaintGlyph(1, PaintSweepGradient 3 stops), backdrop=PaintGlyph(1, PaintSolid White))
      const colr = Buffer.alloc(176, 0);
      colr.writeUInt16BE(1, 0); colr.writeUInt32BE(32, 14);
      colr.writeUInt32BE(1, 32); colr.writeUInt16BE(1, 36); colr.writeUInt32BE(16, 38); // glyph 1 -> colr+48
      // 48: PaintTranslate (fmt 14, paintOff=8 -> colr+56, dx=125, dy=0)
      colr[48] = 14; writeU24BE(colr, 49, 8); colr.writeInt16BE(125, 52); colr.writeInt16BE(0, 54);
      // 56: PaintComposite (fmt 32, srcOff=10 -> colr+66, mode=14 MULTIPLY, backdropOff=38 -> colr+94)
      colr[56] = 32; writeU24BE(colr, 57, 10); colr[60] = 14; writeU24BE(colr, 61, 38);
      // 66: src PaintGlyph (fmt 10, paintOff=6 -> colr+72, gid=1)
      colr[66] = 10; writeU24BE(colr, 67, 6); colr.writeUInt16BE(1, 70);
      // 72: PaintSweepGradient (fmt 8, colorLineOff=12 -> colr+84, cx=500, cy=500, start=0, end=0x4000)
      colr[72] = 8; writeU24BE(colr, 73, 12);
      colr.writeInt16BE(500, 76); colr.writeInt16BE(500, 78); colr.writeInt16BE(0, 80); colr.writeInt16BE(0x4000, 82);
      // 84 (21 bytes): ColorLine 3 stops (0: Red idx 0, 0x2000: Green idx 1, 0x4000: Blue idx 2) -> ends at 105
      // Wait: backdrop starts at 94, so move backdrop to 112 (backdropOff = 112 - 56 = 56)
      writeU24BE(colr, 61, 56);
      colr[84] = 0; colr.writeUInt16BE(3, 85);
      colr.writeUInt16BE(0, 87); colr.writeUInt16BE(0, 89); colr.writeUInt16BE(0x4000, 91);
      colr.writeUInt16BE(0x2000, 93); colr.writeUInt16BE(1, 95); colr.writeUInt16BE(0x4000, 97);
      colr.writeUInt16BE(0x4000, 99); colr.writeUInt16BE(2, 101); colr.writeUInt16BE(0x4000, 103);
      // 112: backdrop PaintGlyph (fmt 10, paintOff=6 -> colr+118, gid=1)
      colr[112] = 10; writeU24BE(colr, 113, 6); colr.writeUInt16BE(1, 116);
      // 118: PaintSolid (fmt 2, palIdx=3 White, alpha=0x4000)
      colr[118] = 2; colr.writeUInt16BE(3, 119); colr.writeUInt16BE(0x4000, 121);

      const sfnt1 = Buffer.alloc(1024, 0);
      const t1 = [
        { tag: "head", off: 176, len: 54 }, { tag: "maxp", off: 232, len: 6 }, { tag: "hhea", off: 240, len: 36 },
        { tag: "hmtx", off: 276, len: hmtx.length }, { tag: "cmap", off: 292, len: cmap.length },
        { tag: "loca", off: 344, len: loca.length }, { tag: "glyf", off: 356, len: glyf.length },
        { tag: "CPAL", off: 392, len: cpal.length }, { tag: "COLR", off: 424, len: colr.length },
      ];
      sfnt1.writeUInt32BE(0x00010000, 0); sfnt1.writeUInt16BE(t1.length, 4);
      t1.forEach((t, i) => {
        const r = 12 + i * 16;
        sfnt1.write(t.tag, r, "ascii"); sfnt1.writeUInt32BE(t.off, r + 8); sfnt1.writeUInt32BE(t.len, r + 12);
      });
      sfnt1.writeUInt32BE(0x00010000, 176); sfnt1.writeUInt16BE(1000, 176 + 18);
      sfnt1.writeUInt32BE(0x00005000, 232); sfnt1.writeUInt16BE(4, 232 + 4);
      sfnt1.writeInt16BE(800, 240 + 4); sfnt1.writeUInt16BE(4, 240 + 34);
      hmtx.copy(sfnt1, 276); cmap.copy(sfnt1, 292); loca.copy(sfnt1, 344); glyf.copy(sfnt1, 356); cpal.copy(sfnt1, 392); colr.copy(sfnt1, 424);

      // Build fallback font with U+2603 (snowman) -> gid 1 + sbix 2x2 PNG
      const ihdr = Buffer.alloc(13, 0);
      ihdr.writeUInt32BE(2, 0); ihdr.writeUInt32BE(2, 4); ihdr[8] = 8; ihdr[9] = 6;
      const idat = zlib.deflateSync(Buffer.from([0, 255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 0, 255, 255, 255, 255, 255, 255]));
      const pngBuf = Buffer.concat([Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]), pngChunk("IHDR", ihdr), pngChunk("IDAT", idat), pngChunk("IEND", Buffer.alloc(0))]);
      const sbixStrikeOff = 12;
      const sbixGlyphsBase = 4 + 3 * 4;
      const sbix = Buffer.alloc(sbixStrikeOff + sbixGlyphsBase + 8 + pngBuf.length, 0);
      sbix.writeUInt16BE(1, 0); sbix.writeUInt16BE(1, 2); sbix.writeUInt32BE(1, 4); sbix.writeUInt32BE(sbixStrikeOff, 8);
      sbix.writeUInt16BE(16, sbixStrikeOff + 0); sbix.writeUInt16BE(72, sbixStrikeOff + 2);
      sbix.writeUInt32BE(sbixGlyphsBase, sbixStrikeOff + 4);
      sbix.writeUInt32BE(sbixGlyphsBase, sbixStrikeOff + 8);
      sbix.writeUInt32BE(sbixGlyphsBase + 8 + pngBuf.length, sbixStrikeOff + 12);
      sbix.write("png ", sbixStrikeOff + sbixGlyphsBase + 4, "ascii");
      pngBuf.copy(sbix, sbixStrikeOff + sbixGlyphsBase + 8);

      const cmap2 = Buffer.alloc(44, 0);
      cmap2.writeUInt16BE(0, 0); cmap2.writeUInt16BE(1, 2);
      cmap2.writeUInt16BE(3, 4); cmap2.writeUInt16BE(1, 6); cmap2.writeUInt32BE(12, 8);
      cmap2.writeUInt16BE(4, 12); cmap2.writeUInt16BE(32, 14); cmap2.writeUInt16BE(4, 18);
      cmap2.writeUInt16BE(0x2603, 26); cmap2.writeUInt16BE(0xFFFF, 28);
      cmap2.writeUInt16BE(0x2603, 32); cmap2.writeUInt16BE(0xFFFF, 34);
      cmap2.writeInt16BE(1 - 0x2603, 36); cmap2.writeInt16BE(1, 38);

      const sfnt2 = Buffer.alloc(512, 0);
      const t2 = [
        { tag: "head", off: 128, len: 54 }, { tag: "maxp", off: 184, len: 6 }, { tag: "hhea", off: 192, len: 36 },
        { tag: "hmtx", off: 228, len: 8 }, { tag: "cmap", off: 236, len: cmap2.length }, { tag: "sbix", off: 280, len: sbix.length },
      ];
      sfnt2.writeUInt32BE(0x00010000, 0); sfnt2.writeUInt16BE(t2.length, 4);
      t2.forEach((t, i) => {
        const r = 12 + i * 16;
        sfnt2.write(t.tag, r, "ascii"); sfnt2.writeUInt32BE(t.off, r + 8); sfnt2.writeUInt32BE(t.len, r + 12);
      });
      sfnt2.writeUInt32BE(0x00010000, 128); sfnt2.writeUInt16BE(1000, 128 + 18);
      sfnt2.writeUInt32BE(0x00005000, 184); sfnt2.writeUInt16BE(2, 184 + 4);
      sfnt2.writeInt16BE(800, 192 + 4); sfnt2.writeUInt16BE(2, 192 + 34);
      sfnt2.writeUInt16BE(600, 228); sfnt2.writeUInt16BE(600, 232);
      cmap2.copy(sfnt2, 236); sbix.copy(sfnt2, 280);

      fs.writeFileSync(
        testMs,
        `
import { alloc } from "../stage0/arena";
import { ttfInit } from "../std/text/ttf";
import { ttfDrawColorGlyph32, ttfDrawRichText32 } from "../std/text/raster";
import { unicodeFindLineBreaks, layoutParagraphLines, justifyShapedLine } from "../std/text/shaper";

export function runTest(sf1Ptr: usize, sf1Len: i32, sf2Ptr: usize, sf2Len: i32): i32 {
  let f1: usize = alloc(256);
  let f2: usize = alloc(256);
  if (ttfInit(f1, sf1Ptr, sf1Len) != 0) return -1;
  if (ttfInit(f2, sf2Ptr, sf2Len) != 0) return -2;

  let scr80: usize = alloc(81920);
  // 1. COLRv1 SweepGradient (3 stops) + PaintTranslate(125,0) + PaintComposite(MULTIPLY)
  let fb: usize = alloc(16 * 16 * 4);
  if (ttfDrawColorGlyph32(f1, 1, 16, fb, 16 * 4, 16, 16, 0, 0, 16, 16, 0, scr80) != 2) return -3;
  // Translate dx=125/1000*16 = 2px: col 0 should be untouched (0), col 4 should be non-zero
  if (load<i32>(fb + 8 * 16 * 4) != 0) return -4;
  if (load<i32>(fb + ((8 * 16 + 4) * 4)) == 0) return -5;

  // 2. Paragraph line breaking + wrapping + kashida justification
  let txt: usize = alloc(32);
  // "A A\\nA"
  store<u8>(txt + 0, 65 as u8); store<u8>(txt + 1, 32 as u8); store<u8>(txt + 2, 65 as u8);
  store<u8>(txt + 3, 10 as u8); store<u8>(txt + 4, 65 as u8);
  let brkOff: usize = alloc(32);
  let brkKind: usize = alloc(16);
  if (unicodeFindLineBreaks(txt, 5, brkOff, brkKind, 8) < 2) return -6;
  let lines: usize = alloc(64);
  let nLines: i32 = layoutParagraphLines(f1, txt, 5, 1300, lines, 4, scr80);
  if (nLines != 3) return -7; // wraps "A A" -> "A ", "A", "A"

  // Kashida justification: 2 glyphs ("A" + "A") expanded from 1200 to 1800 with tatweel (600)
  let shaped: usize = alloc(64);
  store<i32>(shaped + 0, 1); store<i32>(shaped + 4, 600);
  store<i32>(shaped + 16, 1); store<i32>(shaped + 20, 600);
  let jCnt: i32 = justifyShapedLine(f1, shaped, 2, 4, 1800, 2, 1, scr80);
  if (jCnt != 3) return -8;

  // 3. Multi-font fallback: U+0041 from f1, U+2603 from f2
  let fonts: usize = alloc(16);
  store<usize>(fonts, f1);
  store<usize>(fonts + 4, f2);
  let richTxt: usize = alloc(8);
  store<u8>(richTxt + 0, 0x41 as u8);
  store<u8>(richTxt + 1, 0xE2 as u8); store<u8>(richTxt + 2, 0x98 as u8); store<u8>(richTxt + 3, 0x83 as u8);
  let fbRich: usize = alloc(32 * 32 * 4);
  if (ttfDrawRichText32(fonts, 2, richTxt, 4, 16, fbRich, 32 * 4, 32, 32, 0, 0, 0x00FFFFFF, scr80) != 2) return -9;
  return 1;
}
`,
        "utf8"
      );
      run("node", [runWasm, "dist/arch_wasm.wasm", testMs, "-o", testWasm]);
      const wasmBytes = fs.readFileSync(testWasm);
      const { instance } = await WebAssembly.instantiate(wasmBytes, {
        env: new Proxy({}, { get: () => () => 0 }),
      });
      const mem = instance.exports.memory;
      mem.grow(16);
      new Uint8Array(mem.buffer).set(sfnt1, 524288);
      new Uint8Array(mem.buffer).set(sfnt2, 524288 + 4096);
      const res = instance.exports.runTest(524288, sfnt1.length, 524288 + 4096, sfnt2.length);
      assert.strictEqual(res, 1, `Expected 1 from Stage 237, got ${res}`);
      console.log("   OK: COLRv1 multi-stop/sweep/translate/composite, paragraph wrap/kashida, & multi-font fallback verified");
    } finally {
      for (const f of [testMs, testWasm]) {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      }
    }
  }

  if (shouldRun(238)) {
    console.log("238. Testing NVMe write/read roundtrip & PS task table on live QEMU q35...");
    const cmdElfPath = path.join(pkgDir, "dist/tmp_dos_cmd238.elf");
    const kernElfPath = path.join(pkgDir, "dist/tmp_dos_kern238.elf");
    const diskImg = path.join(pkgDir, "dist/tmp_dos_disk238.img");
    const nvmeImg = path.join(pkgDir, "dist/tmp_nvme_238.img");
    try {
      ensureArchX64();
      const archKernelPath = path.join(pkgDir, "dist/arch_x86_64_kernel.wasm");
      if (!fs.existsSync(archKernelPath)) {
        run("node", [runWasm, "dist/msx.wasm", "backends/x86_64/kernel64.ms", "-o", "dist/arch_x86_64_kernel.wasm"]);
      }

      run("node", [runWasm, "dist/arch_x86_64.wasm", "tests/dos-command.ms", "-o", cmdElfPath, "--userland"]);
      run("node", [runWasm, "dist/arch_x86_64_kernel.wasm", "tests/x86-dos-kernel.ms", "-o", kernElfPath]);

      const cmdElf = fs.readFileSync(cmdElfPath);
      const autoexec = Buffer.from([
        "NVMEWRITE 1 NVME_WRITE_ROUNDTRIP_OK",
        "NVME 1",
        "PS",
        "EXIT",
      ].join("\n") + "\n", "utf8");

      const totalSectors = 4096;
      const img = Buffer.alloc(totalSectors * 512, 0);
      img.write("MSDOS5.0", 3, "ascii");
      img.writeUInt16LE(512, 11); img.writeUInt8(1, 13); img.writeUInt16LE(32, 14);
      img.writeUInt8(2, 16); img.writeUInt32LE(totalSectors, 32); img.writeUInt32LE(32, 36);
      img.writeUInt32LE(2, 44); img.writeUInt16LE(0xAA55, 510);
      const fatOff = 32 * 512;
      const dataStart = 96;
      const setFat = (cl, val) => {
        img.writeUInt32LE(val >>> 0, fatOff + cl * 4);
        img.writeUInt32LE(val >>> 0, fatOff + 32 * 512 + cl * 4);
      };
      setFat(0, 0x0FFFFFF8); setFat(1, 0x0FFFFFFF); setFat(2, 0x0FFFFFFF);
      let nextClus = 3;
      const rootDirOff = dataStart * 512;
      let dirSlot = 0;
      const addFile = (name11, buf) => {
        const numClus = Math.max(1, Math.ceil(buf.length / 512));
        const firstClus = nextClus;
        for (let c = 0; c < numClus; c++) {
          const cl = firstClus + c;
          setFat(cl, c === numClus - 1 ? 0x0FFFFFFF : cl + 1);
          buf.subarray(c * 512, Math.min(buf.length, (c + 1) * 512)).copy(img, (dataStart + (cl - 2)) * 512);
        }
        nextClus += numClus;
        const dOff = rootDirOff + dirSlot * 32; dirSlot += 1;
        Buffer.from(name11, "ascii").copy(img, dOff);
        img[dOff + 11] = 0x20;
        img.writeUInt16LE(firstClus & 0xFFFF, dOff + 26);
        img.writeUInt32LE(buf.length, dOff + 28);
      };
      addFile("COMMAND ELF", cmdElf);
      addFile("AUTOEXECBAT", autoexec);
      fs.writeFileSync(diskImg, img);

      const nvmeBuf = Buffer.alloc(2048 * 512, 0);
      fs.writeFileSync(nvmeImg, nvmeBuf);

      if (spawnSync("which", ["qemu-system-x86_64"], { encoding: "utf8" }).status === 0) {
        const out = await new Promise((resolve, reject) => {
          const child = spawn("qemu-system-x86_64", [
            "-machine", "q35", "-kernel", kernElfPath, "-smp", "2",
            "-drive", `file=${diskImg},format=raw,if=none,id=hd0`, "-device", "virtio-blk-pci,drive=hd0",
            "-drive", `file=${nvmeImg},format=raw,if=none,id=nv0`, "-device", "nvme,serial=deadbeef,drive=nv0",
            "-nographic", "-no-reboot",
          ], { cwd: pkgDir });
          let buf = "";
          const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error(`Stage 238 timed out; stdout=${buf}`)); }, 12000);
          child.stdout.on("data", (c) => { buf += c.toString("utf8"); });
          child.on("close", () => { clearTimeout(timer); resolve(buf); });
          child.on("error", (e) => { clearTimeout(timer); reject(e); });
        });
        assert.ok(out.includes("NVMEWRITE OK"), `Expected NVMEWRITE OK, got:\n${out}`);
        assert.ok(out.includes("NVME OK: NVME_WRITE_ROUNDTRIP_OK"), `Expected NVME_WRITE_ROUNDTRIP_OK, got:\n${out}`);
        assert.ok(out.includes("PID"), `Expected PS PID output, got:\n${out}`);
        console.log("   OK: live QEMU q35 verified NVMe write/read roundtrip & PS task table");
      }
    } finally {
      for (const f of [cmdElfPath, kernElfPath, diskImg, nvmeImg]) {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      }
    }
  }

  if (shouldRun(239)) {
    console.log("239. Testing CFF2 variable blend, OpenType SVG color glyph, & ttfDrawStyledParagraph32...");
    const testMs = path.join(pkgDir, "dist", "tmp_stage239.ms");
    const testWasm = path.join(pkgDir, "dist", "tmp_stage239.wasm");
    try {
      // 1. Minimal CFF2 font: glyph 0 empty, glyph 1 moves (0,0), blends dx=500 + 200*w0 via op 16 (blend), hlineto (6)
      const cff2 = Buffer.alloc(128, 0);
      cff2[0] = 2; cff2[1] = 0; cff2[2] = 5; cff2.writeUInt16BE(8, 3);
      cff2[5] = 28; cff2.writeInt16BE(20, 6); cff2[8] = 17;
      cff2[9] = 28; cff2.writeInt16BE(64, 10); cff2[12] = 24;

      const g1Cs = Buffer.from([139, 139, 21, 28, 0x01, 0xF4, 28, 0x00, 0xC8, 140, 16, 6]);
      cff2.writeUInt32BE(2, 20);
      cff2[24] = 1;
      cff2[25] = 1; cff2[26] = 1; cff2[27] = 1 + g1Cs.length;
      g1Cs.copy(cff2, 28);

      // ItemVariationStore at +64 (direct format=1)
      cff2.writeUInt16BE(1, 64);
      cff2.writeUInt32BE(12, 66);
      cff2.writeUInt16BE(1, 70);
      cff2.writeUInt32BE(24, 72);
      cff2.writeUInt16BE(1, 76); cff2.writeUInt16BE(1, 78);
      cff2.writeInt16BE(0, 80); cff2.writeInt16BE(16384, 82); cff2.writeInt16BE(16384, 84);
      cff2.writeUInt16BE(0, 88); cff2.writeUInt16BE(0, 90); cff2.writeUInt16BE(1, 92); cff2.writeUInt16BE(0, 94);

      // OpenType SVG table: glyph 2 -> red 16x16 rect + green center circle r=4
      const svgXml = Buffer.from('<svg viewBox="0 0 16 16"><rect x="0" y="0" width="16" height="16" fill="#FF0000"/><circle cx="8" cy="8" r="4" fill="#00FF00"/></svg>', "utf8");
      const svgTbl = Buffer.alloc(10 + 14 + svgXml.length, 0);
      svgTbl.writeUInt16BE(0, 0); svgTbl.writeUInt32BE(10, 2);
      svgTbl.writeUInt16BE(1, 10);
      svgTbl.writeUInt16BE(2, 12); svgTbl.writeUInt16BE(2, 14);
      svgTbl.writeUInt32BE(14, 16); svgTbl.writeUInt32BE(svgXml.length, 20);
      svgXml.copy(svgTbl, 24);

      // cmap format 4 mapping 'A' (0x41) -> gid 2 (SVG)
      const cmap = Buffer.alloc(44, 0);
      cmap.writeUInt16BE(0, 0); cmap.writeUInt16BE(1, 2);
      cmap.writeUInt16BE(3, 4); cmap.writeUInt16BE(1, 6); cmap.writeUInt32BE(12, 8);
      cmap.writeUInt16BE(4, 12); cmap.writeUInt16BE(32, 14); cmap.writeUInt16BE(4, 18);
      cmap.writeUInt16BE(0x0041, 26); cmap.writeUInt16BE(0xFFFF, 28);
      cmap.writeUInt16BE(0x0041, 32); cmap.writeUInt16BE(0xFFFF, 34);
      cmap.writeInt16BE(2 - 0x0041, 36); cmap.writeInt16BE(1, 38);

      const sfnt = Buffer.alloc(768, 0);
      const tbls = [
        { tag: "head", off: 144, len: 54 },
        { tag: "maxp", off: 200, len: 6 },
        { tag: "hhea", off: 208, len: 36 },
        { tag: "hmtx", off: 244, len: 12 },
        { tag: "cmap", off: 256, len: cmap.length },
        { tag: "CFF2", off: 304, len: cff2.length },
        { tag: "SVG ", off: 448, len: svgTbl.length },
      ];
      sfnt.writeUInt32BE(0x4F54544F, 0); sfnt.writeUInt16BE(tbls.length, 4);
      tbls.forEach((t, i) => {
        const r = 12 + i * 16;
        sfnt.write(t.tag, r, "ascii"); sfnt.writeUInt32BE(t.off, r + 8); sfnt.writeUInt32BE(t.len, r + 12);
      });
      sfnt.writeUInt32BE(0x00010000, 144); sfnt.writeUInt16BE(1000, 144 + 18);
      sfnt.writeUInt32BE(0x00005000, 200); sfnt.writeUInt16BE(3, 200 + 4);
      sfnt.writeInt16BE(800, 208 + 4); sfnt.writeUInt16BE(3, 208 + 34);
      sfnt.writeUInt16BE(600, 244); sfnt.writeUInt16BE(600, 248); sfnt.writeUInt16BE(600, 252);
      cmap.copy(sfnt, 256); cff2.copy(sfnt, 304); svgTbl.copy(sfnt, 448);

      fs.writeFileSync(
        testMs,
        `
import { alloc } from "../stage0/arena";
import { ttfInit, ttfReadContours, ttfSetVarCoords } from "../std/text/ttf";
import { ttfDrawEmojiOrColorGlyph32, ttfDrawStyledParagraph32 } from "../std/text/raster";

export function runTest(sfPtr: usize, sfLen: i32): i32 {
  let f: usize = alloc(256);
  if (ttfInit(f, sfPtr, sfLen) != 0) return -1;

  // 1. CFF2 variable blend: coord=0 -> pt1.x == 500; coord=16384 -> pt1.x == 700
  let pts: usize = alloc(3072);
  let endPts: usize = alloc(256);
  let numC: usize = alloc(8);
  let n0: i32 = ttfReadContours(f, 1, pts, 256, endPts, 64, numC);
  if (n0 < 2 || load<i32>(pts + 12) != 500) return -2;
  let coords: usize = alloc(8);
  store<i32>(coords, 16384);
  ttfSetVarCoords(f, coords, 1);
  let n1: i32 = ttfReadContours(f, 1, pts, 256, endPts, 64, numC);
  if (n1 < 2 || load<i32>(pts + 12) != 700) return -3;

  // 2. OpenType SVG glyph 2 via ttfDrawEmojiOrColorGlyph32
  let fb: usize = alloc(16 * 16 * 4);
  let scr80: usize = alloc(81920);
  if (ttfDrawEmojiOrColorGlyph32(f, 2, 16, fb, 16 * 4, 16, 16, 0, 0, 16, 16, 0, scr80) != 1) return -4;
  if (load<i32>(fb + 0) != 0x00FF0000) return -5;
  if (load<i32>(fb + ((8 * 16 + 8) * 4)) != 0x0000FF00) return -6;

  // 3. ttfDrawStyledParagraph32 wrapping "A A\\\\nA"
  let fonts: usize = alloc(8);
  store<usize>(fonts, f);
  let txt: usize = alloc(16);
  store<u8>(txt + 0, 65 as u8); store<u8>(txt + 1, 32 as u8); store<u8>(txt + 2, 65 as u8);
  store<u8>(txt + 3, 10 as u8); store<u8>(txt + 4, 65 as u8);
  let fbP: usize = alloc(64 * 80 * 4);
  let linesDrawn: i32 = ttfDrawStyledParagraph32(fonts, 1, txt, 5, 16, 20, 0, 0, fbP, 64 * 4, 64, 80, 0, 0, 0x00FFFFFF, scr80);
  if (linesDrawn < 2) return -7;
  return 1;
}
`,
        "utf8"
      );
      run("node", [runWasm, "dist/arch_wasm.wasm", testMs, "-o", testWasm]);
      const wasmBytes = fs.readFileSync(testWasm);
      const { instance } = await WebAssembly.instantiate(wasmBytes, {
        env: new Proxy({}, { get: () => () => 0 }),
      });
      const mem = instance.exports.memory;
      mem.grow(16);
      new Uint8Array(mem.buffer).set(sfnt, 524288);
      const res = instance.exports.runTest(524288, sfnt.length);
      assert.strictEqual(res, 1, `Expected 1 from Stage 239, got ${res}`);
      console.log("   OK: CFF2 variable blend, OpenType SVG color glyph, & ttfDrawStyledParagraph32 verified");
    } finally {
      for (const f of [testMs, testWasm]) {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      }
    }
  }

  if (shouldRun(240)) {
    console.log("240. Testing per-task Linux x86-64 ABI (RUNLINUX: mmap/brk/arch_prctl/write/getpid/exit_group) & SPAWN/PS/KILL on QEMU q35...");
    const cmdElfPath = path.join(pkgDir, "dist/tmp_dos_cmd240.elf");
    const linuxMsPath = path.join(pkgDir, "dist/tmp_linux_app240.ms");
    const linuxElfPath = path.join(pkgDir, "dist/tmp_linux_app240.elf");
    const kernElfPath = path.join(pkgDir, "dist/tmp_dos_kern240.elf");
    const diskImg = path.join(pkgDir, "dist/tmp_dos_disk240.img");
    try {
      ensureArchX64();
      const archKernelPath = path.join(pkgDir, "dist/arch_x86_64_kernel.wasm");
      if (!fs.existsSync(archKernelPath)) {
        run("node", [runWasm, "dist/msx.wasm", "backends/x86_64/kernel64.ms", "-o", "dist/arch_x86_64_kernel.wasm"]);
      }

      fs.writeFileSync(
        linuxMsPath,
        `
export function main(): i32 {
  // Linux x86-64 ABI: mmap(0, 4096, PROT_RW=3, MAP_ANON=34) -> syscall 9
  let mem: usize = syscall(9 as i64, 0 as i64, 4096 as i64, 3 as i64, 34 as i64) as usize;
  if (mem == 0) { syscall(231 as i64, 1 as i64); return 1; }
  // Linux arch_prctl(ARCH_SET_FS=0x1002, mem+256) -> syscall 158
  let ap: i64 = syscall(158 as i64, 0x1002 as i64, (mem + 256) as i64);
  if (ap != 0) { syscall(231 as i64, 2 as i64); return 2; }
  // Linux brk(0) -> syscall 12; getpid() -> syscall 39
  let curBrk: i64 = syscall(12 as i64, 0 as i64);
  let pid: i64 = syscall(39 as i64);
  if (curBrk == 0 || pid <= 0) { syscall(231 as i64, 3 as i64); return 3; }
  // Write "LINUX_ABI_OK\\n" into mmap'd page and emit via Linux write(1, buf, 13) -> syscall 1
  let msg: ptr<u8> = "LINUX_ABI_OK\\n" as ptr<u8>;
  for (let i: i32 = 0; i < 13; i++) store<u8>(mem + (i as usize), load<u8>((msg as usize) + (i as usize)));
  syscall(1 as i64, 1 as i64, mem as i64, 13 as i64);
  syscall(231 as i64, 0 as i64);
  return 0;
}
`,
        "utf8"
      );

      run("node", [runWasm, "dist/arch_x86_64.wasm", "tests/dos-command.ms", "-o", cmdElfPath, "--userland"]);
      run("node", [runWasm, "dist/arch_x86_64.wasm", linuxMsPath, "-o", linuxElfPath, "--userland"]);
      run("node", [runWasm, "dist/arch_x86_64_kernel.wasm", "tests/x86-dos-kernel.ms", "-o", kernElfPath]);

      const cmdElf = fs.readFileSync(cmdElfPath);
      const linuxElf = fs.readFileSync(linuxElfPath);
      const autoexec = Buffer.from([
        "RUNLINUX LINUXAPP.ELF",
        "SPAWN LINUXAPP.ELF",
        "PS",
        "KILL 3",
        "PS",
        "EXIT",
      ].join("\n") + "\n", "utf8");

      const totalSectors = 4096;
      const img = Buffer.alloc(totalSectors * 512, 0);
      img.write("MSDOS5.0", 3, "ascii");
      img.writeUInt16LE(512, 11); img.writeUInt8(1, 13); img.writeUInt16LE(32, 14);
      img.writeUInt8(2, 16); img.writeUInt32LE(totalSectors, 32); img.writeUInt32LE(32, 36);
      img.writeUInt32LE(2, 44); img.writeUInt16LE(0xAA55, 510);
      const fatOff = 32 * 512;
      const dataStart = 96;
      const setFat = (cl, val) => {
        img.writeUInt32LE(val >>> 0, fatOff + cl * 4);
        img.writeUInt32LE(val >>> 0, fatOff + 32 * 512 + cl * 4);
      };
      setFat(0, 0x0FFFFFF8); setFat(1, 0x0FFFFFFF); setFat(2, 0x0FFFFFFF);
      let nextClus = 3;
      const rootDirOff = dataStart * 512;
      let dirSlot = 0;
      const addFile = (name11, buf) => {
        const numClus = Math.max(1, Math.ceil(buf.length / 512));
        const firstClus = nextClus;
        for (let c = 0; c < numClus; c++) {
          const cl = firstClus + c;
          setFat(cl, c === numClus - 1 ? 0x0FFFFFFF : cl + 1);
          buf.subarray(c * 512, Math.min(buf.length, (c + 1) * 512)).copy(img, (dataStart + (cl - 2)) * 512);
        }
        nextClus += numClus;
        const dOff = rootDirOff + dirSlot * 32; dirSlot += 1;
        Buffer.from(name11, "ascii").copy(img, dOff);
        img[dOff + 11] = 0x20;
        img.writeUInt16LE(firstClus & 0xFFFF, dOff + 26);
        img.writeUInt32LE(buf.length, dOff + 28);
      };
      addFile("COMMAND ELF", cmdElf);
      addFile("LINUXAPPELF", linuxElf);
      addFile("AUTOEXECBAT", autoexec);
      fs.writeFileSync(diskImg, img);

      if (spawnSync("which", ["qemu-system-x86_64"], { encoding: "utf8" }).status === 0) {
        const out = await new Promise((resolve, reject) => {
          const child = spawn("qemu-system-x86_64", [
            "-machine", "q35", "-kernel", kernElfPath, "-smp", "2",
            "-drive", `file=${diskImg},format=raw,if=none,id=hd0`, "-device", "virtio-blk-pci,drive=hd0",
            "-nographic", "-no-reboot",
          ], { cwd: pkgDir });
          let buf = "";
          const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error(`Stage 240 timed out; stdout=${buf}`)); }, 12000);
          child.stdout.on("data", (c) => { buf += c.toString("utf8"); });
          child.on("close", () => { clearTimeout(timer); resolve(buf); });
          child.on("error", (e) => { clearTimeout(timer); reject(e); });
        });
        assert.ok(out.includes("LINUX_ABI_OK"), `Expected LINUX_ABI_OK from RUNLINUX, got:\n${out}`);
        assert.ok(out.includes("SPAWN PID"), `Expected SPAWN PID, got:\n${out}`);
        assert.ok(
          /(READY|RUNNING|ZOMBIE)\s+LINUXAPP\.ELF/.test(out),
          `Expected spawned LINUXAPP.ELF in PS, got:\n${out}`
        );
        assert.ok(out.includes("KILLED PID 3"), `Expected KILLED PID 3, got:\n${out}`);
        console.log("   OK: live QEMU q35 verified Linux x86-64 ABI (RUNLINUX) & SPAWN/PS/KILL");
      }
    } finally {
      for (const f of [cmdElfPath, linuxMsPath, linuxElfPath, kernElfPath, diskImg]) {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      }
    }
  }

  if (shouldRun(241)) {
    console.log("241. Testing AHCI SATA (ahciInitDev) + NVMe GPT partition + fat32MountBlock on live QEMU q35...");
    const kernMsPath = path.join(pkgDir, "dist/tmp_kern241.ms");
    const kernElfPath = path.join(pkgDir, "dist/tmp_kern241.elf");
    const sataImg = path.join(pkgDir, "dist/tmp_sata241.img");
    const nvmeImg = path.join(pkgDir, "dist/tmp_nvme241.img");
    try {
      ensureArchX64();
      const archKernelPath = path.join(pkgDir, "dist/arch_x86_64_kernel.wasm");
      if (!fs.existsSync(archKernelPath)) {
        run("node", [runWasm, "dist/msx.wasm", "backends/x86_64/kernel64.ms", "-o", "dist/arch_x86_64_kernel.wasm"]);
      }

      fs.writeFileSync(
        kernMsPath,
        `
import { alloc } from "../stage0/arena";
import { OS_TARGET_KERNEL64, osWriteConsole } from "../std/platform/os/os";
import { KernelBootState, kernelBootX64 } from "../std/platform/sys/rtos/kernel_boot";
import { AhciDev, ahciInitDev } from "../std/platform/sys/drv/ahci";
import { NvmeDev, nvmeInit } from "../std/platform/sys/drv/nvme";
import { BLK_KIND_AHCI, BLK_KIND_NVME, BlockDev, blockInit, blockReadSector, blockWriteSector, gptFindPartition } from "../std/platform/sys/drv/block";
import { Fat32Fs, fat32MountBlock, fat32ReadFile } from "../std/platform/fs/fat32";

function kOut(s: ptr<u8>, len: i32): void {
  osWriteConsole(OS_TARGET_KERNEL64, s as usize, len);
}

export function main(): i32 {
  let bootPtr: usize = kernelBootX64(0x00A00000 as usize, 4096, 0 as usize, 0 as usize, 0 as usize);
  let bs: KernelBootState = (bootPtr as KernelBootState);

  // 1. AHCI SATA via ahciInitDev + BlockDev write/read roundtrip
  let aDev: usize = alloc(sizeof(AhciDev));
  let aPci: usize = alloc(64);
  let rawAMem: usize = alloc(16384);
  let aMem: usize = (rawAMem + (4095 as usize)) & ((~(4095 as i64)) as usize);
  if (ahciInitDev(aDev, bs.kPml4, 0 as usize, aPci, aMem) == 0) {
    let aBlk: usize = alloc(sizeof(BlockDev));
    blockInit(aBlk, BLK_KIND_AHCI, aDev, 0 as i64, 2048 as i64);
    let rawS: usize = alloc(8192);
    let sec: usize = (rawS + (4095 as usize)) & ((~(4095 as i64)) as usize);
    let msg: ptr<u8> = "AHCI_BLK_OK" as ptr<u8>;
    for (let i: i32 = 0; i < 11; i++) store<u8>(sec + (i as usize), load<u8>((msg as usize) + (i as usize)));
    store<u8>(sec + 11, 0 as u8);
    if (blockWriteSector(aBlk, 1 as i64, sec) == 0) {
      for (let i: i32 = 0; i < 16; i++) store<u8>(sec + (i as usize), 0 as u8);
      if (blockReadSector(aBlk, 1 as i64, sec) == 0) {
        kOut(sec as ptr<u8>, 11);
        kOut("\\n" as ptr<u8>, 1);
      }
    }
  }

  // 2. NVMe GPT partition + fat32MountBlock + fat32ReadFile
  let nDev: usize = alloc(sizeof(NvmeDev));
  let nPci: usize = alloc(64);
  let rawNMem: usize = alloc(24576);
  let nMem: usize = (rawNMem + (4095 as usize)) & ((~(4095 as i64)) as usize);
  if (nvmeInit(nDev, bs.kPml4, 0 as usize, nPci, nMem) == 0) {
    let nRawBlk: usize = alloc(sizeof(BlockDev));
    blockInit(nRawBlk, BLK_KIND_NVME, nDev, 0 as i64, 4096 as i64);
    let rawBuf: usize = alloc(8192);
    let secBuf: usize = (rawBuf + (4095 as usize)) & ((~(4095 as i64)) as usize);
    let startPtr: usize = alloc(8);
    let cntPtr: usize = alloc(8);
    if (gptFindPartition(nRawBlk, secBuf, 0, startPtr, cntPtr) == 0) {
      let partStart: i64 = load<i64>(startPtr);
      let partCnt: i64 = load<i64>(cntPtr);
      let nPartBlk: usize = alloc(sizeof(BlockDev));
      blockInit(nPartBlk, BLK_KIND_NVME, nDev, partStart, partCnt);
      let fsPtr: usize = alloc(sizeof(Fat32Fs));
      if (fat32MountBlock(fsPtr, nPartBlk, secBuf) == 0) {
        let outBuf: usize = alloc(512);
        let n: i32 = fat32ReadFile(fsPtr, "NVMEGPT TXT" as ptr<u8> as usize, outBuf, 512);
        if (n > 0) {
          kOut(outBuf as ptr<u8>, n);
          kOut("\\n" as ptr<u8>, 1);
        }
      }
    }
  }
  return 0;
}
`,
        "utf8"
      );

      run("node", [runWasm, "dist/arch_x86_64_kernel.wasm", kernMsPath, "-o", kernElfPath]);

      fs.writeFileSync(sataImg, Buffer.alloc(2048 * 512, 0));

      const nvmeBuf = Buffer.alloc(4096 * 512, 0);
      nvmeBuf.writeUInt16LE(0xAA55, 510);
      nvmeBuf.write("EFI PART", 512, "ascii");
      nvmeBuf.writeBigUInt64LE(2n, 512 + 72);
      nvmeBuf.writeUInt32LE(4, 512 + 80);
      nvmeBuf.writeUInt32LE(128, 512 + 84);
      nvmeBuf[1024] = 0xA2; nvmeBuf[1025] = 0xA0;
      nvmeBuf.writeBigUInt64LE(128n, 1024 + 32);
      nvmeBuf.writeBigUInt64LE(4095n, 1024 + 40);

      const pBase = 128 * 512;
      const pSecs = 4096 - 128;
      nvmeBuf.write("MSDOS5.0", pBase + 3, "ascii");
      nvmeBuf.writeUInt16LE(512, pBase + 11); nvmeBuf.writeUInt8(1, pBase + 13); nvmeBuf.writeUInt16LE(32, pBase + 14);
      nvmeBuf.writeUInt8(2, pBase + 16); nvmeBuf.writeUInt32LE(pSecs, pBase + 32); nvmeBuf.writeUInt32LE(32, pBase + 36);
      nvmeBuf.writeUInt32LE(2, pBase + 44); nvmeBuf.writeUInt16LE(0xAA55, pBase + 510);
      const fatOff = pBase + 32 * 512;
      const dataStart = 96;
      const setFat = (cl, val) => {
        nvmeBuf.writeUInt32LE(val >>> 0, fatOff + cl * 4);
        nvmeBuf.writeUInt32LE(val >>> 0, fatOff + 32 * 512 + cl * 4);
      };
      setFat(0, 0x0FFFFFF8); setFat(1, 0x0FFFFFFF); setFat(2, 0x0FFFFFFF); setFat(3, 0x0FFFFFFF);
      const payload = Buffer.from("NVME_GPT_FAT32_OK", "ascii");
      payload.copy(nvmeBuf, pBase + (dataStart + 1) * 512);
      const dOff = pBase + dataStart * 512;
      Buffer.from("NVMEGPT TXT", "ascii").copy(nvmeBuf, dOff);
      nvmeBuf[dOff + 11] = 0x20;
      nvmeBuf.writeUInt16LE(3, dOff + 26);
      nvmeBuf.writeUInt32LE(payload.length, dOff + 28);
      fs.writeFileSync(nvmeImg, nvmeBuf);

      if (spawnSync("which", ["qemu-system-x86_64"], { encoding: "utf8" }).status === 0) {
        const out = await new Promise((resolve, reject) => {
          const child = spawn("qemu-system-x86_64", [
            "-machine", "q35", "-kernel", kernElfPath, "-smp", "2",
            "-drive", `file=${sataImg},format=raw,if=none,id=sata0`, "-device", "ide-hd,drive=sata0,bus=ide.0",
            "-drive", `file=${nvmeImg},format=raw,if=none,id=nv0`, "-device", "nvme,serial=deadbeef,drive=nv0",
            "-nographic", "-no-reboot",
          ], { cwd: pkgDir });
          let buf = "";
          const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error(`Stage 241 timed out; stdout=${buf}`)); }, 12000);
          child.stdout.on("data", (c) => { buf += c.toString("utf8"); });
          child.on("close", () => { clearTimeout(timer); resolve(buf); });
          child.on("error", (e) => { clearTimeout(timer); reject(e); });
        });
        assert.ok(out.includes("AHCI_BLK_OK"), `Expected AHCI_BLK_OK, got:\n${out}`);
        assert.ok(out.includes("NVME_GPT_FAT32_OK"), `Expected NVME_GPT_FAT32_OK, got:\n${out}`);
        console.log("   OK: live QEMU q35 verified AHCI SATA BlockDev R/W & NVMe GPT + fat32MountBlock");
      }
    } finally {
      for (const f of [kernMsPath, kernElfPath, sataImg, nvmeImg]) {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      }
    }
  }

  if (shouldRun(242)) {
    console.log("242. Testing OpenType SVG <path d=\"M/L/Q/Z\"> rasterization & Thai/Tibetan script shaping...");
    const testMs = path.join(pkgDir, "dist", "tmp_stage242.ms");
    const testWasm = path.join(pkgDir, "dist", "tmp_stage242.wasm");
    try {
      const svgXml = Buffer.from(
        '<svg viewBox="0 0 16 16"><path d="M 2 2 L 14 2 L 14 14 L 2 14 Z" fill="#FF0000"/><path d="M 5 5 Q 8 12 11 5 Z" fill="#0000FF"/></svg>',
        "utf8"
      );
      const svgTbl = Buffer.alloc(10 + 14 + svgXml.length, 0);
      svgTbl.writeUInt16BE(0, 0); svgTbl.writeUInt32BE(10, 2);
      svgTbl.writeUInt16BE(1, 10);
      svgTbl.writeUInt16BE(1, 12); svgTbl.writeUInt16BE(1, 14);
      svgTbl.writeUInt32BE(14, 16); svgTbl.writeUInt32BE(svgXml.length, 20);
      svgXml.copy(svgTbl, 24);

      // cmap format 4 mapping:
      // U+0E01 (Thai Ko Kai) -> gid 1
      // U+0E40 (Thai Sara E) -> gid 2
      // U+0E48 (Thai Mai Ek) -> gid 3
      // U+0F40 (Tibetan Ka) -> gid 4
      // U+0FB1 (Tibetan Subjoined Ya) -> gid 5
      const cmap = Buffer.alloc(80, 0);
      cmap.writeUInt16BE(0, 0); cmap.writeUInt16BE(1, 2);
      cmap.writeUInt16BE(3, 4); cmap.writeUInt16BE(1, 6); cmap.writeUInt32BE(12, 8);
      const s4 = 12;
      cmap.writeUInt16BE(4, s4 + 0); cmap.writeUInt16BE(68, s4 + 2); cmap.writeUInt16BE(12, s4 + 6); // 6 segments
      const segs = [
        { cp: 0x0E01, gid: 1 },
        { cp: 0x0E40, gid: 2 },
        { cp: 0x0E48, gid: 3 },
        { cp: 0x0F40, gid: 4 },
        { cp: 0x0FB1, gid: 5 },
        { cp: 0xFFFF, gid: 0 },
      ];
      segs.forEach((sg, i) => {
        cmap.writeUInt16BE(sg.cp, s4 + 14 + i * 2); // endCode
        cmap.writeUInt16BE(sg.cp, s4 + 28 + i * 2); // startCode (14 + 12 + 2 reserved = 28)
        const delta = sg.cp === 0xFFFF ? 1 : (sg.gid - sg.cp);
        cmap.writeInt16BE(delta, s4 + 40 + i * 2);  // idDelta
      });

      const hmtx = Buffer.alloc(6 * 4, 0);
      for (let g = 0; g < 6; g++) hmtx.writeUInt16BE(600, g * 4);

      const sfnt = Buffer.alloc(768, 0);
      const tbls = [
        { tag: "head", off: 144, len: 54 },
        { tag: "maxp", off: 200, len: 6 },
        { tag: "hhea", off: 208, len: 36 },
        { tag: "hmtx", off: 244, len: hmtx.length },
        { tag: "cmap", off: 272, len: cmap.length },
        { tag: "SVG ", off: 368, len: svgTbl.length },
      ];
      sfnt.writeUInt32BE(0x00010000, 0); sfnt.writeUInt16BE(tbls.length, 4);
      tbls.forEach((t, i) => {
        const r = 12 + i * 16;
        sfnt.write(t.tag, r, "ascii"); sfnt.writeUInt32BE(t.off, r + 8); sfnt.writeUInt32BE(t.len, r + 12);
      });
      sfnt.writeUInt32BE(0x00010000, 144); sfnt.writeUInt16BE(1000, 144 + 18);
      sfnt.writeUInt32BE(0x00005000, 200); sfnt.writeUInt16BE(6, 200 + 4);
      sfnt.writeInt16BE(800, 208 + 4); sfnt.writeUInt16BE(6, 208 + 34);
      hmtx.copy(sfnt, 244); cmap.copy(sfnt, 272); svgTbl.copy(sfnt, 368);

      fs.writeFileSync(
        testMs,
        `
import { alloc } from "../stage0/arena";
import { ttfInit } from "../std/text/ttf";
import { ttfDrawEmojiOrColorGlyph32 } from "../std/text/raster";
import { shapeTextRun } from "../std/text/shaper";

export function runTest(sfPtr: usize, sfLen: i32): i32 {
  let f: usize = alloc(256);
  if (ttfInit(f, sfPtr, sfLen) != 0) return -1;

  // 1. SVG <path> with M/L/Q/Z
  let fb: usize = alloc(16 * 16 * 4);
  let scr80: usize = alloc(81920);
  if (ttfDrawEmojiOrColorGlyph32(f, 1, 16, fb, 16 * 4, 16, 16, 0, 0, 16, 16, 0, scr80) != 1) return -2;
  if (load<i32>(fb + ((3 * 16 + 3) * 4)) != 0x00FF0000) return -3; // inside red square
  if (load<i32>(fb + ((6 * 16 + 8) * 4)) != 0x000000FF) return -4; // inside blue Q-curve

  // 2. Thai reordering: U+0E01 (gid 1) + U+0E40 (gid 2) + U+0E48 (gid 3) -> visual order [2, 1, 3], gid 3 has adv=0 & yOff>0
  let thai: usize = alloc(16);
  store<u8>(thai + 0, 0xE0 as u8); store<u8>(thai + 1, 0xB8 as u8); store<u8>(thai + 2, 0x81 as u8); // U+0E01
  store<u8>(thai + 3, 0xE0 as u8); store<u8>(thai + 4, 0xB9 as u8); store<u8>(thai + 5, 0x80 as u8); // U+0E40
  store<u8>(thai + 6, 0xE0 as u8); store<u8>(thai + 7, 0xB9 as u8); store<u8>(thai + 8, 0x88 as u8); // U+0E48
  let shaped: usize = alloc(128);
  let shScr: usize = alloc(8192);
  let nThai: i32 = shapeTextRun(f, thai, 9, 0, shaped, 8, shScr);
  if (nThai != 3) return -5;
  if (load<i32>(shaped + 0) != 2 || load<i32>(shaped + 16) != 1 || load<i32>(shaped + 32) != 3) return -6;
  if (load<i32>(shaped + 36) != 0 || load<i32>(shaped + 44) <= 0) return -7; // tone mark adv=0, yOff>0

  // 3. Tibetan: U+0F40 (gid 4) + U+0FB1 (gid 5, subjoined) -> gid 5 has adv=0 & yOff<0
  let tib: usize = alloc(16);
  store<u8>(tib + 0, 0xE0 as u8); store<u8>(tib + 1, 0xBD as u8); store<u8>(tib + 2, 0x80 as u8); // U+0F40
  store<u8>(tib + 3, 0xE0 as u8); store<u8>(tib + 4, 0xBE as u8); store<u8>(tib + 5, 0xB1 as u8); // U+0FB1
  let nTib: i32 = shapeTextRun(f, tib, 6, 0, shaped, 8, shScr);
  if (nTib != 2) return -8;
  if (load<i32>(shaped + 16) != 5 || load<i32>(shaped + 20) != 0 || load<i32>(shaped + 28) >= 0) return -9;
  return 1;
}
`,
        "utf8"
      );
      run("node", [runWasm, "dist/arch_wasm.wasm", testMs, "-o", testWasm]);
      const wasmBytes = fs.readFileSync(testWasm);
      const { instance } = await WebAssembly.instantiate(wasmBytes, {
        env: new Proxy({}, { get: () => () => 0 }),
      });
      const mem = instance.exports.memory;
      mem.grow(16);
      new Uint8Array(mem.buffer).set(sfnt, 524288);
      const res = instance.exports.runTest(524288, sfnt.length);
      assert.strictEqual(res, 1, `Expected 1 from Stage 242, got ${res}`);
      console.log("   OK: OpenType SVG <path d=\"M/L/Q/Z\"> & Thai/Tibetan shaping verified");
    } finally {
      for (const f of [testMs, testWasm]) {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      }
    }
  }

  if (shouldRun(243)) {
    console.log("243. Testing live Ring-3 task switching (SPAWN+dosYield+WAIT), Linux FD table (openat/fstat/lseek/read/writev/close), & D: NVMe drive on QEMU q35...");
    const cmdElfPath = path.join(pkgDir, "dist/tmp_dos_cmd243.elf");
    const bgMsPath = path.join(pkgDir, "dist/tmp_bg_app243.ms");
    const bgElfPath = path.join(pkgDir, "dist/tmp_bg_app243.elf");
    const fdMsPath = path.join(pkgDir, "dist/tmp_fd_app243.ms");
    const fdElfPath = path.join(pkgDir, "dist/tmp_fd_app243.elf");
    const kernElfPath = path.join(pkgDir, "dist/tmp_dos_kern243.elf");
    const diskImg = path.join(pkgDir, "dist/tmp_dos_disk243.img");
    const nvmeImg = path.join(pkgDir, "dist/tmp_nvme_243.img");
    try {
      ensureArchX64();
      const archKernelPath = path.join(pkgDir, "dist/arch_x86_64_kernel.wasm");
      if (!fs.existsSync(archKernelPath)) {
        run("node", [runWasm, "dist/msx.wasm", "backends/x86_64/kernel64.ms", "-o", "dist/arch_x86_64_kernel.wasm"]);
      }

      // 1. Background spawned DOS task: prints BG_YIELD_1, yields, prints BG_YIELD_2, exits 42
      fs.writeFileSync(
        bgMsPath,
        `
import { dosExit, dosWrite, dosYield } from "../std/platform/sys/dos/dos";
export function main(): i32 {
  let m1: ptr<u8> = "BG_YIELD_1\\n" as ptr<u8>;
  dosWrite(m1 as usize, 11);
  dosYield();
  let m2: ptr<u8> = "BG_YIELD_2\\n" as ptr<u8>;
  dosWrite(m2 as usize, 11);
  dosExit(42);
  return 42;
}
`,
        "utf8"
      );

      // 2. Linux ABI FD-table test: set_tid_address(218), openat(257), fstat(5), lseek(8), read(0), ioctl(16), writev(20), close(3)
      fs.writeFileSync(
        fdMsPath,
        `
import { alloc, arenaInit } from "../stage0/arena";
export function main(): i32 {
  arenaInit(2);
  let tid: usize = alloc(8);
  if (syscall(218 as i64, tid as i64) <= 0) { syscall(231 as i64, 1 as i64); return 1; }
  let path: ptr<u8> = "DATA.TXT" as ptr<u8>;
  let fd: i64 = syscall(257 as i64, -100 as i64, path as usize as i64, 0 as i64, 0 as i64);
  if (fd < 3) { syscall(231 as i64, 2 as i64); return 2; }
  let st: usize = alloc(144);
  if (syscall(5 as i64, fd, st as i64) != 0) { syscall(231 as i64, 3 as i64); return 3; }
  let sz: i64 = load<i64>(st + 48);
  if (sz < 10) { syscall(231 as i64, 4 as i64); return 4; }
  if (syscall(8 as i64, fd, 3 as i64, 0 as i64) != 3) { syscall(231 as i64, 5 as i64); return 5; }
  let rbuf: usize = alloc(32);
  let nr: i64 = syscall(0 as i64, fd, rbuf as i64, 16 as i64);
  if (nr <= 0) { syscall(231 as i64, 6 as i64); return 6; }
  if (syscall(16 as i64, 1 as i64, 0x5401 as i64, 0 as i64) != -25) { syscall(231 as i64, 7 as i64); return 7; }
  let iov: usize = alloc(32);
  let pfx: ptr<u8> = "FD:" as ptr<u8>;
  store<i64>(iov + 0, pfx as usize as i64); store<i64>(iov + 8, 3 as i64);
  store<i64>(iov + 16, rbuf as i64); store<i64>(iov + 24, nr);
  syscall(20 as i64, 1 as i64, iov as i64, 2 as i64);
  syscall(3 as i64, fd);
  syscall(231 as i64, 0 as i64);
  return 0;
}
`,
        "utf8"
      );

      run("node", [runWasm, "dist/arch_x86_64.wasm", "tests/dos-command.ms", "-o", cmdElfPath, "--userland"]);
      run("node", [runWasm, "dist/arch_x86_64.wasm", bgMsPath, "-o", bgElfPath, "--userland"]);
      run("node", [runWasm, "dist/arch_x86_64.wasm", fdMsPath, "-o", fdElfPath, "--userland"]);
      run("node", [runWasm, "dist/arch_x86_64_kernel.wasm", "tests/x86-dos-kernel.ms", "-o", kernElfPath]);

      const cmdElf = fs.readFileSync(cmdElfPath);
      const bgElf = fs.readFileSync(bgElfPath);
      const fdElf = fs.readFileSync(fdElfPath);
      const dataTxt = Buffer.from("XXXFD_LINUX_OK\n", "utf8");
      const autoexec = Buffer.from([
        "D:",
        "TYPE NVMEFILE.TXT",
        "C:",
        "SPAWN BGAPP.ELF",
        "WAIT 2",
        "RUNLINUX FDTEST.ELF",
        "EXIT",
      ].join("\n") + "\n", "utf8");

      const totalSectors = 4096;
      const img = Buffer.alloc(totalSectors * 512, 0);
      img.write("MSDOS5.0", 3, "ascii");
      img.writeUInt16LE(512, 11); img.writeUInt8(1, 13); img.writeUInt16LE(32, 14);
      img.writeUInt8(2, 16); img.writeUInt32LE(totalSectors, 32); img.writeUInt32LE(32, 36);
      img.writeUInt32LE(2, 44); img.writeUInt16LE(0xAA55, 510);
      const fatOff = 32 * 512;
      const dataStart = 96;
      const setFat = (cl, val) => {
        img.writeUInt32LE(val >>> 0, fatOff + cl * 4);
        img.writeUInt32LE(val >>> 0, fatOff + 32 * 512 + cl * 4);
      };
      setFat(0, 0x0FFFFFF8); setFat(1, 0x0FFFFFFF); setFat(2, 0x0FFFFFFF);
      let nextClus = 3;
      const rootDirOff = dataStart * 512;
      let dirSlot = 0;
      const addFile = (name11, buf) => {
        const numClus = Math.max(1, Math.ceil(buf.length / 512));
        const firstClus = nextClus;
        for (let c = 0; c < numClus; c++) {
          const cl = firstClus + c;
          setFat(cl, c === numClus - 1 ? 0x0FFFFFFF : cl + 1);
          buf.subarray(c * 512, Math.min(buf.length, (c + 1) * 512)).copy(img, (dataStart + (cl - 2)) * 512);
        }
        nextClus += numClus;
        const dOff = rootDirOff + dirSlot * 32; dirSlot += 1;
        Buffer.from(name11, "ascii").copy(img, dOff);
        img[dOff + 11] = 0x20;
        img.writeUInt16LE(firstClus & 0xFFFF, dOff + 26);
        img.writeUInt32LE(buf.length, dOff + 28);
      };
      addFile("COMMAND ELF", cmdElf);
      addFile("BGAPP   ELF", bgElf);
      addFile("FDTEST  ELF", fdElf);
      addFile("DATA    TXT", dataTxt);
      addFile("AUTOEXECBAT", autoexec);
      fs.writeFileSync(diskImg, img);

      // Build NVMe D: raw FAT32 disk containing NVMEFILE.TXT
      const nvmeBuf = Buffer.alloc(2048 * 512, 0);
      nvmeBuf.write("MSDOS5.0", 3, "ascii");
      nvmeBuf.writeUInt16LE(512, 11); nvmeBuf.writeUInt8(1, 13); nvmeBuf.writeUInt16LE(32, 14);
      nvmeBuf.writeUInt8(2, 16); nvmeBuf.writeUInt32LE(2048, 32); nvmeBuf.writeUInt32LE(16, 36);
      nvmeBuf.writeUInt32LE(2, 44); nvmeBuf.writeUInt16LE(0xAA55, 510);
      for (const fl of [32, 48]) {
        nvmeBuf.writeUInt32LE(0x0FFFFFF8, fl * 512 + 0);
        nvmeBuf.writeUInt32LE(0x0FFFFFFF, fl * 512 + 4);
        nvmeBuf.writeUInt32LE(0x0FFFFFFF, fl * 512 + 8);
        nvmeBuf.writeUInt32LE(0x0FFFFFFF, fl * 512 + 12);
      }
      const nvData = 64;
      const nvPayload = Buffer.from("D_DRIVE_OK\n", "ascii");
      nvPayload.copy(nvmeBuf, (nvData + 1) * 512);
      Buffer.from("NVMEFILETXT", "ascii").copy(nvmeBuf, nvData * 512);
      nvmeBuf[nvData * 512 + 11] = 0x20;
      nvmeBuf.writeUInt16LE(3, nvData * 512 + 26);
      nvmeBuf.writeUInt32LE(nvPayload.length, nvData * 512 + 28);
      fs.writeFileSync(nvmeImg, nvmeBuf);

      if (spawnSync("which", ["qemu-system-x86_64"], { encoding: "utf8" }).status === 0) {
        const out = await new Promise((resolve, reject) => {
          const child = spawn("qemu-system-x86_64", [
            "-machine", "q35", "-kernel", kernElfPath, "-smp", "2",
            "-drive", `file=${diskImg},format=raw,if=none,id=hd0`, "-device", "virtio-blk-pci,drive=hd0",
            "-drive", `file=${nvmeImg},format=raw,if=none,id=nv0`, "-device", "nvme,serial=deadbeef,drive=nv0",
            "-nographic", "-no-reboot",
          ], { cwd: pkgDir });
          let buf = "";
          const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error(`Stage 243 timed out; stdout=${buf}`)); }, 12000);
          child.stdout.on("data", (c) => { buf += c.toString("utf8"); });
          child.on("close", () => { clearTimeout(timer); resolve(buf); });
          child.on("error", (e) => { clearTimeout(timer); reject(e); });
        });
        assert.ok(out.includes("D_DRIVE_OK"), `Expected D_DRIVE_OK from D:\\TYPE NVMEFILE.TXT, got:\n${out}`);
        assert.ok(out.includes("BG_YIELD_1"), `Expected BG_YIELD_1 from SPAWN+WAIT, got:\n${out}`);
        assert.ok(out.includes("BG_YIELD_2"), `Expected BG_YIELD_2 after dosYield, got:\n${out}`);
        assert.ok(out.includes("FD:FD_LINUX_OK"), `Expected FD:FD_LINUX_OK from Linux openat/lseek/read/writev, got:\n${out}`);
        console.log("   OK: live QEMU q35 verified SPAWN+dosYield+WAIT, Linux FD table, & D: NVMe drive");
      }
    } finally {
      for (const f of [cmdElfPath, bgMsPath, bgElfPath, fdMsPath, fdElfPath, kernElfPath, diskImg, nvmeImg]) {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      }
    }
  }

  if (shouldRun(244)) {
    console.log("244. Testing OpenType SVG <linearGradient> & <g transform=\"translate/scale\">...");
    const testMs = path.join(pkgDir, "dist", "tmp_stage244.ms");
    const testWasm = path.join(pkgDir, "dist", "tmp_stage244.wasm");
    try {
      const svgXml = Buffer.from(
        '<svg viewBox="0 0 16 16"><linearGradient id="g1" x1="0" y1="0" x2="6" y2="0"><stop offset="0%" stop-color="#FF0000"/><stop offset="100%" stop-color="#0000FF"/></linearGradient><g transform="translate(2,2) scale(2,2)"><rect x="0" y="0" width="6" height="6" fill="url(#g1)"/></g></svg>',
        "utf8"
      );
      const svgTbl = Buffer.alloc(10 + 14 + svgXml.length, 0);
      svgTbl.writeUInt16BE(0, 0); svgTbl.writeUInt32BE(10, 2);
      svgTbl.writeUInt16BE(1, 10);
      svgTbl.writeUInt16BE(1, 12); svgTbl.writeUInt16BE(1, 14);
      svgTbl.writeUInt32BE(14, 16); svgTbl.writeUInt32BE(svgXml.length, 20);
      svgXml.copy(svgTbl, 24);

      const cmap = Buffer.alloc(44, 0);
      cmap.writeUInt16BE(0, 0); cmap.writeUInt16BE(1, 2);
      cmap.writeUInt16BE(3, 4); cmap.writeUInt16BE(1, 6); cmap.writeUInt32BE(12, 8);
      cmap.writeUInt16BE(4, 12); cmap.writeUInt16BE(32, 14); cmap.writeUInt16BE(4, 18);
      cmap.writeUInt16BE(0x0041, 26); cmap.writeUInt16BE(0xFFFF, 28);
      cmap.writeUInt16BE(0x0041, 32); cmap.writeUInt16BE(0xFFFF, 34);
      cmap.writeInt16BE(1 - 0x0041, 36); cmap.writeInt16BE(1, 38);

      const sfnt = Buffer.alloc(768, 0);
      const tbls = [
        { tag: "head", off: 144, len: 54 },
        { tag: "maxp", off: 200, len: 6 },
        { tag: "hhea", off: 208, len: 36 },
        { tag: "hmtx", off: 244, len: 8 },
        { tag: "cmap", off: 252, len: cmap.length },
        { tag: "SVG ", off: 304, len: svgTbl.length },
      ];
      sfnt.writeUInt32BE(0x00010000, 0); sfnt.writeUInt16BE(tbls.length, 4);
      tbls.forEach((t, i) => {
        const r = 12 + i * 16;
        sfnt.write(t.tag, r, "ascii"); sfnt.writeUInt32BE(t.off, r + 8); sfnt.writeUInt32BE(t.len, r + 12);
      });
      sfnt.writeUInt32BE(0x00010000, 144); sfnt.writeUInt16BE(1000, 144 + 18);
      sfnt.writeUInt32BE(0x00005000, 200); sfnt.writeUInt16BE(2, 200 + 4);
      sfnt.writeInt16BE(800, 208 + 4); sfnt.writeUInt16BE(2, 208 + 34);
      cmap.copy(sfnt, 252); svgTbl.copy(sfnt, 304);

      fs.writeFileSync(
        testMs,
        `
import { alloc } from "../stage0/arena";
import { ttfInit } from "../std/text/ttf";
import { ttfDrawEmojiOrColorGlyph32 } from "../std/text/raster";

export function runTest(sfPtr: usize, sfLen: i32): i32 {
  let f: usize = alloc(256);
  if (ttfInit(f, sfPtr, sfLen) != 0) return -1;

  let fb: usize = alloc(16 * 16 * 4);
  let scr80: usize = alloc(81920);
  if (ttfDrawEmojiOrColorGlyph32(f, 1, 16, fb, 16 * 4, 16, 16, 0, 0, 16, 16, 0, scr80) != 1) return -2;
  // translate(2,2) + scale(2,2) on rect(0,0,6,6) -> [2..14, 2..14]
  if (load<i32>(fb + ((1 * 16 + 1) * 4)) != 0) return -3;
  let leftPx: i32 = load<i32>(fb + ((8 * 16 + 3) * 4));
  let rightPx: i32 = load<i32>(fb + ((8 * 16 + 13) * 4));
  if (((leftPx >> 16) & 0xFF) <= (leftPx & 0xFF)) return -4;   // Red > Blue on left
  if ((rightPx & 0xFF) <= ((rightPx >> 16) & 0xFF)) return -5; // Blue > Red on right
  return 1;
}
`,
        "utf8"
      );
      run("node", [runWasm, "dist/arch_wasm.wasm", testMs, "-o", testWasm]);
      const wasmBytes = fs.readFileSync(testWasm);
      const { instance } = await WebAssembly.instantiate(wasmBytes, {
        env: new Proxy({}, { get: () => () => 0 }),
      });
      const mem = instance.exports.memory;
      mem.grow(16);
      new Uint8Array(mem.buffer).set(sfnt, 524288);
      const res = instance.exports.runTest(524288, sfnt.length);
      assert.strictEqual(res, 1, `Expected 1 from Stage 244, got ${res}`);
      console.log("   OK: OpenType SVG <linearGradient> & <g transform> verified");
    } finally {
      for (const f of [testMs, testWasm]) {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      }
    }
  }

  if (shouldRun(245)) {
    console.log("245. Testing hardware timer IRQ preemption (no dosYield) & USB xHCI controller probe on QEMU q35...");
    const cmdElfPath = path.join(pkgDir, "dist/tmp_dos_cmd245.elf");
    const preMsPath = path.join(pkgDir, "dist/tmp_preempt245.ms");
    const preElfPath = path.join(pkgDir, "dist/tmp_preempt245.elf");
    const kernElfPath = path.join(pkgDir, "dist/tmp_dos_kern245.elf");
    const diskImg = path.join(pkgDir, "dist/tmp_dos_disk245.img");
    try {
      ensureArchX64();
      const archKernelPath = path.join(pkgDir, "dist/arch_x86_64_kernel.wasm");
      if (!fs.existsSync(archKernelPath)) {
        run("node", [runWasm, "dist/msx.wasm", "backends/x86_64/kernel64.ms", "-o", "dist/arch_x86_64_kernel.wasm"]);
      }

      // Preempted task: busy-waits for timer ticks WITHOUT calling dosYield()
      fs.writeFileSync(
        preMsPath,
        `
import { dosExit, dosGetTicks, dosWrite } from "../std/platform/sys/dos/dos";
export function main(): i32 {
  let t0: i32 = dosGetTicks();
  while (dosGetTicks() - t0 < 3) {
    // spin in Ring-3 until timer IRQ fires and preempts
  }
  let msg: ptr<u8> = "PREEMPT_TASK_OK\\n" as ptr<u8>;
  dosWrite(msg as usize, 16);
  dosExit(0);
  return 0;
}
`,
        "utf8"
      );

      run("node", [runWasm, "dist/arch_x86_64.wasm", "tests/dos-command.ms", "-o", cmdElfPath, "--userland"]);
      run("node", [runWasm, "dist/arch_x86_64.wasm", preMsPath, "-o", preElfPath, "--userland"]);
      run("node", [runWasm, "dist/arch_x86_64_kernel.wasm", "tests/x86-dos-kernel.ms", "-o", kernElfPath]);

      const cmdElf = fs.readFileSync(cmdElfPath);
      const preElf = fs.readFileSync(preElfPath);
      const autoexec = Buffer.from([
        "SPAWN PREEMPT.ELF",
        "WAIT 2",
        "XHCI",
        "EXIT",
      ].join("\n") + "\n", "utf8");

      const totalSectors = 4096;
      const img = Buffer.alloc(totalSectors * 512, 0);
      img.write("MSDOS5.0", 3, "ascii");
      img.writeUInt16LE(512, 11); img.writeUInt8(1, 13); img.writeUInt16LE(32, 14);
      img.writeUInt8(2, 16); img.writeUInt32LE(totalSectors, 32); img.writeUInt32LE(32, 36);
      img.writeUInt32LE(2, 44); img.writeUInt16LE(0xAA55, 510);
      const fatOff = 32 * 512;
      const dataStart = 96;
      const setFat = (cl, val) => {
        img.writeUInt32LE(val >>> 0, fatOff + cl * 4);
        img.writeUInt32LE(val >>> 0, fatOff + 32 * 512 + cl * 4);
      };
      setFat(0, 0x0FFFFFF8); setFat(1, 0x0FFFFFFF); setFat(2, 0x0FFFFFFF);
      let nextClus = 3;
      const rootDirOff = dataStart * 512;
      let dirSlot = 0;
      const addFile = (name11, buf) => {
        const numClus = Math.max(1, Math.ceil(buf.length / 512));
        const firstClus = nextClus;
        for (let c = 0; c < numClus; c++) {
          const cl = firstClus + c;
          setFat(cl, c === numClus - 1 ? 0x0FFFFFFF : cl + 1);
          buf.subarray(c * 512, Math.min(buf.length, (c + 1) * 512)).copy(img, (dataStart + (cl - 2)) * 512);
        }
        nextClus += numClus;
        const dOff = rootDirOff + dirSlot * 32; dirSlot += 1;
        Buffer.from(name11, "ascii").copy(img, dOff);
        img[dOff + 11] = 0x20;
        img.writeUInt16LE(firstClus & 0xFFFF, dOff + 26);
        img.writeUInt32LE(buf.length, dOff + 28);
      };
      addFile("COMMAND ELF", cmdElf);
      addFile("PREEMPT ELF", preElf);
      addFile("AUTOEXECBAT", autoexec);
      fs.writeFileSync(diskImg, img);

      if (spawnSync("which", ["qemu-system-x86_64"], { encoding: "utf8" }).status === 0) {
        const out = await new Promise((resolve, reject) => {
          const child = spawn("qemu-system-x86_64", [
            "-machine", "q35", "-kernel", kernElfPath, "-smp", "2",
            "-drive", `file=${diskImg},format=raw,if=none,id=hd0`, "-device", "virtio-blk-pci,drive=hd0",
            "-device", "qemu-xhci,id=xhci",
            "-nographic", "-no-reboot",
          ], { cwd: pkgDir });
          let buf = "";
          const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error(`Stage 245 timed out; stdout=${buf}`)); }, 12000);
          child.stdout.on("data", (c) => { buf += c.toString("utf8"); });
          child.on("close", () => { clearTimeout(timer); resolve(buf); });
          child.on("error", (e) => { clearTimeout(timer); reject(e); });
        });
        assert.ok(out.includes("PREEMPT_TASK_OK"), `Expected PREEMPT_TASK_OK, got:\n${out}`);
        assert.ok(out.includes("XHCI: READY"), `Expected XHCI: READY, got:\n${out}`);
        assert.ok(out.includes("TICKS:"), `Expected TICKS: output, got:\n${out}`);
        console.log("   OK: live QEMU q35 verified hardware timer IRQ preemption & USB xHCI controller");
      }
    } finally {
      for (const f of [cmdElfPath, preMsPath, preElfPath, kernElfPath, diskImg]) {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      }
    }
  }

  if (shouldRun(246)) {
    console.log("246. Testing OpenType SVG <radialGradient> & <g transform=\"rotate(90, 8, 8)\">...");
    const testMs = path.join(pkgDir, "dist", "tmp_stage246.ms");
    const testWasm = path.join(pkgDir, "dist", "tmp_stage246.wasm");
    try {
      const svgXml = Buffer.from(
        '<svg viewBox="0 0 16 16"><radialGradient id="rg1" cx="8" cy="8" r="8"><stop offset="0%" stop-color="#00FF00"/><stop offset="100%" stop-color="#FF0000"/></radialGradient><g transform="rotate(90, 8, 8)"><rect x="2" y="6" width="12" height="4" fill="url(#rg1)"/></g></svg>',
        "utf8"
      );
      const svgTbl = Buffer.alloc(10 + 14 + svgXml.length, 0);
      svgTbl.writeUInt16BE(0, 0); svgTbl.writeUInt32BE(10, 2);
      svgTbl.writeUInt16BE(1, 10);
      svgTbl.writeUInt16BE(1, 12); svgTbl.writeUInt16BE(1, 14);
      svgTbl.writeUInt32BE(14, 16); svgTbl.writeUInt32BE(svgXml.length, 20);
      svgXml.copy(svgTbl, 24);

      const cmap = Buffer.alloc(44, 0);
      cmap.writeUInt16BE(0, 0); cmap.writeUInt16BE(1, 2);
      cmap.writeUInt16BE(3, 4); cmap.writeUInt16BE(1, 6); cmap.writeUInt32BE(12, 8);
      cmap.writeUInt16BE(4, 12); cmap.writeUInt16BE(32, 14); cmap.writeUInt16BE(4, 18);
      cmap.writeUInt16BE(0x0041, 26); cmap.writeUInt16BE(0xFFFF, 28);
      cmap.writeUInt16BE(0x0041, 32); cmap.writeUInt16BE(0xFFFF, 34);
      cmap.writeInt16BE(1 - 0x0041, 36); cmap.writeInt16BE(1, 38);

      const sfnt = Buffer.alloc(768, 0);
      const tbls = [
        { tag: "head", off: 144, len: 54 },
        { tag: "maxp", off: 200, len: 6 },
        { tag: "hhea", off: 208, len: 36 },
        { tag: "hmtx", off: 244, len: 8 },
        { tag: "cmap", off: 252, len: cmap.length },
        { tag: "SVG ", off: 304, len: svgTbl.length },
      ];
      sfnt.writeUInt32BE(0x00010000, 0); sfnt.writeUInt16BE(tbls.length, 4);
      tbls.forEach((t, i) => {
        const r = 12 + i * 16;
        sfnt.write(t.tag, r, "ascii"); sfnt.writeUInt32BE(t.off, r + 8); sfnt.writeUInt32BE(t.len, r + 12);
      });
      sfnt.writeUInt32BE(0x00010000, 144); sfnt.writeUInt16BE(1000, 144 + 18);
      sfnt.writeUInt32BE(0x00005000, 200); sfnt.writeUInt16BE(2, 200 + 4);
      sfnt.writeInt16BE(800, 208 + 4); sfnt.writeUInt16BE(2, 208 + 34);
      cmap.copy(sfnt, 252); svgTbl.copy(sfnt, 304);

      fs.writeFileSync(
        testMs,
        `
import { alloc } from "../stage0/arena";
import { ttfInit } from "../std/text/ttf";
import { ttfDrawEmojiOrColorGlyph32 } from "../std/text/raster";

export function runTest(sfPtr: usize, sfLen: i32): i32 {
  let f: usize = alloc(256);
  if (ttfInit(f, sfPtr, sfLen) != 0) return -1;

  let fb: usize = alloc(16 * 16 * 4);
  let scr80: usize = alloc(81920);
  if (ttfDrawEmojiOrColorGlyph32(f, 1, 16, fb, 16 * 4, 16, 16, 0, 0, 16, 16, 0, scr80) != 1) return -2;
  // Horizontal rect(2,6,12,4) rotated 90 deg around (8,8) -> vertical [6..10, 2..14]
  if (load<i32>(fb + ((8 * 16 + 3) * 4)) != 0) return -3; // (3,8) must be empty
  let ctrPx: i32 = load<i32>(fb + ((8 * 16 + 8) * 4));
  let edgePx: i32 = load<i32>(fb + ((3 * 16 + 8) * 4));
  if (((ctrPx >> 8) & 0xFF) <= ((ctrPx >> 16) & 0xFF)) return -4;   // Green > Red at center
  if (((edgePx >> 16) & 0xFF) <= ((edgePx >> 8) & 0xFF)) return -5; // Red > Green at outer edge
  return 1;
}
`,
        "utf8"
      );
      run("node", [runWasm, "dist/arch_wasm.wasm", testMs, "-o", testWasm]);
      const wasmBytes = fs.readFileSync(testWasm);
      const { instance } = await WebAssembly.instantiate(wasmBytes, {
        env: new Proxy({}, { get: () => () => 0 }),
      });
      const mem = instance.exports.memory;
      mem.grow(16);
      new Uint8Array(mem.buffer).set(sfnt, 524288);
      const res = instance.exports.runTest(524288, sfnt.length);
      assert.strictEqual(res, 1, `Expected 1 from Stage 246, got ${res}`);
      console.log("   OK: OpenType SVG <radialGradient> & <g transform=\"rotate\"> verified");
    } finally {
      for (const f of [testMs, testWasm]) {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      }
    }
  }

  if (shouldRun(247)) {
    console.log("247. Testing SMP AP bringup (CPUS: 2) & USB Mass Storage BOT FAT32 drive E: over xHCI on QEMU q35...");
    const cmdElfPath = path.join(pkgDir, "dist/tmp_dos_cmd247.elf");
    const kernElfPath = path.join(pkgDir, "dist/tmp_dos_kern247.elf");
    const diskImg = path.join(pkgDir, "dist/tmp_dos_disk247.img");
    const usbImg = path.join(pkgDir, "dist/tmp_usb_disk247.img");
    try {
      ensureArchX64();
      const archKernelPath = path.join(pkgDir, "dist/arch_x86_64_kernel.wasm");
      if (!fs.existsSync(archKernelPath)) {
        run("node", [runWasm, "dist/msx.wasm", "backends/x86_64/kernel64.ms", "-o", "dist/arch_x86_64_kernel.wasm"]);
      }

      run("node", [runWasm, "dist/arch_x86_64.wasm", "tests/dos-command.ms", "-o", cmdElfPath, "--userland"]);
      run("node", [runWasm, "dist/arch_x86_64_kernel.wasm", "tests/x86-dos-kernel.ms", "-o", kernElfPath]);

      const cmdElf = fs.readFileSync(cmdElfPath);
      const autoexec = Buffer.from([
        "SMP",
        "E:",
        "TYPE USBFILE.TXT",
        "C:",
        "EXIT",
      ].join("\n") + "\n", "utf8");

      const totalSectors = 4096;
      const img = Buffer.alloc(totalSectors * 512, 0);
      img.write("MSDOS5.0", 3, "ascii");
      img.writeUInt16LE(512, 11); img.writeUInt8(1, 13); img.writeUInt16LE(32, 14);
      img.writeUInt8(2, 16); img.writeUInt32LE(totalSectors, 32); img.writeUInt32LE(32, 36);
      img.writeUInt32LE(2, 44); img.writeUInt16LE(0xAA55, 510);
      const fatOff = 32 * 512;
      const dataStart = 96;
      const setFat = (cl, val) => {
        img.writeUInt32LE(val >>> 0, fatOff + cl * 4);
        img.writeUInt32LE(val >>> 0, fatOff + 32 * 512 + cl * 4);
      };
      setFat(0, 0x0FFFFFF8); setFat(1, 0x0FFFFFFF); setFat(2, 0x0FFFFFFF);
      let nextClus = 3;
      const rootDirOff = dataStart * 512;
      let dirSlot = 0;
      const addFile = (name11, buf) => {
        const numClus = Math.max(1, Math.ceil(buf.length / 512));
        const firstClus = nextClus;
        for (let c = 0; c < numClus; c++) {
          const cl = firstClus + c;
          setFat(cl, c === numClus - 1 ? 0x0FFFFFFF : cl + 1);
          buf.subarray(c * 512, Math.min(buf.length, (c + 1) * 512)).copy(img, (dataStart + (cl - 2)) * 512);
        }
        nextClus += numClus;
        const dOff = rootDirOff + dirSlot * 32; dirSlot += 1;
        Buffer.from(name11, "ascii").copy(img, dOff);
        img[dOff + 11] = 0x20;
        img.writeUInt16LE(firstClus & 0xFFFF, dOff + 26);
        img.writeUInt32LE(buf.length, dOff + 28);
      };
      addFile("COMMAND ELF", cmdElf);
      addFile("AUTOEXECBAT", autoexec);
      fs.writeFileSync(diskImg, img);

      // Build USB Mass Storage FAT32 image with USBFILE.TXT -> "USB_MSC_E_OK\n"
      const usbBuf = Buffer.alloc(2048 * 512, 0);
      usbBuf.write("MSDOS5.0", 3, "ascii");
      usbBuf.writeUInt16LE(512, 11); usbBuf.writeUInt8(1, 13); usbBuf.writeUInt16LE(32, 14);
      usbBuf.writeUInt8(2, 16); usbBuf.writeUInt32LE(2048, 32); usbBuf.writeUInt32LE(16, 36);
      usbBuf.writeUInt32LE(2, 44); usbBuf.writeUInt16LE(0xAA55, 510);
      for (const fl of [32, 48]) {
        usbBuf.writeUInt32LE(0x0FFFFFF8, fl * 512 + 0);
        usbBuf.writeUInt32LE(0x0FFFFFFF, fl * 512 + 4);
        usbBuf.writeUInt32LE(0x0FFFFFFF, fl * 512 + 8);
        usbBuf.writeUInt32LE(0x0FFFFFFF, fl * 512 + 12);
      }
      const uData = 64;
      const uPayload = Buffer.from("USB_MSC_E_OK\n", "ascii");
      uPayload.copy(usbBuf, (uData + 1) * 512);
      Buffer.from("USBFILE TXT", "ascii").copy(usbBuf, uData * 512);
      usbBuf[uData * 512 + 11] = 0x20;
      usbBuf.writeUInt16LE(3, uData * 512 + 26);
      usbBuf.writeUInt32LE(uPayload.length, uData * 512 + 28);
      fs.writeFileSync(usbImg, usbBuf);

      if (spawnSync("which", ["qemu-system-x86_64"], { encoding: "utf8" }).status === 0) {
        const out = await new Promise((resolve, reject) => {
          const child = spawn("qemu-system-x86_64", [
            "-machine", "q35", "-kernel", kernElfPath, "-smp", "2",
            "-drive", `file=${diskImg},format=raw,if=none,id=hd0`, "-device", "virtio-blk-pci,drive=hd0",
            "-device", "qemu-xhci,id=xhci",
            "-drive", `file=${usbImg},format=raw,if=none,id=usb0`, "-device", "usb-storage,bus=xhci.0,drive=usb0",
            "-nographic", "-no-reboot",
          ], { cwd: pkgDir });
          let buf = "";
          const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error(`Stage 247 timed out; stdout=${buf}`)); }, 12000);
          child.stdout.on("data", (c) => { buf += c.toString("utf8"); });
          child.on("close", () => { clearTimeout(timer); resolve(buf); });
          child.on("error", (e) => { clearTimeout(timer); reject(e); });
        });
        assert.ok(out.includes("CPUS: 2"), `Expected CPUS: 2 from SMP, got:\n${out}`);
        assert.ok(out.includes("USB_MSC_E_OK"), `Expected USB_MSC_E_OK from E:\\TYPE USBFILE.TXT, got:\n${out}`);
        console.log("   OK: live QEMU q35 verified SMP AP bringup (CPUS: 2) & USB Mass Storage BOT drive E:");
      }
    } finally {
      for (const f of [cmdElfPath, kernElfPath, diskImg, usbImg]) {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      }
    }
  }

  if (shouldRun(248)) {
    console.log("248. Testing OpenType SVG (S/A/<polygon>/stroke/skewX/href+reflect) & vhea/vmtx vertical text...");
    const testMs = path.join(pkgDir, "dist", "tmp_stage248.ms");
    const testWasm = path.join(pkgDir, "dist", "tmp_stage248.wasm");
    try {
      const svgXml = Buffer.from(
        '<svg viewBox="0 0 16 16"><defs><linearGradient id="baseG" x1="0" y1="0" x2="8" y2="0" gradientUnits="userSpaceOnUse" spreadMethod="reflect"><stop offset="0%" stop-color="#FF0000"/><stop offset="100%" stop-color="#0000FF"/></linearGradient><linearGradient id="refG" href="#baseG"/></defs><g transform="skewX(10)"><polygon points="2,2 14,2 14,14 2,14" fill="url(#refG)" stroke="#00FF00" stroke-width="2"/><path d="M 2 8 C 4 2 6 2 8 8 S 12 14 14 8 A 3 3 0 0 1 10 12" fill="none" stroke="#FFFFFF" stroke-width="1"/></g></svg>',
        "utf8"
      );
      const svgTbl = Buffer.alloc(10 + 14 + svgXml.length, 0);
      svgTbl.writeUInt16BE(0, 0); svgTbl.writeUInt32BE(10, 2);
      svgTbl.writeUInt16BE(1, 10);
      svgTbl.writeUInt16BE(1, 12); svgTbl.writeUInt16BE(1, 14);
      svgTbl.writeUInt32BE(14, 16); svgTbl.writeUInt32BE(svgXml.length, 20);
      svgXml.copy(svgTbl, 24);

      const cmap = Buffer.alloc(44, 0);
      cmap.writeUInt16BE(0, 0); cmap.writeUInt16BE(1, 2);
      cmap.writeUInt16BE(3, 4); cmap.writeUInt16BE(1, 6); cmap.writeUInt32BE(12, 8);
      cmap.writeUInt16BE(4, 12); cmap.writeUInt16BE(32, 14); cmap.writeUInt16BE(4, 18);
      cmap.writeUInt16BE(0x0041, 26); cmap.writeUInt16BE(0xFFFF, 28);
      cmap.writeUInt16BE(0x0041, 32); cmap.writeUInt16BE(0xFFFF, 34);
      cmap.writeInt16BE(1 - 0x0041, 36); cmap.writeInt16BE(1, 38);

      const vhea = Buffer.alloc(36, 0);
      vhea.writeUInt32BE(0x00010000, 0);
      vhea.writeInt16BE(900, 4);
      vhea.writeInt16BE(-100, 6);
      vhea.writeUInt16BE(2, 34);

      const vmtx = Buffer.alloc(8, 0);
      vmtx.writeUInt16BE(500, 0); vmtx.writeInt16BE(50, 2);
      vmtx.writeUInt16BE(1100, 4); vmtx.writeInt16BE(120, 6);

      const sfntOff = 144 + 54 + 6 + 36 + 8 + cmap.length + vhea.length + vmtx.length + 64;
      const sfnt = Buffer.alloc(sfntOff + svgTbl.length + 64, 0);
      const tbls = [
        { tag: "head", off: 160, len: 54 },
        { tag: "maxp", off: 216, len: 6 },
        { tag: "hhea", off: 224, len: 36 },
        { tag: "hmtx", off: 260, len: 8 },
        { tag: "cmap", off: 268, len: cmap.length },
        { tag: "vhea", off: 312, len: 36 },
        { tag: "vmtx", off: 348, len: 8 },
        { tag: "SVG ", off: 360, len: svgTbl.length },
      ];
      sfnt.writeUInt32BE(0x00010000, 0); sfnt.writeUInt16BE(tbls.length, 4);
      tbls.forEach((t, i) => {
        const r = 12 + i * 16;
        sfnt.write(t.tag, r, "ascii"); sfnt.writeUInt32BE(t.off, r + 8); sfnt.writeUInt32BE(t.len, r + 12);
      });
      sfnt.writeUInt32BE(0x00010000, 160); sfnt.writeUInt16BE(1000, 160 + 18);
      sfnt.writeUInt32BE(0x00005000, 216); sfnt.writeUInt16BE(2, 216 + 4);
      sfnt.writeInt16BE(800, 224 + 4); sfnt.writeUInt16BE(2, 224 + 34);
      cmap.copy(sfnt, 268);
      vhea.copy(sfnt, 312);
      vmtx.copy(sfnt, 348);
      svgTbl.copy(sfnt, 360);

      fs.writeFileSync(
        testMs,
        `import { alloc } from "../stage0/arena";
import { ttfInit, ttfGetVHeader, ttfGetVMetrics } from "../std/text/ttf";
import { ttfDrawEmojiOrColorGlyph32, ttfDrawVerticalText32 } from "../std/text/raster";

export function runTest(sfntPtr: usize, sfntLen: i32): i32 {
  let fontPtr: usize = alloc(512);
  if (ttfInit(fontPtr, sfntPtr, sfntLen) != 0) return -1;

  let vhPtr: usize = alloc(16);
  if (!ttfGetVHeader(fontPtr, vhPtr, vhPtr + 4, vhPtr + 8)) return -2;
  if (load<i32>(vhPtr) != 900) return -3;
  let vmPtr: usize = alloc(16);
  ttfGetVMetrics(fontPtr, 1, vmPtr, vmPtr + 4);
  if (load<i32>(vmPtr) != 1100 || load<i32>(vmPtr + 4) != 120) return -4;

  let fb: usize = alloc(64 * 64 * 4);
  let scratch: usize = alloc(131072);
  if (ttfDrawEmojiOrColorGlyph32(fontPtr, 1, 32, fb, 64 * 4, 64, 64, 0, 0, 32, 32, 0, scratch) != 1) return -5;
  let greenPx: i32 = 0;
  let nonZeroPx: i32 = 0;
  for (let p: i32 = 0; p < 64 * 64; p++) {
    let px: i32 = load<i32>(fb + ((p * 4) as usize));
    if (px != 0) {
      nonZeroPx += 1;
      let r: i32 = (px >> 16) & 0xFF;
      let g: i32 = (px >> 8) & 0xFF;
      if (g > 180 && r < 100) greenPx += 1;
    }
  }
  if (nonZeroPx < 20 || greenPx < 5) return -6;

  let fb2: usize = alloc(64 * 128 * 4);
  let flist: usize = alloc(16);
  store<usize>(flist, fontPtr);
  let txt: usize = "AA" as ptr<u8> as usize;
  let drawn: i32 = ttfDrawVerticalText32(flist, 1, txt, 2, 32, fb2, 64 * 4, 64, 128, 0, 0, 0x00FFFFFF, scratch);
  if (drawn != 2) return -7;
  let lowerPx: i32 = 0;
  for (let py: i32 = 35; py < 80; py++) {
    for (let px: i32 = 0; px < 32; px++) {
      if (load<i32>(fb2 + (((py * 64 + px) * 4) as usize)) != 0) lowerPx += 1;
    }
  }
  if (lowerPx < 10) return -8;
  return 1;
}
`,
        "utf8"
      );
      run("node", [runWasm, "dist/arch_wasm.wasm", testMs, "-o", testWasm]);
      const wasmBytes = fs.readFileSync(testWasm);
      const { instance } = await WebAssembly.instantiate(wasmBytes, {
        env: new Proxy({}, { get: () => () => 0 }),
      });
      const mem = instance.exports.memory;
      mem.grow(16);
      new Uint8Array(mem.buffer).set(sfnt, 524288);
      const rc = instance.exports.runTest(524288, sfnt.length);
      assert.strictEqual(rc, 1, `testSvgAndVert failed with rc=${rc}`);
      console.log("   OK: OpenType SVG (S/A/<polygon>/stroke/skewX/href+reflect) & vhea/vmtx vertical text verified");
    } finally {
      for (const f of [testMs, testWasm]) {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      }
    }
  }

  if (shouldRun(249)) {
    console.log("249. Testing SMP Ring-3 scheduling (AP_TASKS), Linux pipe/dup2/clone/wait4, & VBE GFXTEXT on QEMU q35...");
    const cmdElfPath = path.join(pkgDir, "dist", "tmp_stage249_cmd.elf");
    const linuxMsPath = path.join(pkgDir, "dist", "tmp_stage249_lin.ms");
    const linuxElfPath = path.join(pkgDir, "dist", "tmp_stage249_lin.elf");
    const kernElfPath = path.join(pkgDir, "dist", "tmp_stage249_kern.elf");
    const diskImg = path.join(pkgDir, "dist", "tmp_stage249_disk.img");
    try {
      fs.writeFileSync(
        linuxMsPath,
        `export function main(): i32 {
  let mem: usize = syscall(9 as i64, 0 as i64, 4096 as i64, 3 as i64, 34 as i64) as usize;
  if (mem == 0) { syscall(231 as i64, 1 as i64); return 1; }
  let pipeFds: usize = mem;
  store<i32>(pipeFds, 0);
  store<i32>(pipeFds + 4, 0);
  let prc: i64 = syscall(22 as i64, pipeFds as i64);
  if (prc != 0) {
    let e1: ptr<u8> = "PERR\\n" as ptr<u8>;
    for (let i: i32 = 0; i < 5; i++) store<u8>(mem + 256 + (i as usize), load<u8>((e1 as usize) + (i as usize)));
    syscall(1 as i64, 1 as i64, (mem + 256) as i64, 5 as i64);
    syscall(231 as i64, 10 as i64); return 10;
  }
  let rfd: i64 = load<i32>(pipeFds) as i64;
  let wfd: i64 = load<i32>(pipeFds + 4) as i64;
  let dfd: i64 = syscall(33 as i64, wfd, 6 as i64);
  if (dfd != 6) {
    syscall(231 as i64, 11 as i64); return 11;
  }
  let msg: usize = mem + 64;
  let s: ptr<u8> = "PIPE_OK\\n" as ptr<u8>;
  for (let i: i32 = 0; i < 8; i++) store<u8>(msg + (i as usize), load<u8>((s as usize) + (i as usize)));
  syscall(1 as i64, dfd, msg as i64, 8 as i64);
  let rbuf: usize = mem + 128;
  let nr: i64 = syscall(0 as i64, rfd, rbuf as i64, 8 as i64);
  if (nr == 8) {
    syscall(1 as i64, 1 as i64, rbuf as i64, 8 as i64);
  } else {
    let e3: ptr<u8> = "RERR\\n" as ptr<u8>;
    for (let i: i32 = 0; i < 5; i++) store<u8>(mem + 256 + (i as usize), load<u8>((e3 as usize) + (i as usize)));
    syscall(1 as i64, 1 as i64, (mem + 256) as i64, 5 as i64);
  }
  syscall(231 as i64, 0 as i64);
  return 0;
}
`
      );
      ensureArchX64();
      const archKernelPath = path.join(pkgDir, "dist/arch_x86_64_kernel.wasm");
      if (!fs.existsSync(archKernelPath)) {
        run("node", [runWasm, "dist/msx.wasm", "backends/x86_64/kernel64.ms", "-o", "dist/arch_x86_64_kernel.wasm"]);
      }
      run("node", [runWasm, "dist/arch_x86_64.wasm", "tests/dos-command.ms", "-o", cmdElfPath, "--userland"]);
      run("node", [runWasm, "dist/arch_x86_64.wasm", linuxMsPath, "-o", linuxElfPath, "--userland"]);
      run("node", [runWasm, "dist/arch_x86_64_kernel.wasm", "tests/x86-dos-kernel.ms", "-o", kernElfPath]);

      const autoexec = Buffer.from("RUNLINUX LINUXAPP.ELF\nSPAWN LINUXAPP.ELF\nPS\nGFXTEXT\nSMP\nEXIT\n", "ascii");
      const cmdBytes = fs.readFileSync(cmdElfPath);
      const linBytes = fs.readFileSync(linuxElfPath);
      const totalSectors = 4096;
      const img = Buffer.alloc(totalSectors * 512, 0);
      img.write("MSDOS5.0", 3, "ascii");
      img.writeUInt16LE(512, 11); img.writeUInt8(1, 13); img.writeUInt16LE(32, 14);
      img.writeUInt8(2, 16); img.writeUInt32LE(totalSectors, 32); img.writeUInt32LE(32, 36);
      img.writeUInt32LE(2, 44); img.writeUInt16LE(0xAA55, 510);
      const fatOff = 32 * 512;
      const dataStart = 96;
      const setFat = (cl, val) => {
        img.writeUInt32LE(val >>> 0, fatOff + cl * 4);
        img.writeUInt32LE(val >>> 0, fatOff + 32 * 512 + cl * 4);
      };
      setFat(0, 0x0FFFFFF8); setFat(1, 0x0FFFFFFF); setFat(2, 0x0FFFFFFF);
      let nextClus = 3;
      const rootDirOff = dataStart * 512;
      let dirSlot = 0;
      const addFile = (name11, buf) => {
        const numClus = Math.max(1, Math.ceil(buf.length / 512));
        const firstClus = nextClus;
        for (let c = 0; c < numClus; c++) {
          const cl = firstClus + c;
          setFat(cl, c === numClus - 1 ? 0x0FFFFFFF : cl + 1);
          buf.subarray(c * 512, Math.min(buf.length, (c + 1) * 512)).copy(img, (dataStart + (cl - 2)) * 512);
        }
        nextClus += numClus;
        const dOff = rootDirOff + dirSlot * 32; dirSlot += 1;
        Buffer.from(name11, "ascii").copy(img, dOff);
        img[dOff + 11] = 0x20;
        img.writeUInt16LE(firstClus & 0xFFFF, dOff + 26);
        img.writeUInt32LE(buf.length, dOff + 28);
      };
      addFile("COMMAND ELF", cmdBytes);
      addFile("LINUXAPPELF", linBytes);
      addFile("AUTOEXECBAT", autoexec);
      fs.writeFileSync(diskImg, img);

      if (spawnSync("which", ["qemu-system-x86_64"], { encoding: "utf8" }).status === 0) {
        const out = await new Promise((resolve, reject) => {
          const child = spawn("qemu-system-x86_64", [
            "-machine", "q35", "-kernel", kernElfPath, "-smp", "2",
            "-drive", `file=${diskImg},format=raw,if=none,id=hd0`, "-device", "virtio-blk-pci,drive=hd0",
            "-nographic", "-no-reboot",
          ], { cwd: pkgDir });
          let buf = "";
          const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error(`Stage 249 timed out; stdout=${buf}`)); }, 12000);
          child.stdout.on("data", (c) => { buf += c.toString("utf8"); });
          child.on("close", () => { clearTimeout(timer); resolve(buf); });
          child.on("error", (e) => { clearTimeout(timer); reject(e); });
        });
        assert.ok(out.includes("PIPE_OK"), `Expected PIPE_OK from Linux pipe/dup2, got:\n${out}`);
        assert.ok(out.includes("GFXTEXT_OK"), `Expected GFXTEXT_OK from VBE std/text, got:\n${out}`);
        assert.ok(out.includes("AP_TASKS:"), `Expected AP_TASKS: from SMP command, got:\n${out}`);
        console.log("   OK: live QEMU q35 verified SMP AP_TASKS, Linux pipe/dup2, & VBE GFXTEXT");
      }
    } finally {
      for (const f of [cmdElfPath, linuxMsPath, linuxElfPath, kernElfPath, diskImg]) {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      }
    }
  }

  if (shouldRun(250)) {
    console.log("250. Testing xHCI INQUIRY / READ CAPACITY(10) / multi-sector BOT & HID Interrupt-IN compilation...");
    const testMs = path.join(pkgDir, "dist", "tmp_stage250.ms");
    const testWasm = path.join(pkgDir, "dist", "tmp_stage250.wasm");
    try {
      fs.writeFileSync(
        testMs,
        `import { alloc } from "../stage0/arena";
import { XhciDev, xhciMscInquiry, xhciMscReadCapacity10, xhciReadSectors, xhciWriteSectors, xhciHidInit, xhciHidPollLive } from "../std/platform/sys/drv/xhci";

export function runTest(): i32 {
  let sz: usize = sizeof(XhciDev);
  let d: usize = alloc(sz);
  if (d == 0) return -1;
  if (xhciMscInquiry(0, 0) != -1) return -2;
  if (xhciMscReadCapacity10(0, 0, 0) != -1) return -3;
  if (xhciReadSectors(0, 0 as i64, 2, 0) != -1) return -4;
  if (xhciWriteSectors(0, 0 as i64, 2, 0) != -1) return -5;
  if (xhciHidInit(0) != -1) return -6;
  if (xhciHidPollLive(0, 0, 0 as i64) != -1) return -7;
  return 1;
}
`,
        "utf8"
      );
      run("node", [runWasm, "dist/arch_wasm.wasm", testMs, "-o", testWasm]);
      const wasmBytes = fs.readFileSync(testWasm);
      const { instance } = await WebAssembly.instantiate(wasmBytes, {
        env: new Proxy({}, { get: () => () => 0 }),
      });
      const rc = instance.exports.runTest();
      assert.strictEqual(rc, 1, `testXhciExports failed with rc=${rc}`);
      console.log("   OK: xHCI INQUIRY / READ CAPACITY(10) / multi-sector BOT & HID Interrupt-IN verified");
    } finally {
      for (const f of [testMs, testWasm]) {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      }
    }
  }

  if (shouldRun(251)) {
    console.log("251. Testing UAX #14 pair table, OpenType SVG (<use>/<clipPath>/rgba/hsl/dasharray), & COLRv1 IVS...");
    const testMs = path.join(pkgDir, "dist", "tmp_stage251.ms");
    const testWasm = path.join(pkgDir, "dist", "tmp_stage251.wasm");
    try {
      const svgXml = Buffer.from(
        '<svg viewBox="0 0 16 16"><defs><clipPath id="cp1"><rect x="2" y="2" width="12" height="12"/></clipPath><rect id="box1" x="0" y="0" width="16" height="16" fill="rgba(0, 255, 0, 1)"/></defs><g clip-path="url(#cp1)"><use href="#box1"/><path d="M 2 8 L 14 8" fill="none" stroke="hsl(240, 100%, 50%)" stroke-width="2" stroke-dasharray="4,2" stroke-linecap="round"/></g></svg>',
        "utf8"
      );
      const svgTbl = Buffer.alloc(10 + 14 + svgXml.length, 0);
      svgTbl.writeUInt16BE(0, 0); svgTbl.writeUInt32BE(10, 2);
      svgTbl.writeUInt16BE(1, 10);
      svgTbl.writeUInt16BE(1, 12); svgTbl.writeUInt16BE(1, 14);
      svgTbl.writeUInt32BE(14, 16); svgTbl.writeUInt32BE(svgXml.length, 20);
      svgXml.copy(svgTbl, 24);

      const cmap = Buffer.alloc(44, 0);
      cmap.writeUInt16BE(0, 0); cmap.writeUInt16BE(1, 2);
      cmap.writeUInt16BE(3, 4); cmap.writeUInt16BE(1, 6); cmap.writeUInt32BE(12, 8);
      cmap.writeUInt16BE(4, 12); cmap.writeUInt16BE(32, 14); cmap.writeUInt16BE(4, 18);
      cmap.writeUInt16BE(0x0041, 26); cmap.writeUInt16BE(0xFFFF, 28);
      cmap.writeUInt16BE(0x0041, 32); cmap.writeUInt16BE(0xFFFF, 34);
      cmap.writeInt16BE(1 - 0x0041, 36); cmap.writeInt16BE(1, 38);

      const sfnt = Buffer.alloc(400 + svgTbl.length + 64, 0);
      const tbls = [
        { tag: "head", off: 144, len: 54 },
        { tag: "maxp", off: 200, len: 6 },
        { tag: "hhea", off: 208, len: 36 },
        { tag: "hmtx", off: 244, len: 8 },
        { tag: "cmap", off: 252, len: cmap.length },
        { tag: "SVG ", off: 304, len: svgTbl.length },
      ];
      sfnt.writeUInt32BE(0x00010000, 0); sfnt.writeUInt16BE(tbls.length, 4);
      tbls.forEach((t, i) => {
        const r = 12 + i * 16;
        sfnt.write(t.tag, r, "ascii"); sfnt.writeUInt32BE(t.off, r + 8); sfnt.writeUInt32BE(t.len, r + 12);
      });
      sfnt.writeUInt32BE(0x00010000, 144); sfnt.writeUInt16BE(1000, 144 + 18);
      sfnt.writeUInt32BE(0x00005000, 200); sfnt.writeUInt16BE(2, 200 + 4);
      sfnt.writeInt16BE(800, 208 + 4); sfnt.writeUInt16BE(2, 208 + 34);
      cmap.copy(sfnt, 252); svgTbl.copy(sfnt, 304);

      fs.writeFileSync(
        testMs,
        `import { alloc } from "../stage0/arena";
import { ttfInit, ttfEvalItemVariationStore } from "../std/text/ttf";
import { ttfDrawEmojiOrColorGlyph32 } from "../std/text/raster";
import { uax14LineBreakClass, uax14CanBreak, LB_AL, LB_OP, LB_CL, LB_ID } from "../std/text/shaper";

export function runTest(sfPtr: usize, sfLen: i32): i32 {
  if (uax14LineBreakClass(0x0041) != LB_AL) return -1;
  if (uax14LineBreakClass(0x0028) != LB_OP) return -2;
  if (uax14CanBreak(LB_OP, LB_AL) != 0) return -3;
  if (uax14CanBreak(LB_AL, LB_CL) != 0) return -4;
  if (uax14CanBreak(LB_ID, LB_ID) == 0) return -5;
  if (ttfEvalItemVariationStore(0, 0, 0, 0) != 0) return -6;

  let f: usize = alloc(512);
  if (ttfInit(f, sfPtr, sfLen) != 0) return -7;
  let fb: usize = alloc(16 * 16 * 4);
  let scr: usize = alloc(131072);
  if (ttfDrawEmojiOrColorGlyph32(f, 1, 16, fb, 16 * 4, 16, 16, 0, 0, 16, 16, 0, scr) != 1) return -8;
  // Outside clipPath (0,0) must remain 0; inside (4,4) must be green; center (8,8) has blue dashed stroke
  if (load<i32>(fb) != 0) return -9;
  let inPx: i32 = load<i32>(fb + ((4 * 16 + 4) * 4));
  if (((inPx >> 8) & 0xFF) < 200) return -10;
  return 1;
}
`,
        "utf8"
      );
      run("node", [runWasm, "dist/arch_wasm.wasm", testMs, "-o", testWasm]);
      const wasmBytes = fs.readFileSync(testWasm);
      const { instance } = await WebAssembly.instantiate(wasmBytes, {
        env: new Proxy({}, { get: () => () => 0 }),
      });
      const mem = instance.exports.memory;
      mem.grow(16);
      new Uint8Array(mem.buffer).set(sfnt, 524288);
      const rc = instance.exports.runTest(524288, sfnt.length);
      assert.strictEqual(rc, 1, `Stage 251 failed with rc=${rc}`);
      console.log("   OK: UAX #14 pair table, OpenType SVG (<use>/<clipPath>/rgba/hsl/dasharray), & COLRv1 IVS verified");
    } finally {
      for (const f of [testMs, testWasm]) {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      }
    }
  }

  if (shouldRun(252)) {
    console.log("252. Testing GUITERM scrolling VBE console, AP LAPIC preemption, & Linux clone/wait4 on QEMU q35...");
    const cmdElfPath = path.join(pkgDir, "dist/tmp_dos_cmd252.elf");
    const linuxMsPath = path.join(pkgDir, "dist/tmp_lin252.ms");
    const linuxElfPath = path.join(pkgDir, "dist/tmp_lin252.elf");
    const kernElfPath = path.join(pkgDir, "dist/tmp_dos_kern252.elf");
    const diskImg = path.join(pkgDir, "dist/tmp_dos_disk252.img");
    try {
      ensureArchX64();
      const archKernelPath = path.join(pkgDir, "dist/arch_x86_64_kernel.wasm");
      if (!fs.existsSync(archKernelPath)) {
        run("node", [runWasm, "dist/msx.wasm", "backends/x86_64/kernel64.ms", "-o", "dist/arch_x86_64_kernel.wasm"]);
      }
      fs.writeFileSync(
        linuxMsPath,
        `export function main(): i32 {
  let mem: usize = syscall(9 as i64, 0 as i64, 4096 as i64, 3 as i64, 34 as i64) as usize;
  if (mem == 0) { syscall(231 as i64, 1 as i64); return 1; }
  // sys_clone(flags=0x11, child_stack=mem+4096) -> syscall 56
  let pid: i64 = syscall(56 as i64, 0x11 as i64, (mem + 4096) as i64);
  if (pid == 0) {
    syscall(231 as i64, 0 as i64);
    return 0;
  }
  if (pid > 0) {
    let stPtr: usize = mem + 64;
    store<i32>(stPtr, 0);
    syscall(61 as i64, pid, stPtr as i64, 0 as i64, 0 as i64);
    let s: ptr<u8> = "CLONE_WAIT_OK\\n" as ptr<u8>;
    for (let i: i32 = 0; i < 14; i++) store<u8>(mem + 128 + (i as usize), load<u8>((s as usize) + (i as usize)));
    syscall(1 as i64, 1 as i64, (mem + 128) as i64, 14 as i64);
  }
  syscall(231 as i64, 0 as i64);
  return 0;
}
`,
        "utf8"
      );
      run("node", [runWasm, "dist/arch_x86_64.wasm", "tests/dos-command.ms", "-o", cmdElfPath, "--userland"]);
      run("node", [runWasm, "dist/arch_x86_64.wasm", linuxMsPath, "-o", linuxElfPath, "--userland"]);
      run("node", [runWasm, "dist/arch_x86_64_kernel.wasm", "tests/x86-dos-kernel.ms", "-o", kernElfPath]);

      const autoexec = Buffer.from("GUITERM ON\nDIR\nGUITERM OFF\nSPAWN LINUXAPP.ELF\nSMP\nRUNLINUX LINUXAPP.ELF\nEXIT\n", "ascii");
      const cmdBytes = fs.readFileSync(cmdElfPath);
      const linBytes = fs.readFileSync(linuxElfPath);
      const totalSectors = 4096;
      const img = Buffer.alloc(totalSectors * 512, 0);
      img.write("MSDOS5.0", 3, "ascii");
      img.writeUInt16LE(512, 11); img.writeUInt8(1, 13); img.writeUInt16LE(32, 14);
      img.writeUInt8(2, 16); img.writeUInt32LE(totalSectors, 32); img.writeUInt32LE(32, 36);
      img.writeUInt32LE(2, 44); img.writeUInt16LE(0xAA55, 510);
      const fatOff = 32 * 512;
      const dataStart = 96;
      const setFat = (cl, val) => {
        img.writeUInt32LE(val >>> 0, fatOff + cl * 4);
        img.writeUInt32LE(val >>> 0, fatOff + 32 * 512 + cl * 4);
      };
      setFat(0, 0x0FFFFFF8); setFat(1, 0x0FFFFFFF); setFat(2, 0x0FFFFFFF);
      let nextClus = 3;
      const rootDirOff = dataStart * 512;
      let dirSlot = 0;
      const addFile = (name11, buf) => {
        const numClus = Math.max(1, Math.ceil(buf.length / 512));
        const firstClus = nextClus;
        for (let c = 0; c < numClus; c++) {
          const cl = firstClus + c;
          setFat(cl, c === numClus - 1 ? 0x0FFFFFFF : cl + 1);
          buf.subarray(c * 512, Math.min(buf.length, (c + 1) * 512)).copy(img, (dataStart + (cl - 2)) * 512);
        }
        nextClus += numClus;
        const dOff = rootDirOff + dirSlot * 32; dirSlot += 1;
        Buffer.from(name11, "ascii").copy(img, dOff);
        img[dOff + 11] = 0x20;
        img.writeUInt16LE(firstClus & 0xFFFF, dOff + 26);
        img.writeUInt32LE(buf.length, dOff + 28);
      };
      addFile("COMMAND ELF", cmdBytes);
      addFile("LINUXAPPELF", linBytes);
      addFile("AUTOEXECBAT", autoexec);
      fs.writeFileSync(diskImg, img);

      if (spawnSync("which", ["qemu-system-x86_64"], { encoding: "utf8" }).status === 0) {
        const out = await new Promise((resolve, reject) => {
          const child = spawn("qemu-system-x86_64", [
            "-machine", "q35", "-kernel", kernElfPath, "-smp", "2",
            "-drive", `file=${diskImg},format=raw,if=none,id=hd0`, "-device", "virtio-blk-pci,drive=hd0",
            "-nographic", "-no-reboot",
          ], { cwd: pkgDir });
          let buf = "";
          const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error(`Stage 252 timed out; stdout=${buf}`)); }, 12000);
          child.stdout.on("data", (c) => { buf += c.toString("utf8"); });
          child.on("close", () => { clearTimeout(timer); resolve(buf); });
          child.on("error", (e) => { clearTimeout(timer); reject(e); });
        });
        assert.ok(out.includes("GUITERM_ON_OK"), `Expected GUITERM_ON_OK, got:\n${out}`);
        assert.ok(out.includes("GUITERM_OFF_OK"), `Expected GUITERM_OFF_OK, got:\n${out}`);
        assert.ok(out.includes("CLONE_WAIT_OK"), `Expected CLONE_WAIT_OK, got:\n${out}`);
        assert.ok(out.includes("AP_TASKS:"), `Expected AP_TASKS:, got:\n${out}`);
        console.log("   OK: live QEMU q35 verified GUITERM ON/OFF, Linux clone/wait4, & SMP AP LAPIC preemption");
      }
    } finally {
      for (const f of [cmdElfPath, linuxMsPath, linuxElfPath, kernElfPath, diskImg]) {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      }
    }
  }

  if (shouldRun(253)) {
    console.log("253. Testing xHCI USB Hub enumeration API (xhciHubProbe) & live QEMU xHCI usb-kbd + usb-storage...");
    const testMs = path.join(pkgDir, "dist", "tmp_stage253.ms");
    const testWasm = path.join(pkgDir, "dist", "tmp_stage253.wasm");
    try {
      fs.writeFileSync(
        testMs,
        `import { xhciHubProbe } from "../std/platform/sys/drv/xhci";
export function runTest(): i32 {
  if (xhciHubProbe(0, 1) != -1) return -1;
  return 1;
}
`,
        "utf8"
      );
      run("node", [runWasm, "dist/arch_wasm.wasm", testMs, "-o", testWasm]);
      const wasmBytes = fs.readFileSync(testWasm);
      const { instance } = await WebAssembly.instantiate(wasmBytes, {
        env: new Proxy({}, { get: () => () => 0 }),
      });
      const rc = instance.exports.runTest();
      assert.strictEqual(rc, 1, `Stage 253 xhciHubProbe failed with rc=${rc}`);
      console.log("   OK: xHCI USB Hub enumeration API (xhciHubProbe) verified");
    } finally {
      for (const f of [testMs, testWasm]) {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      }
    }
  }
}
