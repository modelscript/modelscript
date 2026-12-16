#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Unified ModelScript CLI (`msx`) dispatching across all compiled Tier-1 backends.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const pkgDir = path.resolve(import.meta.dirname, "..");
const runWasm = path.join(pkgDir, "host", "run-wasm.mjs");

const args = process.argv.slice(2);
if (args[0] === "dev") {
  execFileSync("node", [path.join(pkgDir, "host", "dev-server.mjs"), ...args.slice(1)], { stdio: "inherit" });
  process.exit(0);
}
if (args[0] === "login" || args[0] === "install" || args[0] === "add" || args[0] === "publish") {
  const { runRegistryCli } = await import("./registry-cli.mjs");
  await runRegistryCli(args[0], args.slice(1));
  process.exit(0);
}
if (args[0] === "node") {
  const loaderPath = path.join(pkgDir, "host", "node-loader.mjs");
  execFileSync("node", ["--import", loaderPath, ...args.slice(1)], { stdio: "inherit" });
  process.exit(0);
}
if (args[0] === "build") {
  const { buildHtmlFile } = await import("./html-build.mjs");
  buildHtmlFile(args.slice(1));
  process.exit(0);
}
if (args[0] === "lsp") {
  execFileSync("node", [path.join(pkgDir, "host", "lsp-stdio.mjs"), ...args.slice(1)], { stdio: "inherit" });
  process.exit(0);
}
if (args[0] === "build-lang") {
  execFileSync("node", [path.join(pkgDir, "host", "build-lang.mjs"), ...args.slice(1)], { stdio: "inherit" });
  process.exit(0);
}
if (args[0] === "lsp-lang") {
  execFileSync("node", [path.join(pkgDir, "host", "lsp-lang-stdio.mjs"), ...args.slice(1)], { stdio: "inherit" });
  process.exit(0);
}
if (args[0] === "lsp-sysml") {
  const sysmlLspWasm = path.join(pkgDir, "dist", "sysml2_lsp.wasm");
  const sysmlLspSrc = path.join(pkgDir, "languages", "sysml2", "lsp-bin.ms");
  if (!fs.existsSync(sysmlLspWasm) || fs.statSync(sysmlLspSrc).mtimeMs > fs.statSync(sysmlLspWasm).mtimeMs) {
    execFileSync("node", [runWasm, path.join(pkgDir, "dist", "msx.wasm"), sysmlLspSrc, "-o", sysmlLspWasm], {
      stdio: ["ignore", process.stderr, process.stderr],
    });
  }
  execFileSync("node", [path.join(pkgDir, "host", "lsp-sysml-stdio.mjs"), ...args.slice(1)], { stdio: "inherit" });
  process.exit(0);
}
if (args[0] === "mcp") {
  const mcpWasm = path.join(pkgDir, "dist", "msx_mcp.wasm");
  const mcpDeps = [path.join(pkgDir, "src", "mcp-bin.ms"), path.join(pkgDir, "dsl", "closed-loop.ms")];
  let needsBuild = !fs.existsSync(mcpWasm);
  if (!needsBuild) {
    const wasmMtime = fs.statSync(mcpWasm).mtimeMs;
    needsBuild = mcpDeps.some((dep) => fs.existsSync(dep) && fs.statSync(dep).mtimeMs > wasmMtime);
  }
  if (needsBuild) {
    execFileSync("node", [runWasm, path.join(pkgDir, "dist", "msx.wasm"), mcpDeps[0], "-o", mcpWasm], {
      stdio: ["ignore", process.stderr, process.stderr],
    });
  }
  execFileSync("node", [path.join(pkgDir, "host", "mcp-stdio.mjs"), ...args.slice(1)], { stdio: "inherit" });
  process.exit(0);
}
if (args[0] === "sysml-sync") {
  execFileSync("node", [path.join(pkgDir, "host", "sysml-api-v2-gateway.mjs"), ...args.slice(1)], { stdio: "inherit" });
  process.exit(0);
}
if (args[0] === "fmt") {
  const fmtWasm = path.join(pkgDir, "dist", "dsl_unparser.wasm");
  if (!fs.existsSync(fmtWasm)) {
    console.error(`Formatter binary not built: ${fmtWasm}. Run 'pnpm --filter @modelscript/compiler test' first.`);
    process.exit(1);
  }
  execFileSync("node", [runWasm, fmtWasm, ...args.slice(1)], { stdio: "inherit" });
  process.exit(0);
}
if (args[0] === "diff") {
  const diffWasm = path.join(pkgDir, "dist", "dsl_diff.wasm");
  if (!fs.existsSync(diffWasm)) {
    console.error(`Diff binary not built: ${diffWasm}. Run 'pnpm --filter @modelscript/compiler test' first.`);
    process.exit(1);
  }
  execFileSync("node", [runWasm, diffWasm, ...args.slice(1)], { stdio: "inherit" });
  process.exit(0);
}
if (args[0] === "sim") {
  const simWasm = path.join(pkgDir, "dist", "dae_sim_cli.wasm");
  if (!fs.existsSync(simWasm)) {
    console.error(`DAE simulator binary not built: ${simWasm}. Run 'pnpm --filter @modelscript/compiler test' first.`);
    process.exit(1);
  }
  execFileSync("node", [runWasm, simWasm, ...args.slice(1)], { stdio: "inherit" });
  process.exit(0);
}
function runNativeOrWasmCli(nativeName, wasmName, srcRel, subArgs) {
  const useWasm = subArgs.includes("--wasm");
  const forwardArgs = useWasm ? subArgs.filter((a) => a !== "--wasm") : subArgs;
  const nativePath = path.join(pkgDir, "dist", nativeName);
  try {
    if (!useWasm && process.platform === "linux" && process.arch === "x64" && fs.existsSync(nativePath)) {
      execFileSync(nativePath, forwardArgs, { stdio: "inherit" });
      process.exit(0);
    }
    const wasmPath = path.join(pkgDir, "dist", wasmName);
    if (!fs.existsSync(wasmPath)) {
      execFileSync(
        "node",
        [runWasm, path.join(pkgDir, "dist", "msx.wasm"), path.join(pkgDir, srcRel), "-o", wasmPath],
        { stdio: "inherit" },
      );
    }
    execFileSync("node", [runWasm, wasmPath, ...forwardArgs], { stdio: "inherit" });
    process.exit(0);
  } catch (err) {
    process.exit(err?.status ?? 1);
  }
}
if (args[0] === "psse") {
  runNativeOrWasmCli("psse-native", "psse_cli.wasm", path.join("languages", "psse", "cli.ms"), args.slice(1));
}
if (args[0] === "pscad") {
  runNativeOrWasmCli("pscad-native", "pscad_cli.wasm", path.join("languages", "pscad", "cli.ms"), args.slice(1));
}
if (args[0] === "hybrid") {
  runNativeOrWasmCli(
    "hybrid-native",
    "hybrid_cli.wasm",
    path.join("languages", "psse", "hybrid-cli.ms"),
    args.slice(1),
  );
}
if (args[0] === "sysml") {
  runNativeOrWasmCli("sysml2-native", "sysml2_cli.wasm", path.join("languages", "sysml2", "cli.ms"), args.slice(1));
}
if (args[0] === "convert") {
  runNativeOrWasmCli(
    "convert-native",
    "power_convert_cli.wasm",
    path.join("languages", "psse", "convert-cli.ms"),
    args.slice(1),
  );
}
if (args[0] === "verify") {
  const vArgs = args.slice(1);
  const msxWasm = path.join(pkgDir, "dist", "msx.wasm");
  if (!fs.existsSync(msxWasm)) {
    console.error(`Compiler binary not built: ${msxWasm}. Run 'pnpm --filter @modelscript/compiler test' first.`);
    process.exit(1);
  }
  if (vArgs.includes("--pipeline")) {
    const verifyWasm = path.join(pkgDir, "dist", "verify_cli.wasm");
    const cliSrc = path.join(pkgDir, "domains", "verify-cli.ms");
    const needsBuild =
      !fs.existsSync(verifyWasm) ||
      (fs.existsSync(cliSrc) && fs.statSync(cliSrc).mtimeMs > fs.statSync(verifyWasm).mtimeMs);
    if (needsBuild) {
      execFileSync("node", [runWasm, msxWasm, cliSrc, "-o", verifyWasm], { stdio: "inherit" });
    }
    const passArgs = vArgs.filter((a) => a !== "--pipeline");
    try {
      execFileSync("node", [runWasm, verifyWasm, ...passArgs], { stdio: "inherit" });
      process.exit(0);
    } catch (err) {
      process.exit(err?.status ?? 1);
    }
  }
  let inputFile = null;
  const forwardFlags = [];
  for (let i = 0; i < vArgs.length; i++) {
    const a = vArgs[i];
    if (a.startsWith("--sarif=") || a.startsWith("--ctrf=") || a.startsWith("--html=")) {
      forwardFlags.push(a);
    } else if ((a === "--sarif" || a === "--ctrf" || a === "--html") && i + 1 < vArgs.length) {
      forwardFlags.push(a, vArgs[++i]);
    } else if (a.startsWith("-")) {
      forwardFlags.push(a);
    } else if (!inputFile) {
      inputFile = a;
    }
  }
  if (!inputFile) {
    console.error(
      "Usage: msx verify <file.ms> [--sarif=<file>] [--ctrf=<file>] [--html=<file>]\n" +
        "       msx verify --pipeline [--level=fast|standard|exhaustive] [--sarif=<file>] [--ctrf=<file>]",
    );
    process.exit(1);
  }
  const tmpWasm = path.join(pkgDir, "dist", `_verify_${path.basename(inputFile, ".ms")}_${process.pid}.wasm`);
  let exitCode = 0;
  try {
    execFileSync("node", [runWasm, msxWasm, inputFile, "-o", tmpWasm, ...forwardFlags], { stdio: "inherit" });
  } catch (err) {
    exitCode = err?.status ?? 1;
  } finally {
    fs.rmSync(tmpWasm, { force: true });
  }
  process.exit(exitCode);
}
if (args[0] === "mo") {
  if (args[1] === "test-omc" || args[1] === "test-msl") {
    const omcWasm = path.join(pkgDir, "dist", "modelica_omc_runner.wasm");
    const omcSrc = path.join(pkgDir, "languages", "modelica", "omc-cli.ms");
    if (!fs.existsSync(omcWasm) || fs.statSync(omcSrc).mtimeMs > fs.statSync(omcWasm).mtimeMs) {
      const msxWasm = path.join(pkgDir, "dist", "msx.wasm");
      execFileSync("node", [runWasm, msxWasm, omcSrc, "-o", omcWasm], { stdio: "inherit" });
    }
    const mode = args[1] === "test-omc" ? "omc" : "msl";
    execFileSync("node", [runWasm, omcWasm, mode, ...args.slice(2)], { stdio: "inherit" });
    process.exit(0);
  }
  runNativeOrWasmCli(
    "modelica-native",
    "modelica_cli.wasm",
    path.join("languages", "modelica", "cli.ms"),
    args.slice(1),
  );
}
if (args[0] === "test") {
  const files = args.slice(1).filter((a) => !a.startsWith("-"));
  if (files.length === 0) {
    console.error("Usage: msx test <file1.ms> [file2.ms ...]");
    process.exit(1);
  }
  const msxWasm = path.join(pkgDir, "dist", "msx.wasm");
  for (let i = 0; i < files.length; i++) {
    const filePath = files[i];
    const tmpWasm = path.join(pkgDir, "dist", `_test_${path.basename(filePath, ".ms")}_${i}.wasm`);
    try {
      execFileSync("node", [runWasm, msxWasm, filePath, "-o", tmpWasm], { stdio: "inherit" });
      execFileSync("node", [runWasm, tmpWasm], { stdio: "inherit" });
    } finally {
      fs.rmSync(tmpWasm, { force: true });
    }
  }
  process.exit(0);
}
if (args[0] === "opt" || args[0] === "ssa" || args[0] === "hdl") {
  const unifiedWasm = fs.existsSync(path.join(pkgDir, "dist", "modelscript.wasm"))
    ? path.join(pkgDir, "dist", "modelscript.wasm")
    : path.join(pkgDir, "dist", "msx.wasm");
  execFileSync("node", [runWasm, unifiedWasm, ...args], { stdio: "inherit" });
  process.exit(0);
}
if (args[0] === "svd2ms") {
  execFileSync("node", [path.join(pkgDir, "host", "svd2ms.mjs"), ...args.slice(1)], { stdio: "inherit" });
  process.exit(0);
}
if (args[0] === "flash") {
  const { binToUf2, binToIhex, UF2_FAMILIES } = await import("./bin-formats.mjs");
  let flashTarget = "uno-r4";
  let flashInput = null;
  let flashOut = null;
  let dryRun = false;
  let useUf2 = false;
  let useHex = false;
  let probeChip = null;
  const fArgs = args.slice(1);
  for (let i = 0; i < fArgs.length; i++) {
    const a = fArgs[i];
    if (a.startsWith("--target=")) {
      flashTarget = a.slice("--target=".length);
    } else if (a === "-t" && i + 1 < fArgs.length) {
      flashTarget = fArgs[++i];
    } else if (a === "-o" && i + 1 < fArgs.length) {
      flashOut = fArgs[++i];
    } else if (a.startsWith("--chip=")) {
      probeChip = a.slice("--chip=".length);
    } else if (a === "--uf2") {
      useUf2 = true;
    } else if (a === "--hex") {
      useHex = true;
    } else if (a === "--dry-run") {
      dryRun = true;
    } else if (!a.startsWith("-")) {
      flashInput = a;
    }
  }
  const supportedFlash = ["uno-r4", "ra4m1", "stm32f4", "rp2350-rv32", "probe-rs"];
  if (!supportedFlash.includes(flashTarget)) {
    console.error(`Unknown flash target '${flashTarget}'. Expected: ${supportedFlash.join(", ")}`);
    process.exit(1);
  }
  if (!flashInput) {
    console.error(
      "Usage: msx flash [--target=uno-r4|stm32f4|rp2350-rv32|probe-rs] [--chip=<chip>] [--uf2|--hex] <input.ms> [-o <out>] [--dry-run]",
    );
    process.exit(1);
  }
  const isRv32 = flashTarget === "rp2350-rv32";
  const backendFile = isRv32
    ? path.join("backends", "riscv32", "baremetal.ms")
    : path.join("backends", "thumbv7em", "cortex_m4.ms");
  const backendWasmPath = isRv32
    ? path.join(pkgDir, "dist", "arch_riscv32_baremetal.wasm")
    : path.join(pkgDir, "dist", "arch_thumbv7em.wasm");
  if (!fs.existsSync(backendWasmPath)) {
    const msxWasm = path.join(pkgDir, "dist", "msx.wasm");
    if (!fs.existsSync(msxWasm)) {
      console.error(`Compiler binary not built: ${msxWasm}. Run 'pnpm --filter @modelscript/compiler test' first.`);
      process.exit(1);
    }
    execFileSync("node", [runWasm, msxWasm, path.join(pkgDir, backendFile), "-o", backendWasmPath], {
      stdio: "inherit",
    });
  }
  const defaultOut = useUf2
    ? "dist/firmware.uf2"
    : useHex
      ? "dist/firmware.hex"
      : flashTarget === "probe-rs"
        ? "dist/firmware.elf"
        : "dist/firmware.bin";
  if (!flashOut) flashOut = defaultOut;
  const rawOut = useUf2 || useHex ? `${flashOut}.bin` : flashOut;
  const compileArgs = [runWasm, backendWasmPath, flashInput, "-o", rawOut];
  if (flashTarget === "uno-r4" || flashTarget === "ra4m1") compileArgs.push("--ra4m1");
  else if (flashTarget === "stm32f4") {
    compileArgs.push("--target=stm32f4");
    if (useUf2 || useHex) compileArgs.push("--bin");
  } else if (flashTarget === "rp2350-rv32") compileArgs.push("--target=rp2350-rv32");
  else if (flashTarget === "probe-rs" && (useUf2 || useHex)) compileArgs.push("--bin");
  execFileSync("node", compileArgs, { stdio: "inherit" });

  const binBuf = fs.readFileSync(rawOut);
  const baseAddrMap = {
    "uno-r4": 0x00004000,
    ra4m1: 0x00004000,
    stm32f4: 0x08000000,
    "rp2350-rv32": 0x10000000,
    "probe-rs": 0x00000000,
  };
  const baseAddr = baseAddrMap[flashTarget] ?? 0;

  if (useUf2) {
    const uf2 = binToUf2(binBuf, baseAddr, UF2_FAMILIES[flashTarget] ?? 0);
    fs.writeFileSync(flashOut, uf2);
  } else if (useHex) {
    const hex = binToIhex(binBuf, baseAddr);
    fs.writeFileSync(flashOut, hex);
  }

  if (flashTarget === "uno-r4" || flashTarget === "ra4m1") {
    if (binBuf.length < 8) {
      console.error(`Generated binary '${rawOut}' is too small (${binBuf.length} bytes).`);
      process.exit(1);
    }
    const msp = binBuf.readUInt32LE(0);
    const resetHandler = binBuf.readUInt32LE(4);
    if (msp !== 0x20008000) {
      console.error(`Invalid RA4M1 vector table MSP: expected 0x20008000, got 0x${msp.toString(16)}`);
      process.exit(1);
    }
    if (resetHandler < 0x4000) {
      console.error(`Invalid RA4M1 Reset_Handler: expected >= 0x4000, got 0x${resetHandler.toString(16)}`);
      process.exit(1);
    }
    if (dryRun) {
      console.log(`dfu-util -d 2341:0069 -a 0 -D ${flashOut}`);
      process.exit(0);
    }
    execFileSync("dfu-util", ["-d", "2341:0069", "-a", "0", "-D", flashOut], { stdio: "inherit" });
    process.exit(0);
  }

  if (flashTarget === "probe-rs" || probeChip) {
    const chip = probeChip || (flashTarget === "stm32f4" ? "STM32F407VGTx" : "R7FA4M1AB");
    if (dryRun) {
      console.log(`probe-rs run --chip ${chip} ${flashOut}`);
      process.exit(0);
    }
    execFileSync("probe-rs", ["run", "--chip", chip, flashOut], { stdio: "inherit" });
    process.exit(0);
  }

  if (flashTarget === "rp2350-rv32") {
    if (dryRun) {
      console.log(`picotool load ${flashOut} -f`);
      process.exit(0);
    }
    execFileSync("picotool", ["load", flashOut, "-f"], { stdio: "inherit" });
    process.exit(0);
  }

  if (dryRun) {
    console.log(`probe-rs run --chip STM32F407VGTx ${flashOut}`);
  }
  process.exit(0);
}

