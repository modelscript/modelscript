#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Self-hosted direct native x86-64 ELF64 backend test harness.
//
// Expected CLI contract once `main.ms` wires Integration Gate 1:
//   msc <input.ms> --emit=elf-x64 -o <out>    -> standalone static ELF64 ET_EXEC (exit 0 on success)
//   msc <input.ms> --emit=x64-obj -o <out.o>  -> relocatable ELF64 ET_REL object (exit 0 on success)
//
// Verification steps per test:
//   1. Compile to WASM-MIR (`--emit=wasm-mir`) for ground-truth exit-code / trap parity.
//   2. Compile to standalone ELF64 executable (`--emit=elf-x64`), validate headers with
//      `readelf -h`, disassemble with `objdump -d`, `chmod +x`, execute directly on Linux x86-64
//      (zero linker / libc), and assert exact exit-code / trap parity vs WASM-MIR.
//   3. Compile to relocatable ELF64 object (`--emit=x64-obj`), validate `readelf -h -S -r`
//      and `objdump -d -r`, link via `clang -no-pie` with a minimal C harness (when `test_*`
//      functions are exported) or directly (when `main` is exported), execute, and assert parity.
//   4. Report compile times for WASM-MIR, elf-x64, and x64-obj.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHostImports, createImportedMemory, nativeRoot } from "./run-wasm.mjs";

const args = process.argv.slice(2);
const compilerArg = args.find((a) => a.startsWith("--compiler="));
const jobsArg = args.find((a) => a.startsWith("--jobs="));
const skipObj = args.includes("--skip-obj");
const skipWasmParity = args.includes("--skip-wasm");
const keepTmp = args.includes("--keep");
const showDisasm = args.includes("--disasm");
const targets = args.filter((a) => !a.startsWith("--"));

const jobs = jobsArg
  ? Math.max(1, Number(jobsArg.slice("--jobs=".length)) || 1)
  : Math.max(1, Math.min(os.cpus().length, 8));
const compilerWasmPath = compilerArg
  ? path.resolve(nativeRoot, compilerArg.slice("--compiler=".length))
  : process.env.MSC_WASM
    ? path.resolve(nativeRoot, process.env.MSC_WASM)
    : path.join(nativeRoot, "dist", "msc.wasm");

if (!fs.existsSync(compilerWasmPath)) {
  console.error(`Missing compiler WASM: ${compilerWasmPath}`);
  process.exit(1);
}

const compilerModule = await WebAssembly.compile(fs.readFileSync(compilerWasmPath));
const tmpDir = path.join(nativeRoot, "dist", `.x64-tmp-${process.pid}`);
fs.mkdirSync(tmpDir, { recursive: true });

class HostExit extends Error {
  constructor(code) {
    super(`exit(${code})`);
    this.code = code;
  }
}

function defaultTargets() {
  const candidates = [
    "testsuite/modelscript/operators",
    "testsuite/modelscript/control-flow",
    "testsuite/modelscript/functions",
    "testsuite/modelscript/types",
    "testsuite/modelscript/memory",
    "testsuite/modelscript/pointers",
    "testsuite/modelscript/simd",
  ];
  return candidates.filter((rel) => fs.existsSync(path.join(nativeRoot, rel)));
}

function discoverTests(entryPaths) {
  const files = [];
  const walk = (p) => {
    if (!fs.existsSync(p)) return;
    const stat = fs.statSync(p);
    if (stat.isDirectory()) {
      for (const e of fs.readdirSync(p, { withFileTypes: true })) {
        walk(path.join(p, e.name));
      }
    } else if (p.endsWith(".test.ms") || p.endsWith(".ms")) {
      const base = path.basename(p);
      if (base.startsWith("err-")) return;
      const head = fs.readFileSync(p, "utf8");
      if (/^\s*\/\/\s*expect-error\b/m.test(head)) return;
      files.push(p);
    }
  };
  for (const t of entryPaths) walk(path.resolve(nativeRoot, t));
  return files.sort();
}

