// SPDX-License-Identifier: AGPL-3.0-or-later
// Streams H, K, & P: Comprehensive Microkernel Verification Suite (Stages 300-309).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createMediaHostImports } from "../../host/media-bridge.mjs";

export async function runMicrokernelSuite({ pkgDir, run, runWasm, shouldRun }) {
  const ensureCompiler = (outRel, srcRel) => {
    const outAbs = path.join(pkgDir, outRel);
    if (!fs.existsSync(outAbs)) {
      run("node", [runWasm, "dist/msx.wasm", srcRel, "-o", outRel]);
    }
  };

  const resolveFreshCompiler = (distRel, srcRels, tmpRel, tmpFiles) => {
    ensureCompiler(distRel, srcRels[0]);
    const distMtime = fs.statSync(path.join(pkgDir, distRel)).mtimeMs;
    const msxMtime = fs.existsSync(path.join(pkgDir, "dist/msx.wasm"))
      ? fs.statSync(path.join(pkgDir, "dist/msx.wasm")).mtimeMs
      : 0;
    let latestSrcMtime = msxMtime;
    for (const s of srcRels) {
      const sAbs = path.join(pkgDir, s);
      if (fs.existsSync(sAbs)) {
        const mt = fs.statSync(sAbs).mtimeMs;
        if (mt > latestSrcMtime) latestSrcMtime = mt;
      }
    }
    if (distMtime < latestSrcMtime) {
      const tmpAbs = path.join(pkgDir, tmpRel);
      tmpFiles.push(tmpAbs);
      const bootCompiler = fs.existsSync(path.join(pkgDir, "dist/bootstrap.wasm"))
        ? "dist/bootstrap.wasm"
        : "dist/msx.wasm";
      run("node", [runWasm, bootCompiler, srcRels[0], "-o", tmpRel]);
      return tmpRel;
    }
    return distRel;
  };

  if (shouldRun(300)) {
    console.log("300. Running comprehensive microkernel test suite (tests/microkernel-test.ms) via dist/msx.wasm...");
    const outWasmRel = "dist/tmp_microkernel_test_300.wasm";
    const outWasmAbs = path.join(pkgDir, outWasmRel);
    try {
      run("node", [runWasm, "dist/msx.wasm", "tests/microkernel-test.ms", "-o", outWasmRel]);
      await WebAssembly.compile(fs.readFileSync(outWasmAbs));
      const res = spawnSync("node", [runWasm, outWasmRel], { cwd: pkgDir, encoding: "utf8" });
      assert.equal(
        res.status,
        0,
        `microkernel-test.ms failed with exit ${res.status}\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`
      );
      assert.ok(
        res.stdout.includes("MICROKERNEL-TEST OK"),
        `Expected MICROKERNEL-TEST OK in stdout, got:\n${res.stdout}`
      );
      for (const marker of [
        "PILLAR 1 OK",
        "PILLAR 2 OK",
        "PILLAR 3 OK",
        "PILLAR 4 OK",
        "PILLAR 5 OK",
        "PILLAR 6 OK",
        "PILLAR 7 OK",
      ]) {
        assert.ok(res.stdout.includes(marker), `Missing marker ${marker} in stdout:\n${res.stdout}`);
      }
      console.log("   OK: all 7 microkernel pillars verified via dist/msx.wasm (MICROKERNEL-TEST OK)");
    } finally {
      if (fs.existsSync(outWasmAbs)) fs.unlinkSync(outWasmAbs);
    }
  }

  if (shouldRun(301)) {
    console.log("301. Compiling microkernel-arch-smoke.ms & ArchHal backends (wasm, x86_64, aarch64, riscv32) + 3-Arch QEMU boot...");

    const tmpFiles = [];
    const regTmp = (rel) => {
      const abs = path.join(pkgDir, rel);
      tmpFiles.push(abs);
      return { rel, abs };
    };

    const wasmSmoke = regTmp("dist/tmp_smoke_231.wasm");
    const x64Smoke = regTmp("dist/tmp_smoke_231_x64.elf");
    const a64Smoke = regTmp("dist/tmp_smoke_231_a64.img");
    const rv32Smoke = regTmp("dist/tmp_smoke_231_rv32.bin");

    const wsimWrapper = regTmp("dist/tmp_smoke_wsim_231.ms");
    const smokeLib = regTmp("dist/tmp_smoke_lib_231.ms");
    const wsimOut = regTmp("dist/tmp_smoke_wsim_231.wasm");
    const x64Wrapper = regTmp("dist/tmp_smoke_x64_hal_231.ms");
    const x64Out = regTmp("dist/tmp_smoke_x64_hal_231.elf");
    const x64Serial = regTmp("dist/tmp_smoke_x64_231_serial.log");
    const a64Wrapper = regTmp("dist/tmp_smoke_a64_hal_231.ms");
    const a64Out = regTmp("dist/tmp_smoke_a64_hal_231.img");
    const a64Serial = regTmp("dist/tmp_smoke_a64_231_serial.log");
    const rv32Wrapper = regTmp("dist/tmp_smoke_rv32_hal_231.ms");
    const rv32Out = regTmp("dist/tmp_smoke_rv32_hal_231.bin");
    const rv32Elf = regTmp("dist/tmp_smoke_rv32_hal_231.elf");
    const rv32Serial = regTmp("dist/tmp_smoke_rv32_231_serial.log");

    try {
      const archWasm = resolveFreshCompiler(
        "dist/arch_wasm.wasm",
        ["backends/wasm/wasm.ms", "src/wasm-emitter.ms"],
        "dist/tmp_arch_wasm_301.wasm",
        tmpFiles
      );
      const archX64Kernel = resolveFreshCompiler(
        "dist/arch_x86_64_kernel.wasm",
        ["backends/x86_64/kernel64.ms", "backends/x86_64/codegen.ms"],
        "dist/tmp_arch_x64_kernel_301.wasm",
        tmpFiles
      );
      const archA64Baremetal = resolveFreshCompiler(
        "dist/arch_aarch64_baremetal.wasm",
        ["backends/aarch64/baremetal.ms", "backends/aarch64/codegen.ms"],
        "dist/tmp_arch_a64_bm_301.wasm",
        tmpFiles
      );
      const archRv32Baremetal = resolveFreshCompiler(
        "dist/arch_riscv32_baremetal.wasm",
        ["backends/riscv32/baremetal.ms", "backends/riscv32/codegen.ms"],
        "dist/tmp_arch_rv32_bm_301.wasm",
        tmpFiles
      );
      const archRv32Elf32 = resolveFreshCompiler(
        "dist/arch_riscv32_elf32.wasm",
        ["backends/riscv32/elf32.ms", "backends/riscv32/codegen.ms"],
        "dist/tmp_arch_rv32_elf32_301.wasm",
        tmpFiles
      );

      // A) Direct arch-neutral compilation across all 4 target backends
      run("node", [runWasm, archWasm, "tests/microkernel-arch-smoke.ms", "-o", wasmSmoke.rel]);
      await WebAssembly.compile(fs.readFileSync(wasmSmoke.abs));
      const wRes = spawnSync("node", [runWasm, wasmSmoke.rel], { cwd: pkgDir, encoding: "utf8" });
      assert.equal(wRes.status, 0, `smoke WASM failed (${wRes.status}): ${wRes.stderr}`);

      run("node", [runWasm, archX64Kernel, "tests/microkernel-arch-smoke.ms", "-o", x64Smoke.rel]);
      const x64ElfBuf = fs.readFileSync(x64Smoke.abs);
      assert.equal(x64ElfBuf.subarray(0, 4).toString("latin1"), "\x7fELF");

      run("node", [runWasm, archA64Baremetal, "tests/microkernel-arch-smoke.ms", "-o", a64Smoke.rel]);
      const a64ImgBuf = fs.readFileSync(a64Smoke.abs);
      assert.equal(a64ImgBuf.readUInt32LE(0), 0xD53800A0);

      run("node", [runWasm, archRv32Baremetal, "tests/microkernel-arch-smoke.ms", "-o", rv32Smoke.rel]);
      const rv32BinBuf = fs.readFileSync(rv32Smoke.abs);
      assert.ok(rv32BinBuf.length > 1024, "Expected non-trivial RV32 baremetal binary");

      // B) Link ArchHal backends + microkernel-arch-smoke.ms (strip standalone main() into tmp library)
      const smokeSrc = fs
        .readFileSync(path.join(pkgDir, "tests/microkernel-arch-smoke.ms"), "utf8")
        .replace("export fn main(): i32 {", "export fn smokeStandaloneMain(): i32 {");
      fs.writeFileSync(smokeLib.abs, smokeSrc);

      fs.writeFileSync(
        wsimWrapper.abs,
        [
          'import { stdAlloc, stdArenaInit } from "../std/alloc/arena";',
          'import { alignUpPage } from "../std/sys/core/types";',
          'import { ArchHal } from "../std/sys/arch/hal";',
          'import { WasmSimHalState, provideWasmSimHal } from "../std/sys/arch/wasm_sim";',
          'import { smokeMicrokernelWithHal } from "./tmp_smoke_lib_231";',
          "",
          "export fn main(): i32 {",
          "  stdArenaInit(64);",
          "  let hal: ArchHal = provideWasmSimHal();",
          "  let halPtr: usize = hal as usize;",
          "  let ramBase: usize = alignUpPage(stdAlloc(131072 + 4096));",
          "  let rc: i32 = smokeMicrokernelWithHal(halPtr, ramBase, 131072 as usize);",
          "  if (rc != 0) return rc;",
          "  let st: WasmSimHalState = changetype<WasmSimHalState>(hal.statePtr);",
          "  if (st.consoleTotalBytes < 26) return 99;",
          "  return 0;",
          "}",
          "",
        ].join("\n")
      );
      run("node", [runWasm, archWasm, wsimWrapper.rel, "-o", wsimOut.rel]);
      const wsRun = spawnSync("node", [runWasm, wsimOut.rel], { cwd: pkgDir, encoding: "utf8" });
      assert.equal(wsRun.status, 0, `wasm_sim linked smoke failed (${wsRun.status}): ${wsRun.stderr}`);

      fs.writeFileSync(
        x64Wrapper.abs,
        [
          'import { stdAlloc, stdArenaInit } from "../std/alloc/arena";',
          'import { alignUpPage, memZero } from "../std/sys/core/types";',
          'import { ArchHal } from "../std/sys/arch/hal";',
          'import { X86HalState, x86HalInitAt } from "../std/sys/arch/x86_64";',
          'import { serialInit, serialWrite } from "../std/sys/rtos/x86_mmio";',
          'import { smokeMicrokernelWithHal } from "./tmp_smoke_lib_231";',
          "",
          "export fn main(): i32 {",
          "  serialInit();",
          "  stdArenaInit(64);",
          "  let halPtr: usize = stdAlloc(sizeof(ArchHal));",
          "  let stateBuf: usize = stdAlloc(sizeof(X86HalState));",
          "  let ptPool: usize = alignUpPage(stdAlloc(65 * 4096));",
          "  memZero(halPtr, sizeof(ArchHal));",
          "  memZero(stateBuf, sizeof(X86HalState));",
          "  x86HalInitAt(halPtr, stateBuf, ptPool, 64, 0 as usize);",
          "  // Keep IF masked because kernel64 boots with cli and no 64-bit IDT loaded",
          "  changetype<X86HalState>(stateBuf).irqEnabled = 0;",
          "  let ramBase: usize = alignUpPage(stdAlloc(131072 + 4096));",
          "  let rc: i32 = smokeMicrokernelWithHal(halPtr, ramBase, 131072 as usize);",
          "  if (rc != 0) {",
          '    serialWrite("SMOKE-RC:" as usize, 9);',
          "    let d1: u8 = (48 + (rc / 10)) as u8;",
          "    let d0: u8 = (48 + (rc % 10)) as u8;",
          "    let buf: usize = stdAlloc(4);",
          "    store<u8>(buf, d1); store<u8>(buf + 1, d0); store<u8>(buf + 2, 10 as u8);",
          "    serialWrite(buf, 3);",
          "  }",
          "  return rc;",
          "}",
          "",
        ].join("\n")
      );
      run("node", [runWasm, archX64Kernel, x64Wrapper.rel, "-o", x64Out.rel]);
      assert.equal(fs.readFileSync(x64Out.abs).subarray(0, 4).toString("latin1"), "\x7fELF");

      fs.writeFileSync(
        a64Wrapper.abs,
        [
          'import { stdAlloc, stdArenaInit } from "../std/alloc/arena";',
          'import { alignUpPage, memZero } from "../std/sys/core/types";',
          'import { ArchHal, halConsoleWrite } from "../std/sys/arch/hal";',
          'import { Arm64HalState, arm64HalInitAt, arm64HalSetUartBase } from "../std/sys/arch/aarch64";',
          'import { smokeMicrokernelWithHal } from "./tmp_smoke_lib_231";',
          "",
          "export fn main(): i32 {",
          "  stdArenaInit(16);",
          "  let halPtr: usize = stdAlloc(sizeof(ArchHal));",
          "  let stateBuf: usize = stdAlloc(sizeof(Arm64HalState));",
          "  let kTtbr0: usize = alignUpPage(stdAlloc(2 * 4096));",
          "  let ptPool: usize = alignUpPage(stdAlloc(65 * 4096));",
          "  memZero(halPtr, sizeof(ArchHal));",
          "  memZero(stateBuf, sizeof(Arm64HalState));",
          "  memZero(kTtbr0, 4096);",
          "  arm64HalInitAt(halPtr, stateBuf, ptPool, 64, kTtbr0, 0x3F201000 as usize, 0 as usize, 0 as usize);",
          "  arm64HalSetUartBase(halPtr, 0x3F201000 as usize);",
          "  let ramBase: usize = alignUpPage(stdAlloc(131072 + 4096));",
          "  let rc: i32 = smokeMicrokernelWithHal(halPtr, ramBase, 131072 as usize);",
          "  if (rc != 0) {",
          '    halConsoleWrite(halPtr, "SMOKE-RC:" as usize, 9);',
          "    let d1: u8 = (48 + (rc / 10)) as u8;",
          "    let d0: u8 = (48 + (rc % 10)) as u8;",
          "    let buf: usize = stdAlloc(4);",
          "    store<u8>(buf, d1); store<u8>(buf + 1, d0); store<u8>(buf + 2, 10 as u8);",
          "    halConsoleWrite(halPtr, buf, 3);",
          "  }",
          "  return rc;",
          "}",
          "",
        ].join("\n")
      );
      run("node", [runWasm, archA64Baremetal, a64Wrapper.rel, "-o", a64Out.rel]);
      assert.equal(fs.readFileSync(a64Out.abs).readUInt32LE(0), 0xD53800A0);

      fs.writeFileSync(
        rv32Wrapper.abs,
        [
          'import { stdAlloc, stdArenaInit } from "../std/alloc/arena";',
          'import { alignUpPage, memZero } from "../std/sys/core/types";',
          'import { ArchHal, halConsoleWrite } from "../std/sys/arch/hal";',
          'import { RV32_UART_DEFAULT, Rv32HalState, rv32HalInitAt } from "../std/sys/arch/riscv32";',
          'import { smokeMicrokernelWithHal } from "./tmp_smoke_lib_231";',
          "",
          "export fn main(): i32 {",
          "  // Keep initial arena = 8 pages (512KB) so heap stays below SP=0x80100000 in elf32.ms",
          "  stdArenaInit(8);",
          "  let halPtr: usize = stdAlloc(sizeof(ArchHal));",
          "  let stateBuf: usize = stdAlloc(sizeof(Rv32HalState));",
          "  let kRoot: usize = alignUpPage(stdAlloc(2 * 4096));",
          "  let ptPool: usize = alignUpPage(stdAlloc(33 * 4096));",
          "  memZero(halPtr, sizeof(ArchHal));",
          "  memZero(stateBuf, sizeof(Rv32HalState));",
          "  memZero(kRoot, 4096);",
          "  rv32HalInitAt(halPtr, stateBuf, ptPool, 32, kRoot, RV32_UART_DEFAULT, 0 as usize);",
          "  let ramBase: usize = alignUpPage(stdAlloc(131072 + 4096));",
          "  let rc: i32 = smokeMicrokernelWithHal(halPtr, ramBase, 131072 as usize);",
          "  if (rc != 0) {",
          '    halConsoleWrite(halPtr, "SMOKE-RC:" as usize, 9);',
          "    let d1: u8 = (48 + (rc / 10)) as u8;",
          "    let d0: u8 = (48 + (rc % 10)) as u8;",
          "    let buf: usize = stdAlloc(4);",
          "    store<u8>(buf, d1); store<u8>(buf + 1, d0); store<u8>(buf + 2, 10 as u8);",
          "    halConsoleWrite(halPtr, buf, 3);",
          "  }",
          "  return rc;",
          "}",
          "",
        ].join("\n")
      );
      run("node", [runWasm, archRv32Baremetal, rv32Wrapper.rel, "-o", rv32Out.rel]);
      assert.ok(fs.readFileSync(rv32Out.abs).length > 1024, "Expected non-trivial linked RV32 binary");
      run("node", [runWasm, archRv32Elf32, rv32Wrapper.rel, "-o", rv32Elf.rel]);
      const rv32ElfBuf = fs.readFileSync(rv32Elf.abs);
      assert.equal(rv32ElfBuf.subarray(0, 4).toString("latin1"), "\x7fELF");
      assert.equal(rv32ElfBuf.readUInt16LE(18), 243); // EM_RISCV

      // C) Live 3-Arch QEMU Boot: x86_64 + AArch64 (raspi3b) + RISC-V32 (virt)
      const bootedArches = [];

      if (spawnSync("which", ["qemu-system-x86_64"], { encoding: "utf8" }).status === 0) {
        if (fs.existsSync(x64Serial.abs)) fs.unlinkSync(x64Serial.abs);
        const qRes = spawnSync(
          "timeout",
          [
            "5",
            "qemu-system-x86_64",
            "-kernel",
            x64Out.rel,
            "-display",
            "none",
            "-no-reboot",
            "-serial",
            `file:${x64Serial.abs}`,
          ],
          { cwd: pkgDir, encoding: "utf8" }
        );
        const serialTxt = fs.existsSync(x64Serial.abs) ? fs.readFileSync(x64Serial.abs, "utf8") : "";
        assert.ok(
          serialTxt.includes("MICROKERNEL-ARCH-SMOKE OK"),
          `Expected MICROKERNEL-ARCH-SMOKE OK on QEMU x86_64 COM1 serial, got (status=${qRes.status}): ${JSON.stringify(serialTxt)} stderr=${qRes.stderr}`
        );
        bootedArches.push("x86_64");
      }

      if (spawnSync("which", ["qemu-system-aarch64"], { encoding: "utf8" }).status === 0) {
        if (fs.existsSync(a64Serial.abs)) fs.unlinkSync(a64Serial.abs);
        const qRes = spawnSync(
          "timeout",
          [
            "3",
            "qemu-system-aarch64",
            "-M",
            "raspi3b",
            "-kernel",
            a64Out.rel,
            "-display",
            "none",
            "-serial",
            `file:${a64Serial.abs}`,
          ],
          { cwd: pkgDir, encoding: "utf8" }
        );
        const serialTxt = fs.existsSync(a64Serial.abs) ? fs.readFileSync(a64Serial.abs, "utf8") : "";
        assert.ok(
          serialTxt.includes("MICROKERNEL-ARCH-SMOKE OK"),
          `Expected MICROKERNEL-ARCH-SMOKE OK on QEMU AArch64 raspi3b PL011 serial, got (status=${qRes.status}): ${JSON.stringify(serialTxt)} stderr=${qRes.stderr}`
        );
        bootedArches.push("aarch64");
      }

      if (spawnSync("which", ["qemu-system-riscv32"], { encoding: "utf8" }).status === 0) {
        if (fs.existsSync(rv32Serial.abs)) fs.unlinkSync(rv32Serial.abs);
        const qRes = spawnSync(
          "timeout",
          [
            "3",
            "qemu-system-riscv32",
            "-M",
            "virt",
            "-bios",
            "none",
            "-kernel",
            rv32Elf.rel,
            "-display",
            "none",
            "-serial",
            `file:${rv32Serial.abs}`,
          ],
          { cwd: pkgDir, encoding: "utf8" }
        );
        const serialTxt = fs.existsSync(rv32Serial.abs) ? fs.readFileSync(rv32Serial.abs, "utf8") : "";
        assert.ok(
          serialTxt.includes("MICROKERNEL-ARCH-SMOKE OK"),
          `Expected MICROKERNEL-ARCH-SMOKE OK on QEMU RISC-V32 virt NS16550 serial, got (status=${qRes.status}): ${JSON.stringify(serialTxt)} stderr=${qRes.stderr}`
        );
        bootedArches.push("riscv32");
      }

      console.log(
        `   OK: multi-arch microkernel-arch-smoke + ArchHal backends compiled (wasm, x86_64, aarch64, riscv32) & QEMU booted [${bootedArches.join(", ")}]`
      );
    } finally {
      for (const f of tmpFiles) {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      }
    }
  }

  if (shouldRun(302)) {
    console.log("302. Compiling & executing tests/microkernel-test.ms with dist/arch_wasm.wasm & dist/arch_x86_64.wasm (ELF64)...");
    ensureCompiler("dist/arch_wasm.wasm", "backends/wasm/wasm.ms");
    ensureCompiler("dist/arch_x86_64.wasm", "backends/x86_64/elf64.ms");

    const msxMtime = fs.existsSync(path.join(pkgDir, "dist/msx.wasm"))
      ? fs.statSync(path.join(pkgDir, "dist/msx.wasm")).mtimeMs
      : 0;
    const tmpArchWasmRel = "dist/tmp_arch_wasm_232.wasm";
    const tmpArchWasmAbs = path.join(pkgDir, tmpArchWasmRel);
    const tmpArchX64Rel = "dist/tmp_arch_x86_64_232.wasm";
    const tmpArchX64Abs = path.join(pkgDir, tmpArchX64Rel);
    const outWasmRel = "dist/tmp_microkernel_232.wasm";
    const outWasmAbs = path.join(pkgDir, outWasmRel);
    const outElfRel = "dist/tmp_microkernel_232_x64.elf";
    const outElfAbs = path.join(pkgDir, outElfRel);

    try {
      let wasmCompilerRel = "dist/arch_wasm.wasm";
      if (fs.statSync(path.join(pkgDir, wasmCompilerRel)).mtimeMs < msxMtime) {
        const bootCompiler = fs.existsSync(path.join(pkgDir, "dist/bootstrap.wasm"))
          ? "dist/bootstrap.wasm"
          : "dist/msx.wasm";
        run("node", [runWasm, bootCompiler, "backends/wasm/wasm.ms", "-o", tmpArchWasmRel]);
        wasmCompilerRel = tmpArchWasmRel;
      }

      let x64CompilerRel = "dist/arch_x86_64.wasm";
      if (fs.statSync(path.join(pkgDir, x64CompilerRel)).mtimeMs < msxMtime) {
        const bootCompiler = fs.existsSync(path.join(pkgDir, "dist/bootstrap.wasm"))
          ? "dist/bootstrap.wasm"
          : "dist/msx.wasm";
        run("node", [runWasm, bootCompiler, "backends/x86_64/elf64.ms", "-o", tmpArchX64Rel]);
        x64CompilerRel = tmpArchX64Rel;
      }

      run("node", [runWasm, wasmCompilerRel, "tests/microkernel-test.ms", "-o", outWasmRel]);
      await WebAssembly.compile(fs.readFileSync(outWasmAbs));
      const wRes = spawnSync("node", [runWasm, outWasmRel], { cwd: pkgDir, encoding: "utf8" });
      assert.equal(
        wRes.status,
        0,
        `arch_wasm microkernel-test.ms failed (${wRes.status})\nSTDOUT:\n${wRes.stdout}\nSTDERR:\n${wRes.stderr}`
      );
      assert.ok(wRes.stdout.includes("MICROKERNEL-TEST OK"), `Expected MICROKERNEL-TEST OK from arch_wasm:\n${wRes.stdout}`);

      run("node", [runWasm, x64CompilerRel, "tests/microkernel-test.ms", "-o", outElfRel]);
      const elfBuf = fs.readFileSync(outElfAbs);
      assert.equal(elfBuf.subarray(0, 4).toString("latin1"), "\x7fELF");
      assert.equal(elfBuf.readUInt16LE(18), 62); // EM_X86_64

      if (process.platform === "linux" && process.arch === "x64") {
        fs.chmodSync(outElfAbs, 0o755);
        const eRes = spawnSync(`./${outElfRel}`, [], { cwd: pkgDir, encoding: "utf8" });
        assert.equal(
          eRes.status,
          0,
          `ELF64 microkernel-test.ms failed (${eRes.status})\nSTDOUT:\n${eRes.stdout}\nSTDERR:\n${eRes.stderr}`
        );
        assert.ok(
          eRes.stdout.includes("MICROKERNEL-TEST OK"),
          `Expected MICROKERNEL-TEST OK from ELF64:\n${eRes.stdout}`
        );
        console.log("   OK: tests/microkernel-test.ms verified via arch_wasm AND native Linux x86-64 ELF64 execution");
      } else {
        console.log("   OK: tests/microkernel-test.ms verified via arch_wasm & ELF64 emitted cleanly");
      }
    } finally {
      for (const f of [tmpArchWasmAbs, tmpArchX64Abs, outWasmAbs, outElfAbs]) {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      }
    }
  }

  if (shouldRun(303)) {
    console.log("303. Compiling & executing tests/microkernel-wave3-test.ms via dist/msx.wasm & dist/arch_x86_64.wasm (ELF64)...");
    const tmpFiles = [];
    const outWasmRel = "dist/tmp_microkernel_wave3_303.wasm";
    const outWasmAbs = path.join(pkgDir, outWasmRel);
    const outElfRel = "dist/tmp_microkernel_wave3_303_x64.elf";
    const outElfAbs = path.join(pkgDir, outElfRel);
    tmpFiles.push(outWasmAbs, outElfAbs);

    const expectedMarkers = [
      "WAVE3-EMITTER OK",
      "WAVE3-KLOG-KPANIC OK",
      "WAVE3-VIRTIO-NET-MMIO OK",
      "WAVE3-MICRO-POSIX OK",
      "MICROKERNEL-WAVE3 OK",
    ];

    try {
      // 1) Compile & execute via dist/msx.wasm (+ WebAssembly.compile validation)
      run("node", [runWasm, "dist/msx.wasm", "tests/microkernel-wave3-test.ms", "-o", outWasmRel]);
      await WebAssembly.compile(fs.readFileSync(outWasmAbs));
      const wRes = spawnSync("node", [runWasm, outWasmRel], { cwd: pkgDir, encoding: "utf8" });
      assert.equal(
        wRes.status,
        0,
        `msx.wasm microkernel-wave3-test.ms failed (${wRes.status})\nSTDOUT:\n${wRes.stdout}\nSTDERR:\n${wRes.stderr}`
      );
      for (const marker of expectedMarkers) {
        assert.ok(wRes.stdout.includes(marker), `Missing marker ${marker} in msx.wasm stdout:\n${wRes.stdout}`);
      }

      // 2) Compile & execute via dist/arch_x86_64.wasm (ELF64 native execution on Linux x64)
      const x64CompilerRel = resolveFreshCompiler(
        "dist/arch_x86_64.wasm",
        ["backends/x86_64/elf64.ms", "backends/x86_64/codegen.ms"],
        "dist/tmp_arch_x86_64_303.wasm",
        tmpFiles
      );
      run("node", [runWasm, x64CompilerRel, "tests/microkernel-wave3-test.ms", "-o", outElfRel]);
      const elfBuf = fs.readFileSync(outElfAbs);
      assert.equal(elfBuf.subarray(0, 4).toString("latin1"), "\x7fELF");
      assert.equal(elfBuf.readUInt16LE(18), 62); // EM_X86_64

      if (process.platform === "linux" && process.arch === "x64") {
        fs.chmodSync(outElfAbs, 0o755);
        const eRes = spawnSync(`./${outElfRel}`, [], { cwd: pkgDir, encoding: "utf8" });
        assert.equal(
          eRes.status,
          0,
          `ELF64 microkernel-wave3-test.ms failed (${eRes.status})\nSTDOUT:\n${eRes.stdout}\nSTDERR:\n${eRes.stderr}`
        );
        for (const marker of expectedMarkers) {
          assert.ok(eRes.stdout.includes(marker), `Missing marker ${marker} in ELF64 stdout:\n${eRes.stdout}`);
        }
        console.log("   OK: tests/microkernel-wave3-test.ms verified via dist/msx.wasm AND native Linux x86-64 ELF64 execution");
      } else {
        console.log("   OK: tests/microkernel-wave3-test.ms verified via dist/msx.wasm & ELF64 emitted cleanly");
      }
    } finally {
      for (const f of tmpFiles) {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      }
    }
  }

  if (shouldRun(304)) {
    console.log("304. Running capability-based zero-copy multimedia & presentation suite (tests/media-present-test.ms)...");
    const tmpFiles = [];
    const outWasmRel = "dist/tmp_media_present_304.wasm";
    const outWasmAbs = path.join(pkgDir, outWasmRel);
    const outElfRel = "dist/tmp_media_present_304_x64.elf";
    const outElfAbs = path.join(pkgDir, outElfRel);
    tmpFiles.push(outWasmAbs, outElfAbs);

    const expectedMarkers = [
      "LAYER 1 FORMAT+CLOCK OK",
      "LAYER 1 POOL+FANOUT OK",
      "LAYER 1 GRAPH OK",
      "LAYER 2 SCENE+COMPOSITOR OK",
      "LAYER 3 SERVERS OK",
      "WAVE 2 CALLBACK+NV12 OK",
      "WAVE 2 VIEW+INPUT+TEX OK",
      "WAVE 2 IOURING+SCANOUT OK",
      "WAVE 3 VIRTIO-SND+GRAPH OK",
      "WAVE 3 CODECS+SCANOUT OK",
      "WAVE 4 GFX-COMPOSITOR OK",
      "WAVE 4 VIRTIO-INPUT OK",
      "WAVE 5 SYNC+CODECS OK",
      "MEDIA-PRESENT-TEST OK",
    ];

    try {
      run("node", [runWasm, "dist/msx.wasm", "tests/media-present-test.ms", "-o", outWasmRel]);
      await WebAssembly.compile(fs.readFileSync(outWasmAbs));
      const wRes = spawnSync("node", [runWasm, outWasmRel], { cwd: pkgDir, encoding: "utf8" });
      assert.equal(
        wRes.status,
        0,
        `msx.wasm media-present-test.ms failed (${wRes.status})\nSTDOUT:\n${wRes.stdout}\nSTDERR:\n${wRes.stderr}`
      );
      for (const marker of expectedMarkers) {
        assert.ok(wRes.stdout.includes(marker), `Missing marker ${marker} in msx.wasm stdout:\n${wRes.stdout}`);
      }

      const x64CompilerRel = resolveFreshCompiler(
        "dist/arch_x86_64.wasm",
        ["backends/x86_64/elf64.ms", "backends/x86_64/codegen.ms"],
        "dist/tmp_arch_x86_64_304.wasm",
        tmpFiles
      );
      run("node", [runWasm, x64CompilerRel, "tests/media-present-test.ms", "-o", outElfRel]);
      const elfBuf = fs.readFileSync(outElfAbs);
      assert.equal(elfBuf.subarray(0, 4).toString("latin1"), "\x7fELF");
      assert.equal(elfBuf.readUInt16LE(18), 62); // EM_X86_64

      if (process.platform === "linux" && process.arch === "x64") {
        fs.chmodSync(outElfAbs, 0o755);
        const eRes = spawnSync(`./${outElfRel}`, [], { cwd: pkgDir, encoding: "utf8" });
        assert.equal(
          eRes.status,
          0,
          `ELF64 media-present-test.ms failed (${eRes.status})\nSTDOUT:\n${eRes.stdout}\nSTDERR:\n${eRes.stderr}`
        );
        for (const marker of expectedMarkers) {
          assert.ok(eRes.stdout.includes(marker), `Missing marker ${marker} in ELF64 stdout:\n${eRes.stdout}`);
        }
        console.log("   OK: tests/media-present-test.ms verified via dist/msx.wasm AND native Linux x86-64 ELF64 execution");
      } else {
        console.log("   OK: tests/media-present-test.ms verified via dist/msx.wasm & ELF64 emitted cleanly");
      }
    } finally {
      for (const f of tmpFiles) {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      }
    }
  }

  if (shouldRun(305)) {
    console.log("305. Booting bare-metal media/present QEMU kernel & testing host/media-bridge.mjs...");
    const tmpFiles = [];
    const outWasmRel = "dist/tmp_media_qemu_305.wasm";
    const outWasmAbs = path.join(pkgDir, outWasmRel);
    const outElfRel = "dist/tmp_media_qemu_305.elf";
    const outElfAbs = path.join(pkgDir, outElfRel);
    const serialAbs = path.join(pkgDir, "dist/tmp_media_qemu_305_serial.log");
    tmpFiles.push(outWasmAbs, outElfAbs, serialAbs);

    const qemuMarkers = [
      "MEDIA-QEMU-GRAPH OK",
      "MEDIA-QEMU-COMPOSITOR OK",
      "MEDIA-QEMU-INPUT OK",
      "MEDIA-QEMU-ALL OK",
    ];

    try {
      // 1) Dual-target WASM verification of media-present-qemu-kernel.ms
      run("node", [runWasm, "dist/msx.wasm", "tests/media-present-qemu-kernel.ms", "-o", outWasmRel]);
      await WebAssembly.compile(fs.readFileSync(outWasmAbs));
      const wRes = spawnSync("node", [runWasm, outWasmRel], { cwd: pkgDir, encoding: "utf8" });
      assert.equal(wRes.status, 0, `WASM media-present-qemu-kernel failed:\n${wRes.stdout}\n${wRes.stderr}`);

      // 2) Bare-metal x86-64 ELF64 Multiboot1 kernel compilation + live QEMU boot
      const kernCompilerRel = resolveFreshCompiler(
        "dist/arch_x86_64_kernel.wasm",
        ["backends/x86_64/kernel64.ms", "backends/x86_64/codegen.ms"],
        "dist/tmp_arch_x86_64_kernel_305.wasm",
        tmpFiles
      );
      run("node", [runWasm, kernCompilerRel, "tests/media-present-qemu-kernel.ms", "-o", outElfRel]);
      const elfBuf = fs.readFileSync(outElfAbs);
      assert.equal(elfBuf.subarray(0, 4).toString("latin1"), "\x7fELF", "expected ELF64 multiboot kernel");

      if (spawnSync("which", ["qemu-system-x86_64"], { encoding: "utf8" }).status === 0) {
        if (fs.existsSync(serialAbs)) fs.unlinkSync(serialAbs);
        spawnSync(
          "timeout",
          [
            "5",
            "qemu-system-x86_64",
            "-kernel",
            outElfRel,
            "-display",
            "none",
            "-no-reboot",
            "-serial",
            `file:${serialAbs}`,
          ],
          { cwd: pkgDir, encoding: "utf8" }
        );
        const serialTxt = fs.existsSync(serialAbs) ? fs.readFileSync(serialAbs, "utf8") : "";
        for (const m of qemuMarkers) {
          assert.ok(serialTxt.includes(m), `Missing QEMU marker '${m}' in serial output:\n${serialTxt}`);
        }
        console.log("   OK: live QEMU x86_64 booted & passed MEDIA-QEMU-{GRAPH,COMPOSITOR,INPUT,ALL}");
      } else {
        console.log("   SKIP: qemu-system-x86_64 not installed (compiled ELF64 + WASM verified)");
      }

      // 3) Verify host/media-bridge.mjs (canvas RGBA8 stride present, audio F32 sink, monotonic ns)
      const presentedPixels = new Uint8ClampedArray(4 * 4 * 4);
      const mockCanvas = {
        width: 4,
        height: 4,
        getContext() {
          return {
            createImageData(w, h) {
              return { width: w, height: h, data: new Uint8ClampedArray(w * h * 4) };
            },
            putImageData(img) {
              presentedPixels.set(img.data);
            },
          };
        },
      };
      const audioSink = { chunks: [], totalFrames: 0 };
      const mem = new WebAssembly.Memory({ initial: 1 });
      const mediaImports = createMediaHostImports(() => mem, mockCanvas, { audioSink });

      const memU8 = new Uint8Array(mem.buffer);
      // Fill 4x4 RGBA8 at offset 256 with stride 20 (4px * 4 + 4 pad bytes)
      for (let y = 0; y < 4; y++) {
        for (let x = 0; x < 4; x++) {
          const off = 256 + y * 20 + x * 4;
          memU8[off + 0] = 0x11;
          memU8[off + 1] = 0x22;
          memU8[off + 2] = 0x33;
          memU8[off + 3] = 0xFF;
        }
      }
      assert.equal(mediaImports.media_present_rgba8(256, 4, 4, 20), 0);
      assert.equal(presentedPixels[0], 0x11);
      assert.equal(presentedPixels[1], 0x22);
      assert.equal(presentedPixels[2], 0x33);
      assert.equal(presentedPixels[3], 0xFF);
      assert.equal(presentedPixels[60], 0x11);

      assert.equal(mediaImports.media_audio_init(48000, 2), 0);
      const pcmF32 = new Float32Array(mem.buffer, 1024, 8);
      for (let i = 0; i < 8; i++) pcmF32[i] = 0.25 * (i + 1);
      assert.equal(mediaImports.media_audio_push_f32(1024, 4, 2), 4);
      assert.equal(audioSink.totalFrames, 4);
      assert.equal(audioSink.chunks.length, 1);
      assert.equal(audioSink.chunks[0][7], 2.0);
      assert.equal(typeof mediaImports.media_now_ns(), "bigint");
      console.log("   OK: host/media-bridge.mjs RGBA8 present + WebAudio F32 sink verified");
    } finally {
      for (const f of tmpFiles) {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      }
    }
  }

  if (shouldRun(306)) {
    console.log("306. Running desktop shell protocols & Intel HDA / Display / Xe-LPG driver suite (tests/desktop-drivers-test.ms)...");
    const tmpFiles = [];
    const outWasmRel = "dist/tmp_desktop_drivers_306.wasm";
    const outWasmAbs = path.join(pkgDir, outWasmRel);
    const outElfRel = "dist/tmp_desktop_drivers_306_x64.elf";
    const outElfAbs = path.join(pkgDir, outElfRel);
    tmpFiles.push(outWasmAbs, outElfAbs);

    const expectedMarkers = [
      "TRACK A SHELL+OUTPUT+DATA+KEYMAP+CAPTURE OK",
      "TRACK B HDA AUDIO OK",
      "TRACK C INTEL-DISP+XE OK",
      "DESKTOP-DRIVERS-TEST OK",
    ];

    try {
      run("node", [runWasm, "dist/msx.wasm", "tests/desktop-drivers-test.ms", "-o", outWasmRel]);
      await WebAssembly.compile(fs.readFileSync(outWasmAbs));
      const wRes = spawnSync("node", [runWasm, outWasmRel], { cwd: pkgDir, encoding: "utf8" });
      assert.equal(
        wRes.status,
        0,
        `msx.wasm desktop-drivers-test.ms failed (${wRes.status})\nSTDOUT:\n${wRes.stdout}\nSTDERR:\n${wRes.stderr}`
      );
      for (const marker of expectedMarkers) {
        assert.ok(wRes.stdout.includes(marker), `Missing marker ${marker} in msx.wasm stdout:\n${wRes.stdout}`);
      }

      const x64CompilerRel = resolveFreshCompiler(
        "dist/arch_x86_64.wasm",
        ["backends/x86_64/elf64.ms", "backends/x86_64/codegen.ms"],
        "dist/tmp_arch_x86_64_306.wasm",
        tmpFiles
      );
      run("node", [runWasm, x64CompilerRel, "tests/desktop-drivers-test.ms", "-o", outElfRel]);
      const elfBuf = fs.readFileSync(outElfAbs);
      assert.equal(elfBuf.subarray(0, 4).toString("latin1"), "\x7fELF");
      assert.equal(elfBuf.readUInt16LE(18), 62); // EM_X86_64

      if (process.platform === "linux" && process.arch === "x64") {
        fs.chmodSync(outElfAbs, 0o755);
        const eRes = spawnSync(`./${outElfRel}`, [], { cwd: pkgDir, encoding: "utf8" });
        assert.equal(
          eRes.status,
          0,
          `ELF64 desktop-drivers-test.ms failed (${eRes.status})\nSTDOUT:\n${eRes.stdout}\nSTDERR:\n${eRes.stderr}`
        );
        for (const marker of expectedMarkers) {
          assert.ok(eRes.stdout.includes(marker), `Missing marker ${marker} in ELF64 stdout:\n${eRes.stdout}`);
        }
        console.log("   OK: tests/desktop-drivers-test.ms verified via dist/msx.wasm AND native Linux x86-64 ELF64 execution");
      } else {
        console.log("   OK: tests/desktop-drivers-test.ms verified via dist/msx.wasm & ELF64 emitted cleanly");
      }
    } finally {
      for (const f of tmpFiles) {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      }
    }
  }

  if (shouldRun(307)) {
    console.log("307. Running boot-time DI, driver backends & server wiring suite (tests/di-drivers-wiring-test.ms)...");
    const tmpFiles = [];
    const outWasmRel = "dist/tmp_di_wiring_307.wasm";
    const outWasmAbs = path.join(pkgDir, outWasmRel);
    const outElfRel = "dist/tmp_di_wiring_307_x64.elf";
    const outElfAbs = path.join(pkgDir, outElfRel);
    tmpFiles.push(outWasmAbs, outElfAbs);

    const expectedMarkers = [
      "DI GRAPH + BACKEND DISCOVERY OK",
      "COMPOSITOR+SHELL+INPUT+DISP WIRING OK",
      "MEDIA+HDA+VIRTIOSND+XE WIRING OK",
      "DI-DRIVERS-WIRING-TEST OK",
    ];

    try {
      run("node", [runWasm, "dist/msx.wasm", "tests/di-drivers-wiring-test.ms", "-o", outWasmRel]);
      await WebAssembly.compile(fs.readFileSync(outWasmAbs));
      const wRes = spawnSync("node", [runWasm, outWasmRel], { cwd: pkgDir, encoding: "utf8" });
      assert.equal(
        wRes.status,
        0,
        `msx.wasm di-drivers-wiring-test.ms failed (${wRes.status})\nSTDOUT:\n${wRes.stdout}\nSTDERR:\n${wRes.stderr}`
      );
      for (const marker of expectedMarkers) {
        assert.ok(wRes.stdout.includes(marker), `Missing marker ${marker} in msx.wasm stdout:\n${wRes.stdout}`);
      }

      const x64CompilerRel = resolveFreshCompiler(
        "dist/arch_x86_64.wasm",
        ["backends/x86_64/elf64.ms", "backends/x86_64/codegen.ms"],
        "dist/tmp_arch_x86_64_307.wasm",
        tmpFiles
      );
      run("node", [runWasm, x64CompilerRel, "tests/di-drivers-wiring-test.ms", "-o", outElfRel]);
      const elfBuf = fs.readFileSync(outElfAbs);
      assert.equal(elfBuf.subarray(0, 4).toString("latin1"), "\x7fELF");
      assert.equal(elfBuf.readUInt16LE(18), 62); // EM_X86_64

      if (process.platform === "linux" && process.arch === "x64") {
        fs.chmodSync(outElfAbs, 0o755);
        const eRes = spawnSync(`./${outElfRel}`, [], { cwd: pkgDir, encoding: "utf8" });
        assert.equal(
          eRes.status,
          0,
          `ELF64 di-drivers-wiring-test.ms failed (${eRes.status})\nSTDOUT:\n${eRes.stdout}\nSTDERR:\n${eRes.stderr}`
        );
        for (const marker of expectedMarkers) {
          assert.ok(eRes.stdout.includes(marker), `Missing marker ${marker} in ELF64 stdout:\n${eRes.stdout}`);
        }
        console.log("   OK: tests/di-drivers-wiring-test.ms verified via dist/msx.wasm AND native Linux x86-64 ELF64 execution");
      } else {
        console.log("   OK: tests/di-drivers-wiring-test.ms verified via dist/msx.wasm & ELF64 emitted cleanly");
      }
    } finally {
      for (const f of tmpFiles) {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      }
    }
  }

  if (shouldRun(308)) {
    console.log("308. Compiling & executing Wave 4 microkernel integration suite (tests/microkernel-wave4-test.ms) via dist/msx.wasm & arch_wasm.wasm...");
    const tmpFiles = [];
    const outMsxWasmRel = "dist/tmp_microkernel_wave4_308_msx.wasm";
    const outMsxWasmAbs = path.join(pkgDir, outMsxWasmRel);
    const outArchWasmRel = "dist/tmp_microkernel_wave4_308_arch.wasm";
    const outArchWasmAbs = path.join(pkgDir, outArchWasmRel);
    tmpFiles.push(outMsxWasmAbs, outArchWasmAbs);

    const expectedMarkers = [
      "WAVE4-FAULT-TRAP OK",
      "WAVE4-NET-TCP-DHCP-DNS OK",
      "WAVE4-SIMPLEFS-MSIX-IOMMU OK",
      "WAVE4-DI-SYSCALL OK",
      "MICROKERNEL-WAVE4-OK",
    ];

    try {
      // 1) Compile & execute via dist/msx.wasm (+ WebAssembly.compile validation)
      run("node", [runWasm, "dist/msx.wasm", "tests/microkernel-wave4-test.ms", "-o", outMsxWasmRel]);
      await WebAssembly.compile(fs.readFileSync(outMsxWasmAbs));
      const mRes = spawnSync("node", [runWasm, outMsxWasmRel], { cwd: pkgDir, encoding: "utf8" });
      assert.equal(
        mRes.status,
        0,
        `msx.wasm microkernel-wave4-test.ms failed (${mRes.status})\nSTDOUT:\n${mRes.stdout}\nSTDERR:\n${mRes.stderr}`
      );
      for (const marker of expectedMarkers) {
        assert.ok(mRes.stdout.includes(marker), `Missing marker ${marker} in msx.wasm stdout:\n${mRes.stdout}`);
      }

      // 2) Compile & execute via dist/arch_wasm.wasm (+ WebAssembly.compile validation)
      run("node", [runWasm, "dist/arch_wasm.wasm", "tests/microkernel-wave4-test.ms", "-o", outArchWasmRel]);
      await WebAssembly.compile(fs.readFileSync(outArchWasmAbs));
      const aRes = spawnSync("node", [runWasm, outArchWasmRel], { cwd: pkgDir, encoding: "utf8" });
      assert.equal(
        aRes.status,
        0,
        `arch_wasm microkernel-wave4-test.ms failed (${aRes.status})\nSTDOUT:\n${aRes.stdout}\nSTDERR:\n${aRes.stderr}`
      );
      for (const marker of expectedMarkers) {
        assert.ok(aRes.stdout.includes(marker), `Missing marker ${marker} in arch_wasm stdout:\n${aRes.stdout}`);
      }

      console.log("   OK: tests/microkernel-wave4-test.ms verified via dist/msx.wasm AND arch_wasm.wasm (MICROKERNEL-WAVE4-OK)");
    } finally {
      for (const f of tmpFiles) {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      }
    }
  }

  if (shouldRun(309)) {
    console.log("309. Compiling & booting 2-CPU SMP bare-metal x86_64 kernel (tests/microkernel-smp-qemu.ms) via QEMU -smp 2...");
    const tmpFiles = [];
    const outElfRel = "dist/tmp_microkernel_smp_309.elf";
    const outElfAbs = path.join(pkgDir, outElfRel);
    const serialAbs = path.join(pkgDir, "dist/tmp_microkernel_smp_309_serial.log");
    tmpFiles.push(outElfAbs, serialAbs);

    try {
      const kernCompilerRel = resolveFreshCompiler(
        "dist/arch_x86_64_kernel.wasm",
        ["backends/x86_64/kernel64.ms", "backends/x86_64/codegen.ms"],
        "dist/tmp_arch_x86_64_kernel_309.wasm",
        tmpFiles
      );
      run("node", [runWasm, kernCompilerRel, "tests/microkernel-smp-qemu.ms", "-o", outElfRel]);
      const elfBuf = fs.readFileSync(outElfAbs);
      assert.equal(elfBuf.subarray(0, 4).toString("latin1"), "\x7fELF", "expected ELF multiboot kernel");

      if (spawnSync("which", ["qemu-system-x86_64"], { encoding: "utf8" }).status === 0) {
        if (fs.existsSync(serialAbs)) fs.unlinkSync(serialAbs);
        const qRes = spawnSync(
          "timeout",
          [
            "5",
            "qemu-system-x86_64",
            "-kernel",
            outElfRel,
            "-smp",
            "2",
            "-display",
            "none",
            "-no-reboot",
            "-serial",
            `file:${serialAbs}`,
          ],
          { cwd: pkgDir, encoding: "utf8" }
        );
        const serialTxt = fs.existsSync(serialAbs) ? fs.readFileSync(serialAbs, "utf8") : "";
        assert.ok(
          serialTxt.includes("SMP-QEMU-2CPU-OK"),
          `Expected SMP-QEMU-2CPU-OK on QEMU x86_64 -smp 2 COM1 serial, got (status=${qRes.status}): ${JSON.stringify(serialTxt)} stderr=${qRes.stderr}`
        );
        console.log("   OK: live 2-CPU SMP QEMU x86_64 booted BSP + AP1 & printed SMP-QEMU-2CPU-OK");
      } else {
        console.log("   SKIP: qemu-system-x86_64 not installed (compiled ELF multiboot kernel verified)");
      }
    } finally {
      for (const f of tmpFiles) {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      }
    }
  }

  if (shouldRun(310)) {
    console.log("310. Running PCI bus auto-discovery -> DI auto-binding (WASM ECAM + live QEMU real PCI devices)...");
    const tmpFiles = [];
    const outWasmRel = "dist/tmp_pci_di_310.wasm";
    const outWasmAbs = path.join(pkgDir, outWasmRel);
    const outElfRel = "dist/tmp_pci_di_310_qemu.elf";
    const outElfAbs = path.join(pkgDir, outElfRel);
    const serialAbs = path.join(pkgDir, "dist/tmp_pci_di_310_serial.log");
    tmpFiles.push(outWasmAbs, outElfAbs, serialAbs);

    const pciMarkers = [
      "PCI-QEMU-HDA-MMIO OK",
      "PCI-QEMU-VIRTIO-PCI OK",
      "PCI-QEMU-VIRTIO-MODERN OK",
      "PCI-QEMU-DI-RESOLVE OK",
      "PCI-QEMU-ALL OK",
    ];

    try {
      // 1) Compile & run WASM simulated PCIe ECAM -> DI auto-discovery test
      run("node", [runWasm, "dist/msx.wasm", "tests/pci-di-qemu-kernel.ms", "-o", outWasmRel]);
      await WebAssembly.compile(fs.readFileSync(outWasmAbs));
      const wRes = spawnSync("node", [runWasm, outWasmRel], { cwd: pkgDir, encoding: "utf8" });
      assert.equal(
        wRes.status,
        0,
        `msx.wasm pci-di-qemu-kernel.ms failed (${wRes.status})\nSTDOUT:\n${wRes.stdout}\nSTDERR:\n${wRes.stderr}`
      );
      for (const m of pciMarkers) {
        assert.ok(wRes.stdout.includes(m), `Missing WASM marker '${m}' in stdout:\n${wRes.stdout}`);
      }

      // 2) Compile bare-metal Multiboot1 ELF64 & boot QEMU with real emulated PCI devices
      const kernCompilerRel = resolveFreshCompiler(
        "dist/arch_x86_64_kernel.wasm",
        ["backends/x86_64/kernel64.ms", "backends/x86_64/codegen.ms"],
        "dist/tmp_arch_x86_64_kernel_310.wasm",
        tmpFiles
      );
      run("node", [runWasm, kernCompilerRel, "tests/pci-di-qemu-kernel.ms", "-o", outElfRel]);
      const elfBuf = fs.readFileSync(outElfAbs);
      assert.equal(elfBuf.subarray(0, 4).toString("latin1"), "\x7fELF", "expected ELF64 multiboot kernel");

      if (spawnSync("which", ["qemu-system-x86_64"], { encoding: "utf8" }).status === 0) {
        if (fs.existsSync(serialAbs)) fs.unlinkSync(serialAbs);
        const qRes = spawnSync(
          "timeout",
          [
            "5",
            "qemu-system-x86_64",
            "-kernel",
            outElfRel,
            "-display",
            "none",
            "-no-reboot",
            "-device",
            "intel-hda",
            "-device",
            "hda-duplex",
            "-device",
            "virtio-gpu-pci",
            "-device",
            "virtio-keyboard-pci",
            "-serial",
            `file:${serialAbs}`,
          ],
          { cwd: pkgDir, encoding: "utf8" }
        );
        const serialTxt = fs.existsSync(serialAbs) ? fs.readFileSync(serialAbs, "utf8") : "";
        for (const m of pciMarkers) {
          assert.ok(
            serialTxt.includes(m),
            `Missing QEMU real-PCI marker '${m}' in serial output (status=${qRes.status}):\n${serialTxt}\nSTDERR:\n${qRes.stderr}`
          );
        }
        console.log("   OK: live QEMU real PCI (-device intel-hda, hda-duplex, virtio-gpu-pci, virtio-keyboard-pci) + WASM ECAM verified");
      } else {
        console.log("   SKIP: qemu-system-x86_64 not installed (WASM ECAM + ELF64 compile verified)");
      }
    } finally {
      for (const f of tmpFiles) {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      }
    }
  }

  if (shouldRun(311)) {
    console.log("311. Running full 4-track desktop stack suite (tests/full-desktop-stack-test.ms + host video bridge)...");
    const tmpFiles = [];
    const outWasmRel = "dist/tmp_full_desktop_311.wasm";
    const outWasmAbs = path.join(pkgDir, outWasmRel);
    const outElfRel = "dist/tmp_full_desktop_311_x64.elf";
    const outElfAbs = path.join(pkgDir, outElfRel);
    tmpFiles.push(outWasmAbs, outElfAbs);

    const expectedMarkers = [
      "TRACK1-VIRTIO-PCI-MODERN OK",
      "TRACK2-PROTOCOLS-IPC OK",
      "TRACK3-CODEC-SHADER-EDID-HID OK",
      "TRACK4-DESKTOP-SHELL OK",
      "FULL-DESKTOP-STACK-TEST OK",
    ];

    try {
      run("node", [runWasm, "dist/msx.wasm", "tests/full-desktop-stack-test.ms", "-o", outWasmRel]);
      await WebAssembly.compile(fs.readFileSync(outWasmAbs));
      const wRes = spawnSync("node", [runWasm, outWasmRel], { cwd: pkgDir, encoding: "utf8" });
      assert.equal(
        wRes.status,
        0,
        `msx.wasm full-desktop-stack-test.ms failed (${wRes.status})\nSTDOUT:\n${wRes.stdout}\nSTDERR:\n${wRes.stderr}`
      );
      for (const m of expectedMarkers) {
        assert.ok(wRes.stdout.includes(m), `Missing marker '${m}' in msx.wasm stdout:\n${wRes.stdout}`);
      }

      const x64CompilerRel = resolveFreshCompiler(
        "dist/arch_x86_64.wasm",
        ["backends/x86_64/elf64.ms", "backends/x86_64/codegen.ms"],
        "dist/tmp_arch_x86_64_311.wasm",
        tmpFiles
      );
      run("node", [runWasm, x64CompilerRel, "tests/full-desktop-stack-test.ms", "-o", outElfRel]);
      const elfBuf = fs.readFileSync(outElfAbs);
      assert.equal(elfBuf.subarray(0, 4).toString("latin1"), "\x7fELF");
      assert.equal(elfBuf.readUInt16LE(18), 62);

      if (process.platform === "linux" && process.arch === "x64") {
        fs.chmodSync(outElfAbs, 0o755);
        const eRes = spawnSync(`./${outElfRel}`, [], { cwd: pkgDir, encoding: "utf8" });
        assert.equal(
          eRes.status,
          0,
          `ELF64 full-desktop-stack-test.ms failed (${eRes.status})\nSTDOUT:\n${eRes.stdout}\nSTDERR:\n${eRes.stderr}`
        );
        for (const m of expectedMarkers) {
          assert.ok(eRes.stdout.includes(m), `Missing marker '${m}' in ELF64 stdout:\n${eRes.stdout}`);
        }
      }

      // Verify host/media-bridge.mjs WebCodecs / headless video decode + encode bridge
      const mem = new WebAssembly.Memory({ initial: 1 });
      const mediaImports = createMediaHostImports(() => mem, null, {});
      const u8 = new Uint8Array(mem.buffer);
      u8[128] = 0x11;
      u8[129] = 0x22;
      u8[130] = 0x33;
      u8[131] = 0xFF;
      const encLen = mediaImports.media_video_encode_frame(1, 128, 2, 2, 256, 64);
      assert.equal(encLen, 8);
      assert.equal(u8[256], 0x00);
      assert.equal(u8[259], 0x01);
      assert.equal(u8[260], 0x65);
      const decLen = mediaImports.media_video_decode_frame(1, 256, 8, 512, 2, 2);
      assert.equal(decLen, 16);
      assert.equal(u8[515], 0xFF);

      console.log("   OK: tests/full-desktop-stack-test.ms (WASM + ELF64) & media-bridge.mjs video codec verified");
    } finally {
      for (const f of tmpFiles) {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      }
    }
  }

  if (shouldRun(312)) {
    console.log("312. Compiling & executing Wave 5 microkernel integration suite (tests/microkernel-wave5-test.ms) via dist/msx.wasm & dist/arch_wasm.wasm...");
    const tmpFiles = [];
    const outMsxWasmRel = "dist/tmp_microkernel_wave5_312_msx.wasm";
    const outMsxWasmAbs = path.join(pkgDir, outMsxWasmRel);
    const outArchWasmRel = "dist/tmp_microkernel_wave5_312_arch.wasm";
    const outArchWasmAbs = path.join(pkgDir, outArchWasmRel);
    tmpFiles.push(outMsxWasmAbs, outArchWasmAbs);

    const expectedMarkers = [
      "WAVE5-ELF-WX OK",
      "WAVE5-VMO-COW OK",
      "WAVE5-IOMMU-HW OK",
      "WAVE5-ARCH-EXTABLE-PSCI-SBI OK",
      "MICROKERNEL-WAVE5-OK",
    ];

    try {
      // 1) Compile & execute via dist/msx.wasm (+ WebAssembly.compile validation)
      run("node", [runWasm, "dist/msx.wasm", "tests/microkernel-wave5-test.ms", "-o", outMsxWasmRel]);
      await WebAssembly.compile(fs.readFileSync(outMsxWasmAbs));
      const mRes = spawnSync("node", [runWasm, outMsxWasmRel], { cwd: pkgDir, encoding: "utf8" });
      assert.equal(
        mRes.status,
        0,
        `msx.wasm microkernel-wave5-test.ms failed (${mRes.status})\nSTDOUT:\n${mRes.stdout}\nSTDERR:\n${mRes.stderr}`
      );
      for (const marker of expectedMarkers) {
        assert.ok(mRes.stdout.includes(marker), `Missing marker ${marker} in msx.wasm stdout:\n${mRes.stdout}`);
      }

      // 2) Compile & execute via dist/arch_wasm.wasm (+ WebAssembly.compile validation)
      run("node", [runWasm, "dist/arch_wasm.wasm", "tests/microkernel-wave5-test.ms", "-o", outArchWasmRel]);
      await WebAssembly.compile(fs.readFileSync(outArchWasmAbs));
      const aRes = spawnSync("node", [runWasm, outArchWasmRel], { cwd: pkgDir, encoding: "utf8" });
      assert.equal(
        aRes.status,
        0,
        `arch_wasm microkernel-wave5-test.ms failed (${aRes.status})\nSTDOUT:\n${aRes.stdout}\nSTDERR:\n${aRes.stderr}`
      );
      for (const marker of expectedMarkers) {
        assert.ok(aRes.stdout.includes(marker), `Missing marker ${marker} in arch_wasm stdout:\n${aRes.stdout}`);
      }

      console.log("   OK: tests/microkernel-wave5-test.ms verified via dist/msx.wasm AND dist/arch_wasm.wasm (MICROKERNEL-WAVE5-OK)");
    } finally {
      for (const f of tmpFiles) {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      }
    }
  }

  if (shouldRun(313)) {
    console.log("313. Compiling & booting live Ring-3 x86_64 kernel (tests/microkernel-ring3-qemu.ms) via QEMU...");
    const tmpFiles = [];
    const outElfRel = "dist/tmp_microkernel_ring3_313.elf";
    const outElfAbs = path.join(pkgDir, outElfRel);
    const serialAbs = path.join(pkgDir, "dist/tmp_microkernel_ring3_313_serial.log");
    tmpFiles.push(outElfAbs, serialAbs);

    try {
      run("node", [runWasm, "dist/arch_x86_64_kernel.wasm", "tests/microkernel-ring3-qemu.ms", "-o", outElfRel]);
      const elfBuf = fs.readFileSync(outElfAbs);
      assert.equal(elfBuf.subarray(0, 4).toString("latin1"), "\x7fELF", "expected ELF multiboot kernel");

      if (spawnSync("which", ["qemu-system-x86_64"], { encoding: "utf8" }).status === 0) {
        if (fs.existsSync(serialAbs)) fs.unlinkSync(serialAbs);
        const qRes = spawnSync(
          "timeout",
          [
            "5",
            "qemu-system-x86_64",
            "-kernel",
            outElfRel,
            "-display",
            "none",
            "-no-reboot",
            "-serial",
            `file:${serialAbs}`,
          ],
          { cwd: pkgDir, encoding: "utf8" }
        );
        const serialTxt = fs.existsSync(serialAbs) ? fs.readFileSync(serialAbs, "utf8") : "";
        assert.ok(
          serialTxt.includes("RING3-QEMU-OK"),
          `Expected RING3-QEMU-OK on QEMU x86_64 COM1 serial, got (status=${qRes.status}): ${JSON.stringify(serialTxt)} stderr=${qRes.stderr}`
        );
        console.log("   OK: live Ring-3 x86_64 ELF64 + SYSCALL/SYSRETQ QEMU boot printed RING3-QEMU-OK");
      } else {
        console.log("   SKIP: qemu-system-x86_64 not installed (compiled Ring-3 ELF multiboot kernel verified)");
      }
    } finally {
      for (const f of tmpFiles) {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      }
    }
  }

  if (shouldRun(314)) {
    console.log("314. Compiling & booting AArch64 VirtIO-MMIO v2 QEMU kernel (tests/microkernel-virtio-qemu.ms)...");
    const tmpFiles = [];
    const outImgRel = "dist/tmp_microkernel_virtio_314.img";
    const outImgAbs = path.join(pkgDir, outImgRel);
    const diskRel = "dist/tmp_microkernel_virtio_disk_314.img";
    const diskAbs = path.join(pkgDir, diskRel);
    tmpFiles.push(outImgAbs, diskAbs);

    try {
      run("node", [runWasm, "dist/arch_aarch64_baremetal.wasm", "tests/microkernel-virtio-qemu.ms", "-o", outImgRel]);
      const imgBuf = fs.readFileSync(outImgAbs);
      assert.equal(imgBuf.readUInt32LE(0), 0xD53800A0, "expected AArch64 baremetal entry instruction");

      fs.writeFileSync(diskAbs, Buffer.alloc(256 * 1024));

      if (spawnSync("which", ["qemu-system-aarch64"], { encoding: "utf8" }).status === 0) {
        const qRes = spawnSync(
          "timeout",
          [
            "15",
            "qemu-system-aarch64",
            "-M",
            "virt",
            "-cpu",
            "cortex-a57",
            "-nographic",
            "-global",
            "virtio-mmio.force-legacy=false",
            "-drive",
            `if=none,id=hd0,format=raw,file=${diskRel}`,
            "-device",
            "virtio-blk-device,drive=hd0",
            "-netdev",
            "user,id=net0",
            "-device",
            "virtio-net-device,netdev=net0",
            "-device",
            `loader,file=${outImgRel},addr=0x40200000,force-raw=on`,
            "-device",
            "loader,addr=0x40200000,cpu-num=0",
          ],
          { cwd: pkgDir, encoding: "utf8" }
        );
        const uartOut = `${qRes.stdout || ""}`;
        assert.ok(
          uartOut.includes("VIRTIO-QEMU-OK"),
          `Expected VIRTIO-QEMU-OK on QEMU AArch64 virt PL011 UART, got (status=${qRes.status}): ${JSON.stringify(uartOut)} stderr=${qRes.stderr}`
        );
        console.log("   OK: live AArch64 QEMU (-M virt) VirtIO-Blk + VirtIO-Net MMIO v2 printed VIRTIO-QEMU-OK");
      } else {
        console.log("   SKIP: qemu-system-aarch64 not installed (compiled AArch64 VirtIO baremetal image verified)");
      }
    } finally {
      for (const f of tmpFiles) {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      }
    }
  }

  if (shouldRun(315)) {
    console.log("315. Compiling & executing Wave 6 microkernel integration suite (tests/microkernel-wave6-test.ms) via dist/msx.wasm & dist/arch_wasm.wasm...");
    const tmpFiles = [];
    const outMsxWasmRel = "dist/tmp_microkernel_wave6_315_msx.wasm";
    const outMsxWasmAbs = path.join(pkgDir, outMsxWasmRel);
    const outArchWasmRel = "dist/tmp_microkernel_wave6_315_arch.wasm";
    const outArchWasmAbs = path.join(pkgDir, outArchWasmRel);
    tmpFiles.push(outMsxWasmAbs, outArchWasmAbs);

    const expectedMarkers = [
      "WAVE6-INT64 OK",
      "WAVE6-SIMPLEFS-WAL OK",
      "WAVE6-ICMP-IPV6 OK",
      "WAVE6-TLS13 OK",
      "MICROKERNEL-WAVE6-OK",
    ];

    try {
      // 1) Compile & execute via dist/msx.wasm (+ WebAssembly.compile validation)
      run("node", [runWasm, "dist/msx.wasm", "tests/microkernel-wave6-test.ms", "-o", outMsxWasmRel]);
      await WebAssembly.compile(fs.readFileSync(outMsxWasmAbs));
      const mRes = spawnSync("node", [runWasm, outMsxWasmRel], { cwd: pkgDir, encoding: "utf8" });
      assert.equal(
        mRes.status,
        0,
        `msx.wasm microkernel-wave6-test.ms failed (${mRes.status})\nSTDOUT:\n${mRes.stdout}\nSTDERR:\n${mRes.stderr}`
      );
      for (const marker of expectedMarkers) {
        assert.ok(mRes.stdout.includes(marker), `Missing marker ${marker} in msx.wasm stdout:\n${mRes.stdout}`);
      }

      // 2) Compile & execute via dist/arch_wasm.wasm (+ WebAssembly.compile validation)
      run("node", [runWasm, "dist/arch_wasm.wasm", "tests/microkernel-wave6-test.ms", "-o", outArchWasmRel]);
      await WebAssembly.compile(fs.readFileSync(outArchWasmAbs));
      const aRes = spawnSync("node", [runWasm, outArchWasmRel], { cwd: pkgDir, encoding: "utf8" });
      assert.equal(
        aRes.status,
        0,
        `arch_wasm microkernel-wave6-test.ms failed (${aRes.status})\nSTDOUT:\n${aRes.stdout}\nSTDERR:\n${aRes.stderr}`
      );
      for (const marker of expectedMarkers) {
        assert.ok(aRes.stdout.includes(marker), `Missing marker ${marker} in arch_wasm stdout:\n${aRes.stdout}`);
      }

      console.log("   OK: tests/microkernel-wave6-test.ms verified via dist/msx.wasm AND dist/arch_wasm.wasm (MICROKERNEL-WAVE6-OK)");
    } finally {
      for (const f of tmpFiles) {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      }
    }
  }

  if (shouldRun(316)) {
    console.log("316. Compiling & booting live x86_64 CoW + ExTable #PF kernel (tests/microkernel-fault-qemu.ms) via QEMU...");
    const tmpFiles = [];
    const outElfRel = "dist/tmp_microkernel_fault_316.elf";
    const outElfAbs = path.join(pkgDir, outElfRel);
    tmpFiles.push(outElfAbs);

    try {
      const kernCompilerRel = resolveFreshCompiler(
        "dist/arch_x86_64_kernel.wasm",
        ["backends/x86_64/kernel64.ms", "backends/x86_64/codegen.ms"],
        "dist/tmp_arch_x86_64_kernel_316.wasm",
        tmpFiles
      );
      run("node", [runWasm, kernCompilerRel, "tests/microkernel-fault-qemu.ms", "-o", outElfRel]);
      const elfBuf = fs.readFileSync(outElfAbs);
      assert.equal(elfBuf.subarray(0, 4).toString("latin1"), "\x7fELF", "expected ELF multiboot kernel");

      if (spawnSync("which", ["qemu-system-x86_64"], { encoding: "utf8" }).status === 0) {
        const qRes = spawnSync(
          "timeout",
          [
            "5",
            "qemu-system-x86_64",
            "-kernel",
            outElfRel,
            "-nographic",
            "-monitor",
            "none",
            "-serial",
            "stdio",
            "-no-reboot",
          ],
          { cwd: pkgDir, encoding: "utf8" }
        );
        const serialTxt = `${qRes.stdout || ""}`;
        assert.ok(
          serialTxt.includes("FAULT-COW-EXTABLE-QEMU-OK"),
          `Expected FAULT-COW-EXTABLE-QEMU-OK on QEMU x86_64 COM1 serial, got (status=${qRes.status}): ${JSON.stringify(serialTxt)} stderr=${qRes.stderr}`
        );
        console.log("   OK: live x86_64 QEMU hardware #PF CoW + ExTable printed FAULT-COW-EXTABLE-QEMU-OK");
      } else {
        console.log("   SKIP: qemu-system-x86_64 not installed (compiled fault ELF multiboot kernel verified)");
      }
    } finally {
      for (const f of tmpFiles) {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      }
    }
  }

  if (shouldRun(317)) {
    const srcRel = "tests/microkernel-arm64-smp-qemu.ms";
    const srcAbs = path.join(pkgDir, srcRel);
    if (!fs.existsSync(srcAbs)) {
      console.log(`317. SKIP: ${srcRel} not present yet (awaiting Stream AA)`);
    } else {
      console.log(`317. Compiling & booting AArch64 MMU+SMP QEMU kernel (${srcRel})...`);
      const tmpFiles = [];
      const outImgRel = "dist/tmp_microkernel_arm64_smp_317.img";
      const outImgAbs = path.join(pkgDir, outImgRel);
      tmpFiles.push(outImgAbs);

      try {
        const a64CompilerRel = resolveFreshCompiler(
          "dist/arch_aarch64_baremetal.wasm",
          ["backends/aarch64/baremetal.ms", "backends/aarch64/codegen.ms"],
          "dist/tmp_arch_aarch64_bm_317.wasm",
          tmpFiles
        );
        run("node", [runWasm, a64CompilerRel, srcRel, "-o", outImgRel]);
        const imgBuf = fs.readFileSync(outImgAbs);
        assert.equal(imgBuf.readUInt32LE(0), 0xD53800A0, "expected AArch64 baremetal entry instruction");

        if (spawnSync("which", ["qemu-system-aarch64"], { encoding: "utf8" }).status === 0) {
          const qRes = spawnSync(
            "timeout",
            [
              "10",
              "qemu-system-aarch64",
              "-M",
              "virt",
              "-cpu",
              "cortex-a57",
              "-smp",
              "2",
              "-nographic",
              "-device",
              `loader,file=${outImgRel},addr=0x40200000,force-raw=on`,
              "-device",
              "loader,addr=0x40200000,cpu-num=0",
            ],
            { cwd: pkgDir, encoding: "utf8" }
          );
          const uartOut = `${qRes.stdout || ""}`;
          assert.ok(
            uartOut.includes("ARM64-MMU-SMP-OK"),
            `Expected ARM64-MMU-SMP-OK on QEMU AArch64 virt PL011 UART, got (status=${qRes.status}): ${JSON.stringify(uartOut)} stderr=${qRes.stderr}`
          );
          console.log("   OK: live AArch64 QEMU (-M virt -smp 2) MMU + PSCI SMP printed ARM64-MMU-SMP-OK");
        } else {
          console.log("   SKIP: qemu-system-aarch64 not installed (compiled AArch64 MMU+SMP baremetal image verified)");
        }
      } finally {
        for (const f of tmpFiles) {
          if (fs.existsSync(f)) fs.unlinkSync(f);
        }
      }
    }
  }

  if (shouldRun(318)) {
    const srcRel = "tests/microkernel-rv32-smp-qemu.ms";
    const srcAbs = path.join(pkgDir, srcRel);
    if (!fs.existsSync(srcAbs)) {
      console.log(`318. SKIP: ${srcRel} not present yet (awaiting Stream AA)`);
    } else {
      console.log(`318. Compiling & booting RISC-V32 MMU+SMP QEMU kernel (${srcRel})...`);
      const tmpFiles = [];
      const outBinRel = "dist/tmp_microkernel_rv32_smp_318.bin";
      const outBinAbs = path.join(pkgDir, outBinRel);
      const serialAbs = path.join(pkgDir, "dist/tmp_microkernel_rv32_smp_318_serial.log");
      tmpFiles.push(outBinAbs, serialAbs);

      try {
        const rv32CompilerRel = resolveFreshCompiler(
          "dist/arch_riscv32_baremetal.wasm",
          ["backends/riscv32/baremetal.ms", "backends/riscv32/codegen.ms"],
          "dist/tmp_arch_rv32_bm_318.wasm",
          tmpFiles
        );
        run("node", [runWasm, rv32CompilerRel, srcRel, "--ram-base=0x80000000", "-o", outBinRel]);
        const binBuf = fs.readFileSync(outBinAbs);
        assert.ok(binBuf.length > 256, "Expected non-trivial RV32 MMU+SMP baremetal binary");

        if (spawnSync("which", ["qemu-system-riscv32"], { encoding: "utf8" }).status === 0) {
          if (fs.existsSync(serialAbs)) fs.unlinkSync(serialAbs);
          const qRes = spawnSync(
            "timeout",
            [
              "10",
              "qemu-system-riscv32",
              "-M",
              "virt",
              "-bios",
              "none",
              "-smp",
              "2",
              "-nographic",
              "-monitor",
              "none",
              "-serial",
              `file:${serialAbs}`,
              "-kernel",
              outBinRel,
            ],
            { cwd: pkgDir, encoding: "utf8" }
          );
          const serialTxt = fs.existsSync(serialAbs) ? fs.readFileSync(serialAbs, "utf8") : `${qRes.stdout || ""}`;
          assert.ok(
            serialTxt.includes("RV32-MMU-SMP-OK"),
            `Expected RV32-MMU-SMP-OK on QEMU RISC-V32 virt NS16550 serial, got (status=${qRes.status}): ${JSON.stringify(serialTxt)} stderr=${qRes.stderr}`
          );
          console.log("   OK: live RISC-V32 QEMU (-M virt -smp 2) Sv32 MMU + SMP printed RV32-MMU-SMP-OK");
        } else {
          console.log("   SKIP: qemu-system-riscv32 not installed (compiled RV32 MMU+SMP baremetal image verified)");
        }
      } finally {
        for (const f of tmpFiles) {
          if (fs.existsSync(f)) fs.unlinkSync(f);
        }
      }
    }
  }

  if (shouldRun(319)) {
    console.log("319. Running interactive desktop session + live async hardware IRQ wakeup suite (WASM + QEMU)...");
    const tmpFiles = [];
    const outWasmRel = "dist/tmp_desktop_irq_319.wasm";
    const outWasmAbs = path.join(pkgDir, outWasmRel);
    const outElfRel = "dist/tmp_desktop_irq_319_qemu.elf";
    const outElfAbs = path.join(pkgDir, outElfRel);
    const serialAbs = path.join(pkgDir, "dist/tmp_desktop_irq_319_serial.log");
    tmpFiles.push(outWasmAbs, outElfAbs, serialAbs);

    const wasmMarkers = [
      "DESKTOP-SESSION-INTERACTIVE OK",
      "DESKTOP-IRQ-QEMU-ALL OK",
    ];
    const qemuMarkers = [
      "IRQ-QEMU-LAPIC-ASYNC OK",
      "IRQ-QEMU-AUDIO-NOTIF OK",
      "DESKTOP-SESSION-INTERACTIVE OK",
      "DESKTOP-IRQ-QEMU-ALL OK",
    ];

    try {
      run("node", [runWasm, "dist/msx.wasm", "tests/desktop-irq-qemu-kernel.ms", "-o", outWasmRel]);
      await WebAssembly.compile(fs.readFileSync(outWasmAbs));
      const wRes = spawnSync("node", [runWasm, outWasmRel], { cwd: pkgDir, encoding: "utf8" });
      assert.equal(
        wRes.status,
        0,
        `msx.wasm desktop-irq-qemu-kernel.ms failed (${wRes.status})\nSTDOUT:\n${wRes.stdout}\nSTDERR:\n${wRes.stderr}`
      );
      for (const m of wasmMarkers) {
        assert.ok(wRes.stdout.includes(m), `Missing WASM marker '${m}' in stdout:\n${wRes.stdout}`);
      }

      const kernCompilerRel = resolveFreshCompiler(
        "dist/arch_x86_64_kernel.wasm",
        ["backends/x86_64/kernel64.ms", "backends/x86_64/codegen.ms"],
        "dist/tmp_arch_x86_64_kernel_319.wasm",
        tmpFiles
      );
      run("node", [runWasm, kernCompilerRel, "tests/desktop-irq-qemu-kernel.ms", "-o", outElfRel]);
      const elfBuf = fs.readFileSync(outElfAbs);
      assert.equal(elfBuf.subarray(0, 4).toString("latin1"), "\x7fELF", "expected ELF64 multiboot kernel");

      if (spawnSync("which", ["qemu-system-x86_64"], { encoding: "utf8" }).status === 0) {
        if (fs.existsSync(serialAbs)) fs.unlinkSync(serialAbs);
        const qRes = spawnSync(
          "timeout",
          [
            "5",
            "qemu-system-x86_64",
            "-kernel",
            outElfRel,
            "-display",
            "none",
            "-no-reboot",
            "-device",
            "intel-hda",
            "-device",
            "hda-duplex",
            "-serial",
            `file:${serialAbs}`,
          ],
          { cwd: pkgDir, encoding: "utf8" }
        );
        const serialTxt = fs.existsSync(serialAbs) ? fs.readFileSync(serialAbs, "utf8") : "";
        for (const m of qemuMarkers) {
          assert.ok(
            serialTxt.includes(m),
            `Missing QEMU marker '${m}' in serial output (status=${qRes.status}):\n${serialTxt}\nSTDERR:\n${qRes.stderr}`
          );
        }
        console.log("   OK: live QEMU async LAPIC/IDT IRQs + interactive DesktopSession verified");
      } else {
        console.log("   SKIP: qemu-system-x86_64 not installed (WASM interactive session + ELF64 verified)");
      }
    } finally {
      for (const f of tmpFiles) {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      }
    }
  }

  if (shouldRun(320)) {
    console.log("320. Running core codec/silicon drivers (tests/silicon-codec-test.ms) & interactive browser desktop demo (host/desktop-demo.ms)...");
    const tmpFiles = [];
    const outWasmRel = "dist/tmp_silicon_codec_320.wasm";
    const outWasmAbs = path.join(pkgDir, outWasmRel);
    const outElfRel = "dist/tmp_silicon_codec_320_x64.elf";
    const outElfAbs = path.join(pkgDir, outElfRel);
    const outDemoRel = "dist/tmp_desktop_demo_320.wasm";
    const outDemoAbs = path.join(pkgDir, outDemoRel);
    tmpFiles.push(outWasmAbs, outElfAbs, outDemoAbs);

    const expectedMarkers = [
      "CODEC-CORE OK",
      "XHCI-HID OK",
      "DP-AUX-PLL OK",
      "SPIRV-TO-XE OK",
      "SILICON-CODEC-TEST OK",
    ];

    try {
      // 1) Track B: Core Codec & Physical Silicon modules on WASM + native Linux x86-64 ELF64
      run("node", [runWasm, "dist/msx.wasm", "tests/silicon-codec-test.ms", "-o", outWasmRel]);
      await WebAssembly.compile(fs.readFileSync(outWasmAbs));
      const wRes = spawnSync("node", [runWasm, outWasmRel], { cwd: pkgDir, encoding: "utf8" });
      assert.equal(
        wRes.status,
        0,
        `msx.wasm silicon-codec-test.ms failed (${wRes.status})\nSTDOUT:\n${wRes.stdout}\nSTDERR:\n${wRes.stderr}`
      );
      for (const m of expectedMarkers) {
        assert.ok(wRes.stdout.includes(m), `Missing marker '${m}' in msx.wasm stdout:\n${wRes.stdout}`);
      }

      const x64CompilerRel = resolveFreshCompiler(
        "dist/arch_x86_64.wasm",
        ["backends/x86_64/elf64.ms", "backends/x86_64/codegen.ms"],
        "dist/tmp_arch_x86_64_320.wasm",
        tmpFiles
      );
      run("node", [runWasm, x64CompilerRel, "tests/silicon-codec-test.ms", "-o", outElfRel]);
      const elfBuf = fs.readFileSync(outElfAbs);
      assert.equal(elfBuf.subarray(0, 4).toString("latin1"), "\x7fELF");
      assert.equal(elfBuf.readUInt16LE(18), 62);

      if (process.platform === "linux" && process.arch === "x64") {
        fs.chmodSync(outElfAbs, 0o755);
        const eRes = spawnSync(`./${outElfRel}`, [], { cwd: pkgDir, encoding: "utf8" });
        assert.equal(
          eRes.status,
          0,
          `ELF64 silicon-codec-test.ms failed (${eRes.status})\nSTDOUT:\n${eRes.stdout}\nSTDERR:\n${eRes.stderr}`
        );
        for (const m of expectedMarkers) {
          assert.ok(eRes.stdout.includes(m), `Missing marker '${m}' in ELF64 stdout:\n${eRes.stdout}`);
        }
      }

      // 2) Track A: Compile & interactively execute host/desktop-demo.ms with createMediaHostImports
      run("node", [runWasm, "dist/msx.wasm", "host/desktop-demo.ms", "-o", outDemoRel]);
      const demoMod = await WebAssembly.compile(fs.readFileSync(outDemoAbs));
      let demoMem = null;
      const presentedPixels = new Uint8ClampedArray(64 * 48 * 4);
      const mockCanvas = {
        width: 64,
        height: 48,
        getContext() {
          return {
            createImageData(w, h) {
              return { width: w, height: h, data: new Uint8ClampedArray(w * h * 4) };
            },
            putImageData(img) {
              presentedPixels.set(img.data);
            },
          };
        },
      };
      const audioSink = { chunks: [], totalFrames: 0 };
      const media = createMediaHostImports(() => demoMem, mockCanvas, { audioSink });
      const envStub = {
        host_print: () => {},
        host_eprint: () => {},
        host_read_file: () => -1,
        host_write_file: () => -1,
        host_list_dir: () => -1,
        host_exec: () => -1,
        host_arg_count: () => 0,
        host_arg_get: () => -1,
        host_exit: () => {},
        host_thread_id: () => 0,
        host_thread_spawn: () => -1,
        host_http_post: () => -1,
      };
      const demoInst = await WebAssembly.instantiate(demoMod, { env: { ...envStub, ...media }, media });
      demoMem = demoInst.exports.memory;
      const ex = demoInst.exports;

      assert.equal(ex.demoInit(64, 48), 0);
      assert.equal(ex.demoPointerButton(22, 10, 1), 0); // grab Window 1 titlebar (x=16,y=8)
      assert.equal(ex.demoPointerMove(30, 14), 0);         // drag +8 in X -> x=24
      assert.equal(ex.demoPointerButton(30, 14, 0), 0);
      assert.equal(ex.demoGetActiveWinX(), 24);

      assert.equal(ex.demoKey(42, 1), 0); // Shift down
      assert.equal(ex.demoKey(30, 1), 0); // 'A' down
      assert.equal(ex.demoKey(42, 0), 0); // Shift up
      assert.equal(ex.demoGetTypedLen(), 1);

      assert.equal(ex.demoTick(1), 0);
      assert.equal(audioSink.totalFrames, 64);
      assert.equal(presentedPixels[3], 0xFF); // opaque rendered wallpaper/desktop pixel
      assert.ok(fs.existsSync(path.join(pkgDir, "host/desktop-demo.html")));

      console.log("   OK: Stage 320 silicon/codec (WASM+ELF64) & interactive desktop-demo.ms (canvas+audio) verified");
    } finally {
      for (const f of tmpFiles) {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      }
    }
  }
}