let target = "wasm";
let outPath = null;
let inputPath = null;
let forceWasm = false;
const extraFlags = [];

for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a.startsWith("--target=")) {
    target = a.slice("--target=".length);
  } else if (a === "--wasm") {
    forceWasm = true;
  } else if (a === "-t" && i + 1 < args.length) {
    target = args[++i];
  } else if (a === "-o" && i + 1 < args.length) {
    outPath = args[++i];
  } else if (a.startsWith("--cache=")) {
    extraFlags.push(a);
  } else if (a === "--cache" && i + 1 < args.length) {
    extraFlags.push(a, args[++i]);
  } else if (a.startsWith("--trace-queries=")) {
    extraFlags.push(a);
  } else if (a === "--trace-queries" && i + 1 < args.length) {
    extraFlags.push(a, args[++i]);
  } else if (a === "--cache-stats") {
    extraFlags.push(a);
  } else if (a === "--shared-memory" || a === "--import-memory" || a === "--lib" || a === "--no-start") {
    forceWasm = true;
    extraFlags.push(a);
  } else if (
    a === "--no-verify" ||
    a === "--no-ssa" ||
    a === "--dynamic" ||
    a === "--ra4m1" ||
    a === "--freestanding" ||
    a === "--no-libc" ||
    a === "--bin" ||
    a.startsWith("--flash-base=") ||
    a.startsWith("--ram-base=") ||
    a.startsWith("--ram-size=") ||
    a.startsWith("--globals-size=") ||
    a.startsWith("--irq-count=") ||
    a.startsWith("--org=") ||
    a.startsWith("--zp-base=") ||
    a.startsWith("--stack-top=") ||
    a.startsWith("--heap-base=") ||
    a.startsWith("--putc-addr=") ||
    a.startsWith("--exit-addr=") ||
    a.startsWith("--mirror=")
  ) {
    extraFlags.push(a);
  } else if (!a.startsWith("-")) {
    inputPath = a;
  }
}