function compileWithMode(srcFile, emitMode, outName, extraFlags = []) {
  let mem = null;
  let emittedBytes = null;
  let exitCode = 0;
  const stderrChunks = [];
  const filteredFlags = extraFlags.filter((f) => !f.startsWith("--emit="));
  const t0 = performance.now();

  const imports = createHostImports(() => mem, [srcFile, `--emit=${emitMode}`, "-o", outName, ...filteredFlags], {
    onPrint() {},
    onEprint(s) {
      stderrChunks.push(s);
    },
    onWriteFile(_p, buf) {
      emittedBytes = buf;
      return 0;
    },
    onExit(code) {
      throw new HostExit(code);
    },
  });

  const instance = new WebAssembly.Instance(compilerModule, imports);
  mem = instance.exports.memory;
  try {
    exitCode = instance.exports.main() | 0;
  } catch (e) {
    if (e instanceof HostExit) exitCode = e.code;
    else {
      stderrChunks.push(String(e));
      exitCode = 1;
    }
  }
  const ms = performance.now() - t0;
  return { exitCode, emittedBytes, stderr: stderrChunks.join(""), ms };
}

function runProcess(cmd, spawnArgs, opts = {}) {
  const { timeoutMs = 15000 } = opts;
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timer = null;
    const finish = (r) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(r);
    };
    const child = spawn(cmd, spawnArgs, { stdio: ["ignore", "pipe", "pipe"] });
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (c) => (stdout += c));
    child.stderr?.on("data", (c) => (stderr += c));
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        child.kill("SIGKILL");
        finish({ status: null, signal: "SIGKILL", stdout, stderr, timedOut: true });
      }, timeoutMs);
      timer.unref?.();
    }
    child.on("error", (error) => finish({ status: null, signal: null, stdout, stderr, error }));
    child.on("close", (status, signal) => finish({ status, signal, stdout, stderr }));
  });
}

async function runWasmGroundTruth(wasmBytes) {
  let mem = null;
  const mod = await WebAssembly.compile(wasmBytes);
  const importedMem = createImportedMemory(wasmBytes, mod);
  const activeWorkers = new Map();
  const imports = createHostImports(() => mem, [], {
    sharedMemory: importedMem,
    wasmModule: mod,
    activeWorkers,
    onPrint() {},
    onEprint() {},
    onExit(code) {
      throw new HostExit(code);
    },
  });
  if (importedMem) {
    imports.env = imports.env || {};
    imports.env.memory = importedMem;
    mem = importedMem;
  }
  let inst;
  try {
    inst = new WebAssembly.Instance(mod, imports);
  } catch (e) {
    return { trapped: true, code: -1, error: String(e) };
  }
  mem = inst.exports.memory || importedMem || null;
  try {
    if (typeof inst.exports.main === "function") {
      const r = inst.exports.main();
      return { trapped: false, code: (typeof r === "number" ? r : 0) | 0 };
    }
    const testExports = Object.keys(inst.exports).filter(
      (k) => k.startsWith("test_") && typeof inst.exports[k] === "function",
    );
    for (const k of testExports) {
      const r = inst.exports[k]();
      if (typeof r === "number" && (r | 0) !== 0) {
        return { trapped: false, code: 1, failedTest: k };
      }
    }
    return { trapped: false, code: 0 };
  } catch (e) {
    if (e instanceof HostExit) return { trapped: false, code: e.code | 0 };
    return { trapped: true, code: -1, error: String(e) };
  } finally {
    for (const w of activeWorkers.values()) w.terminate();
  }
}

function extractTestExports(src) {
  const names = [];
  const re = /^\s*export\s+(?:fn|function)\s+(test_[A-Za-z0-9_]+)\s*\(\s*\)/gm;
  let m;
  while ((m = re.exec(src)) !== null) names.push(m[1]);
  const hasMain = /^\s*export\s+(?:fn|function)\s+main\s*\(\s*\)/m.test(src);
  return { hasMain, testNames: names };
}