if (!inputPath) {
  console.error(
    "Usage: msx <input.ms> [--target=wasm|x86_64|x86_64-baremetal|x86_64-win64|x86_64-uefi|aarch64-linux|aarch64-baremetal|aarch64-uefi|riscv32-baremetal|riscv32-elf|uno-r4|spirv|amdgpu|intel-xe|wgsl|c99|interp] [--wasm] [-o <output>]\n       msx flash [--target=uno-r4] <input.ms> [-o <out.bin>] [--dry-run]\n       msx build-lang <lang.grammar.ms> [-o <outDirOrWasm>] [--name=<name>] [--emit-artifacts]\n       msx lsp-lang <language.wasm>\n       msx fmt <input.ms> [-o <output.ms>]\n       msx diff <a.ms> <b.ms>\n       msx sim <input.ms> [ModelName] [--tEnd=1.0] [--steps=200] [--csv]\n" +
      "       msx verify <input.ms> [--sarif=<file>] [--ctrf=<file>] [--html=<file>]\n" +
      "       msx verify --pipeline [--level=fast|standard|exhaustive] [--sarif=<file>] [--ctrf=<file>]\n" +
      "       msx lsp\n       msx lsp-sysml\n       msx mcp\n       msx sysml-sync <push|pull|serve> [options]\n       msx dev [--port=4173]",
  );
  process.exit(1);
}

const POLYGLOT_EXT_RE = /\.(mo|sysml|kerml|raw|dyr|pscx)$/i;
const IMPORT_STMT_RE = /\bimport\s+(?:[^;"']*\bfrom\s+)?["']([^"']+)["']/g;

function hasPolyglotImport(entryPath) {
  const visited = new Set();

  function scan(filePath, depth) {
    const resolved = path.resolve(filePath);
    if (visited.has(resolved)) return false;
    visited.add(resolved);

    let source;
    try {
      if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) return false;
      source = fs.readFileSync(resolved, "utf8");
    } catch {
      return false;
    }

    const dir = path.dirname(resolved);
    const nextMsFiles = [];
    IMPORT_STMT_RE.lastIndex = 0;
    let match;
    while ((match = IMPORT_STMT_RE.exec(source)) !== null) {
      const spec = match[1];
      if (POLYGLOT_EXT_RE.test(spec)) {
        return true;
      }
      if (depth < 2 && (spec.startsWith("./") || spec.startsWith("../"))) {
        const candidate = spec.toLowerCase().endsWith(".ms")
          ? path.resolve(dir, spec)
          : path.resolve(dir, `${spec}.ms`);
        nextMsFiles.push(candidate);
      }
    }

    for (const nextFile of nextMsFiles) {
      if (scan(nextFile, depth + 1)) {
        return true;
      }
    }
    return false;
  }

  return scan(path.resolve(process.cwd(), entryPath), 0);
}