function generateWasiStubsC() {
  return (
    [
      "#include <stdint.h>",
      "#include <stdio.h>",
      "#include <stdlib.h>",
      "#include <unistd.h>",
      "__attribute__((weak)) int32_t fd_write(int32_t fd, int32_t iovs, int32_t iovs_len, int32_t nwritten) {",
      "  (void)fd; (void)iovs; (void)iovs_len; (void)nwritten;",
      "  return 0;",
      "}",
      "__attribute__((weak)) int32_t fd_close(int32_t fd) { return close(fd) == 0 ? 0 : 8; }",
      "__attribute__((weak)) int32_t clock_time_get(int32_t clock_id, int64_t precision, int32_t out_ptr) {",
      "  (void)clock_id; (void)precision; (void)out_ptr;",
      "  return 0;",
      "}",
      "__attribute__((weak)) void proc_exit(int32_t code) { _exit(code); }",
      "__attribute__((weak)) int32_t ms_net_tcp_connect(void) { return -52; }",
      "__attribute__((weak)) int32_t ms_net_tcp_bind(void) { return -52; }",
      "__attribute__((weak)) int32_t ms_net_local_port(void) { return -52; }",
      "__attribute__((weak)) int32_t ms_net_udp_bind(void) { return -52; }",
    ].join("\n") + "\n"
  );
}

function generateObjectHarnessC(testNames) {
  const lines = [generateWasiStubsC()];
  for (const name of testNames) {
    lines.push(`extern int64_t ${name}(void);`);
  }
  lines.push("int main(void) {");
  lines.push("  int fail = 0;");
  for (const name of testNames) {
    lines.push(
      `  { int32_t rc = (int32_t)${name}(); if (rc != 0) { fprintf(stderr, "FAIL ${name} %d\\n", rc); fail = 1; } }`,
    );
  }
  lines.push("  return fail;");
  lines.push("}");
  return lines.join("\n") + "\n";
}