const isPolyglot = target === "wasm" && hasPolyglotImport(inputPath);

const nativeMsx = path.join(pkgDir, "dist", "msx-native");
if (
  target === "wasm" &&
  !forceWasm &&
  !isPolyglot &&
  process.platform === "linux" &&
  process.arch === "x64" &&
  fs.existsSync(nativeMsx)
) {
  const nativeArgs = [inputPath];
  if (outPath) nativeArgs.push("-o", outPath);
  nativeArgs.push(...extraFlags);
  execFileSync(nativeMsx, nativeArgs, { stdio: "inherit" });
  process.exit(0);
}

let wasmBackendPath = path.join(pkgDir, "dist", "msx.wasm");
if (isPolyglot) {
  const polyglotWasm = path.join(pkgDir, "dist", "msx-polyglot.wasm");
  const polyglotSources = [
    path.join(pkgDir, "src", "main-polyglot.ms"),
    path.join(pkgDir, "src", "polyglot-dispatch.ms"),
    path.join(pkgDir, "src", "polyglot-ast.ms"),
  ];
  let needsBuild = !fs.existsSync(polyglotWasm);
  if (!needsBuild) {
    const wasmMtime = fs.statSync(polyglotWasm).mtimeMs;
    needsBuild = polyglotSources.some((src) => fs.existsSync(src) && fs.statSync(src).mtimeMs > wasmMtime);
  }
  if (needsBuild) {
    execFileSync(
      "node",
      [
        runWasm,
        path.join(pkgDir, "dist", "msx.wasm"),
        path.join(pkgDir, "src", "main-polyglot.ms"),
        "-o",
        polyglotWasm,
      ],
      { stdio: "inherit" },
    );
  }
  wasmBackendPath = polyglotWasm;
}

const backendWasm = {
  wasm: wasmBackendPath,
  x86_64: path.join(pkgDir, "dist", "arch_x86_64.wasm"),
  "x86_64-baremetal": path.join(pkgDir, "dist", "arch_x86_64_baremetal.wasm"),
  "x86_64-win64": path.join(pkgDir, "dist", "arch_x86_64_pe64.wasm"),
  "x86_64-uefi": path.join(pkgDir, "dist", "arch_x86_64_uefi64.wasm"),
  "aarch64-linux": path.join(pkgDir, "dist", "arch_aarch64_elf64.wasm"),
  "aarch64-baremetal": path.join(pkgDir, "dist", "arch_aarch64_baremetal.wasm"),
  "aarch64-uefi": path.join(pkgDir, "dist", "arch_aarch64_uefi64.wasm"),
  "riscv32-baremetal": path.join(pkgDir, "dist", "arch_riscv32_baremetal.wasm"),
  "riscv32-elf": path.join(pkgDir, "dist", "arch_riscv32_elf32.wasm"),
  "uno-r4": path.join(pkgDir, "dist", "arch_thumbv7em.wasm"),
  "6502-sim": path.join(pkgDir, "dist", "arch_6502.wasm"),
  c64: path.join(pkgDir, "dist", "arch_6502.wasm"),
  nes: path.join(pkgDir, "dist", "arch_6502.wasm"),
  "6502-rom": path.join(pkgDir, "dist", "arch_6502.wasm"),
  spirv: path.join(pkgDir, "dist", "arch_spirv.wasm"),
  amdgpu: path.join(pkgDir, "dist", "arch_amdgpu.wasm"),
  "intel-xe": path.join(pkgDir, "dist", "arch_intel_xe.wasm"),
  wgsl: path.join(pkgDir, "dist", "arch_wgsl.wasm"),
  c99: path.join(pkgDir, "dist", "c_emitter.wasm"),
  interp: path.join(pkgDir, "dist", "interp.wasm"),
}[target];

if (!backendWasm) {
  console.error(`Unknown target '${target}'. Expected: wasm, x86_64, uno-r4, wgsl, c99, interp`);
  process.exit(1);
}

if (!fs.existsSync(backendWasm)) {
  console.error(`Backend binary not built: ${backendWasm}. Run 'pnpm --filter @modelscript/compiler test' first.`);
  process.exit(1);
}

const cliArgs = [runWasm, backendWasm, inputPath];
if (target === "uno-r4" && !extraFlags.includes("--ra4m1")) {
  cliArgs.push("--ra4m1");
}
if (
  (target === "6502-sim" || target === "c64" || target === "nes" || target === "6502-rom") &&
  !extraFlags.some((f) => f.startsWith("--target="))
) {
  cliArgs.push(`--target=${target}`);
}
if (outPath && target !== "interp") {
  cliArgs.push("-o", outPath);
}
cliArgs.push(...extraFlags);

execFileSync("node", cliArgs, { stdio: "inherit" });
if (target === "x86_64" && outPath && fs.existsSync(outPath)) {
  fs.chmodSync(outPath, 0o755);
}