async function runSingleTest(file, index) {
  const rel = path.relative(nativeRoot, file);
  const src = fs.readFileSync(file, "utf8");
  const expectTrap = /^\s*\/\/\s*expect-trap\b/m.test(src);
  const flagsMatch = src.match(/^\s*\/\/\s*msc-flags:\s*(.+)$/m);
  const extraFlags = flagsMatch ? flagsMatch[1].trim().split(/\s+/).filter(Boolean) : [];
  const base = `${index}_${path.basename(file, ".ms").replace(/[^A-Za-z0-9_]/g, "_")}`;

  // 1. Optional WASM-MIR ground truth
  // Note: `runWasmGroundTruth` runs single-threaded without `node:worker_threads`,
  // so tests that call `threadSpawn(...)` assert native `elf-x64` + `x64-obj` exit 0 directly.
  const usesThreadSpawn = /\bthreadSpawn\s*\(/.test(src);
  let wasmRes = null;
  let wasmMs = 0;
  if (!skipWasmParity && !usesThreadSpawn) {
    const wr = compileWithMode(file, "wasm-mir", "__mem__.wasm", extraFlags);
    wasmMs = wr.ms;
    if (wr.exitCode === 0 && wr.emittedBytes) {
      wasmRes = await runWasmGroundTruth(wr.emittedBytes);
    }
  }

  // 2. Standalone ELF64 executable (--emit=elf-x64)
  const exeCompile = compileWithMode(file, "elf-x64", "__mem__.elf", extraFlags);
  if (exeCompile.exitCode !== 0 || !exeCompile.emittedBytes) {
    return {
      status: "failed",
      rel,
      error: `FAIL [emit elf-x64] ${rel} (exit=${exeCompile.exitCode})\n${exeCompile.stderr.trim()}`,
      wasmMs,
      exeMs: exeCompile.ms,
      objMs: 0,
    };
  }
  const exePath = path.join(tmpDir, `${base}.elf`);
  fs.writeFileSync(exePath, exeCompile.emittedBytes);
  fs.chmodSync(exePath, 0o755);

  const reExe = await runProcess("readelf", ["-h", exePath]);
  if (reExe.status !== 0 || !reExe.stdout.includes("EXEC") || !reExe.stdout.includes("X86-64")) {
    return {
      status: "failed",
      rel,
      error: `FAIL [readelf exe] ${rel}\n${reExe.stdout}\n${reExe.stderr}`,
      wasmMs,
      exeMs: exeCompile.ms,
      objMs: 0,
    };
  }

  const odExe = await runProcess("objdump", ["-d", exePath]);
  if (showDisasm && odExe.stdout) {
    console.log(`--- objdump -d ${rel} (elf-x64) ---\n${odExe.stdout.slice(0, 2000)}`);
  }

  const runExe = await runProcess(exePath, [], { timeoutMs: 10000 });
  const exeTrapped = runExe.signal === "SIGILL" || runExe.signal === "SIGFPE" || runExe.signal === "SIGSEGV";
  if (expectTrap) {
    if (!exeTrapped) {
      return {
        status: "failed",
        rel,
        error: `FAIL [elf-x64 trap] ${rel}: expected trap signal, got status=${runExe.status} signal=${runExe.signal}`,
        wasmMs,
        exeMs: exeCompile.ms,
        objMs: 0,
      };
    }
  } else if (wasmRes) {
    if (wasmRes.trapped) {
      if (!exeTrapped) {
        return {
          status: "failed",
          rel,
          error: `FAIL [parity elf-x64] ${rel}: WASM trapped (${wasmRes.error}), elf-x64 returned ${runExe.status}`,
          wasmMs,
          exeMs: exeCompile.ms,
          objMs: 0,
        };
      }
    } else if (exeTrapped || (runExe.status & 0xff) !== (wasmRes.code & 0xff)) {
      return {
        status: "failed",
        rel,
        error: `FAIL [parity elf-x64] ${rel}: WASM exit=${wasmRes.code} vs elf-x64 status=${runExe.status} signal=${runExe.signal}`,
        wasmMs,
        exeMs: exeCompile.ms,
        objMs: 0,
      };
    }
  } else if (exeTrapped || runExe.status !== 0) {
    return {
      status: "failed",
      rel,
      error: `FAIL [run elf-x64] ${rel}: status=${runExe.status} signal=${runExe.signal}`,
      wasmMs,
      exeMs: exeCompile.ms,
      objMs: 0,
    };
  }

  // 3. Relocatable ELF64 object (--emit=x64-obj)
  let objMs = 0;
  if (!skipObj) {
    const objCompile = compileWithMode(file, "x64-obj", "__mem__.o", extraFlags);
    objMs = objCompile.ms;
    if (objCompile.exitCode !== 0 || !objCompile.emittedBytes) {
      return {
        status: "failed",
        rel,
        error: `FAIL [emit x64-obj] ${rel} (exit=${objCompile.exitCode})\n${objCompile.stderr.trim()}`,
        wasmMs,
        exeMs: exeCompile.ms,
        objMs,
      };
    }
    const objPath = path.join(tmpDir, `${base}.o`);
    fs.writeFileSync(objPath, objCompile.emittedBytes);

    const reObj = await runProcess("readelf", ["-h", "-S", "-r", objPath]);
    if (reObj.status !== 0 || !reObj.stdout.includes("REL") || !reObj.stdout.includes("X86-64")) {
      return {
        status: "failed",
        rel,
        error: `FAIL [readelf obj] ${rel}\n${reObj.stdout}\n${reObj.stderr}`,
        wasmMs,
        exeMs: exeCompile.ms,
        objMs,
      };
    }

    const odObj = await runProcess("objdump", ["-d", "-r", objPath]);
    if (odObj.status !== 0) {
      return {
        status: "failed",
        rel,
        error: `FAIL [objdump obj] ${rel}\n${odObj.stderr}`,
        wasmMs,
        exeMs: exeCompile.ms,
        objMs,
      };
    }

    const { hasMain, testNames } = extractTestExports(src);
    const linkedPath = path.join(tmpDir, `${base}_linked`);
    let linkRes;
    if (hasMain) {
      const stubsPath = path.join(tmpDir, `${base}_stubs.c`);
      fs.writeFileSync(stubsPath, generateWasiStubsC());
      linkRes = await runProcess("clang", ["-no-pie", objPath, stubsPath, "-o", linkedPath]);
    } else if (testNames.length > 0) {
      const harnessPath = path.join(tmpDir, `${base}_harness.c`);
      fs.writeFileSync(harnessPath, generateObjectHarnessC(testNames));
      linkRes = await runProcess("clang", ["-no-pie", objPath, harnessPath, "-o", linkedPath]);
    } else {
      linkRes = { status: 0 };
    }

    if (linkRes.status !== 0) {
      return {
        status: "failed",
        rel,
        error: `FAIL [link x64-obj] ${rel}\n${(linkRes.stderr || linkRes.stdout || "").trim()}`,
        wasmMs,
        exeMs: exeCompile.ms,
        objMs,
      };
    }

    if (hasMain || testNames.length > 0) {
      const runObj = await runProcess(linkedPath, [], { timeoutMs: 10000 });
      const objTrapped = runObj.signal === "SIGILL" || runObj.signal === "SIGFPE" || runObj.signal === "SIGSEGV";
      if (expectTrap) {
        if (!objTrapped) {
          return {
            status: "failed",
            rel,
            error: `FAIL [x64-obj trap] ${rel}: expected trap signal, got status=${runObj.status} signal=${runObj.signal}`,
            wasmMs,
            exeMs: exeCompile.ms,
            objMs,
          };
        }
      } else if (wasmRes) {
        if (wasmRes.trapped) {
          if (!objTrapped) {
            return {
              status: "failed",
              rel,
              error: `FAIL [parity x64-obj] ${rel}: WASM trapped, x64-obj returned ${runObj.status}`,
              wasmMs,
              exeMs: exeCompile.ms,
              objMs,
            };
          }
        } else if (objTrapped || (runObj.status & 0xff) !== (wasmRes.code & 0xff)) {
          return {
            status: "failed",
            rel,
            error: `FAIL [parity x64-obj] ${rel}: WASM exit=${wasmRes.code} vs x64-obj status=${runObj.status} signal=${runObj.signal}`,
            wasmMs,
            exeMs: exeCompile.ms,
            objMs,
          };
        }
      } else if (objTrapped || runObj.status !== 0) {
        return {
          status: "failed",
          rel,
          error: `FAIL [run x64-obj] ${rel}: status=${runObj.status} signal=${runObj.signal}`,
          wasmMs,
          exeMs: exeCompile.ms,
          objMs,
        };
      }
    }
  }

  return { status: "passed", rel, wasmMs, exeMs: exeCompile.ms, objMs };
}

// Quick probe: confirm CLI supports `--emit=elf-x64`
const probeSrc = path.join(tmpDir, "__probe__.ms");
fs.writeFileSync(probeSrc, "export function main(): i32 { return 0; }\n");
const probeRes = compileWithMode(probeSrc, "elf-x64", "__probe__.elf");
if (probeRes.exitCode !== 0 && /unknown|invalid|usage/i.test(probeRes.stderr)) {
  console.error(
    `Compiler (${path.relative(nativeRoot, compilerWasmPath)}) does not yet wire --emit=elf-x64 / --emit=x64-obj.\n` +
      `Expected Integration Gate 1 wiring in packages/compiler/src/main.ms:\n` +
      `  import { emitElfX64, emitObjX64 } from "./emit/x64-mir";\n` +
      `  --emit=elf-x64 -> emitElfX64(mirMod, outPath)\n` +
      `  --emit=x64-obj -> emitObjX64(mirMod, outPath)\n`,
  );
  if (!keepTmp) fs.rmSync(tmpDir, { recursive: true, force: true });
  process.exit(2);
}

const files = discoverTests(targets.length > 0 ? targets : defaultTargets());
if (files.length === 0) {
  console.log("No test files found.");
  if (!keepTmp) fs.rmSync(tmpDir, { recursive: true, force: true });
  process.exit(0);
}

let passed = 0;
let failed = 0;
let totalWasmMs = 0;
let totalExeMs = 0;
let totalObjMs = 0;
let cursor = 0;
const failures = [];

async function worker() {
  while (cursor < files.length) {
    const i = cursor++;
    const res = await runSingleTest(files[i], i);
    totalWasmMs += res.wasmMs || 0;
    totalExeMs += res.exeMs || 0;
    totalObjMs += res.objMs || 0;
    if (res.status === "passed") passed++;
    else {
      failed++;
      failures.push(res.error);
    }
  }
}

await Promise.all(Array.from({ length: Math.min(jobs, files.length) }, () => worker()));

if (!keepTmp) fs.rmSync(tmpDir, { recursive: true, force: true });

for (const err of failures) console.error(err);
console.log(
  `\nx64-backend: ${passed} passed, ${failed} failed (of ${files.length}) | ` +
    `compile time: wasm-mir=${totalWasmMs.toFixed(0)}ms elf-x64=${totalExeMs.toFixed(0)}ms x64-obj=${totalObjMs.toFixed(0)}ms`,
);
process.exit(failed > 0 ? 1 : 0);
