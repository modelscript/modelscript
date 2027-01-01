#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Fast parallel in-process ModelScript-native test runner.
// Compiles *.test.ms in-memory via a single WebAssembly.Module of msc.wasm (or bootstrap.wasm with --stage0)
// shared across worker_threads and executes exported test_*() functions (or main()) directly in-process.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isMainThread, parentPort, threadId, Worker, workerData } from "node:worker_threads";
import { createHostImports, createImportedMemory, nativeRoot } from "./run-wasm.mjs";

const MIR_VERIFY_FLAGS = new Set(["--verify-mir-roundtrip", "--verify-mir-opt"]);
const NATIVE_FFI_IMPORT_RE =
  /WebAssembly\.Instance\(\): Import #\d+ "(sqlite3|crypto|libc)": module is not an object or function/;
let nativeTmpSeq = 0;

function resolveFreshNativeCompiler(useStage0, compilerArg) {
  if (useStage0 || compilerArg || process.env.MSC_USE_WASM) return null;
  const nativeBin = path.join(nativeRoot, "dist", "msc_native");
  const wasmBin = path.join(nativeRoot, "dist", "msc.wasm");
  try {
    const nativeStat = fs.statSync(nativeBin);
    if (!nativeStat.isFile()) return null;
    fs.accessSync(nativeBin, fs.constants.X_OK);
    if (fs.existsSync(wasmBin)) {
      const wasmStat = fs.statSync(wasmBin);
      if (wasmStat.mtimeMs > nativeStat.mtimeMs) return null;
    }
    return nativeBin;
  } catch {
    return null;
  }
}

function compileWithNative(nativeBin, srcFile, extraFlags = []) {
  const tmpDir = path.join(nativeRoot, "dist", `.msc-test-tmp-${process.pid}-${threadId}`);
  fs.mkdirSync(tmpDir, { recursive: true });
  nativeTmpSeq += 1;
  const outFile = path.join(tmpDir, `out-${nativeTmpSeq}.wasm`);
  let emittedBytes = null;
  let exitCode = 0;
  let stderr = "";
  try {
    const res = spawnSync(nativeBin, [srcFile, "-o", outFile, ...extraFlags], {
      cwd: nativeRoot,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    });
    stderr = res.stderr || "";
    if (res.error) {
      stderr += String(res.error);
      exitCode = 1;
    } else if (res.status !== null) {
      exitCode = res.status | 0;
    } else {
      exitCode = 1;
      if (res.signal) stderr += `terminated by signal ${res.signal}`;
    }
    if (exitCode === 0 && fs.existsSync(outFile)) {
      emittedBytes = fs.readFileSync(outFile);
    }
  } finally {
    try {
      fs.rmSync(outFile, { force: true });
    } catch {}
    try {
      if (fs.existsSync(tmpDir) && fs.readdirSync(tmpDir).length === 0) fs.rmdirSync(tmpDir);
    } catch {}
  }
  return { exitCode, emittedBytes, stderr };
}

class HostExit extends Error {
  constructor(code) {
    super(`exit(${code})`);
    this.code = code;
  }
}

class ExitZeroError extends Error {
  constructor() {
    super("exit(0)");
  }
}

function compileInProcess(compilerModule, srcFile, extraFlags = []) {
  let mem = null;
  let emittedBytes = null;
  let exitCode = 0;
  const stderrChunks = [];

  const imports = createHostImports(() => mem, [srcFile, "-o", "__mem__.wasm", ...extraFlags], {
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
  return { exitCode, emittedBytes, stderr: stderrChunks.join("") };
}

function runSingleTestFile(file, compilerModule, globalMscFlags, nativeCompilerPath, fuzzConfig = null) {
  const rel = path.relative(nativeRoot, file);
  const src = fs.readFileSync(file, "utf8");
  const header = src.split(/\r?\n/, 20).join("\n");
  if (/^\s*\/\/\s*msc-native-only\b/m.test(header)) {
    return {
      rel,
      passed: 0,
      failed: 0,
      skipped: 1,
      stdoutLines: [`  SKIP ${rel} (msc-native-only)`],
      stderrLines: [],
      elapsedMs: 0,
    };
  }
  const expectErrMatch = src.match(/^\s*\/\/\s*expect-error(?::\s*(.+))?$/m);
  const expectError = expectErrMatch !== null;
  const expectErrSubstr = expectErrMatch && expectErrMatch[1] ? expectErrMatch[1].trim() : null;
  const expectTrap = /^\s*\/\/\s*expect-trap\b/m.test(src);
  const expectStderrList = [...src.matchAll(/^\s*\/\/\s*expect-stderr:\s*(.+)$/gm)].map((m) => m[1].trim());
  const flagsMatch = src.match(/^\s*\/\/\s*msc-flags:\s*(.+)$/m);
  const fileFlags = flagsMatch ? flagsMatch[1].trim().split(/\s+/).filter(Boolean) : [];
  const extraFlags = [...globalMscFlags, ...fileFlags];

  const stdoutLines = [];
  const stderrLines = [];
  let passed = 0;
  let failed = 0;
  let skipped = 0;

  const useNative =
    nativeCompilerPath !== null && (compilerModule === null || extraFlags.some((f) => MIR_VERIFY_FLAGS.has(f)));
  const t0 = performance.now();
  const { exitCode, emittedBytes, stderr } = useNative
    ? compileWithNative(nativeCompilerPath, file, extraFlags)
    : compileInProcess(compilerModule, file, extraFlags);

  if (expectError) {
    if (exitCode !== 0 || !emittedBytes) {
      if (expectErrSubstr && !stderr.includes(expectErrSubstr)) {
        failed += 1;
        stderrLines.push(
          `  FAIL ${rel}: expected diagnostic containing ${JSON.stringify(expectErrSubstr)}, got ${JSON.stringify(stderr.trim())}`,
        );
      } else {
        passed += 1;
        stdoutLines.push(`  PASS ${rel} (expect-error, ${(performance.now() - t0).toFixed(1)}ms)`);
      }
    } else {
      failed += 1;
      stderrLines.push(`  FAIL ${rel}: expected compilation error, but succeeded`);
    }
    return { rel, passed, failed, stdoutLines, stderrLines, elapsedMs: performance.now() - t0 };
  }

  if (exitCode !== 0 || !emittedBytes) {
    failed += 1;
    stderrLines.push(`  FAIL ${rel}: compile failed (exit ${exitCode}) ${stderr.trim()}`);
    return { rel, passed, failed, stdoutLines, stderrLines, elapsedMs: performance.now() - t0 };
  }

  const missingStderr = expectStderrList.find((sub) => !stderr.includes(sub));
  if (missingStderr) {
    failed += 1;
    stderrLines.push(
      `  FAIL ${rel}: expected stderr containing ${JSON.stringify(missingStderr)}, got ${JSON.stringify(stderr.trim())}`,
    );
    return { rel, passed, failed, stdoutLines, stderrLines, elapsedMs: performance.now() - t0 };
  }

  let mod;
  try {
    mod = new WebAssembly.Module(emittedBytes);
  } catch (err) {
    failed += 1;
    stderrLines.push(`  FAIL ${rel}: compile module failed: ${err.message}`);
    return { rel, passed, failed, stdoutLines, stderrLines, elapsedMs: performance.now() - t0 };
  }

  const exportedFns = WebAssembly.Module.exports(mod)
    .filter((e) => e.kind === "function")
    .map((e) => e.name);
  const testFns = exportedFns.filter((k) => k.startsWith("test_")).sort();
  const fnsToRun = testFns.length > 0 ? testFns : exportedFns.includes("main") ? ["main"] : [];

  if (fnsToRun.length === 0) {
    failed += 1;
    stderrLines.push(`  FAIL ${rel}: no exported test_*() or main() function found`);
    return { rel, passed, failed, stdoutLines, stderrLines, elapsedMs: performance.now() - t0 };
  }

  const fuzzEnabled = fuzzConfig && fuzzConfig.enabled === true;
  const fuzzIters = fuzzEnabled ? Math.max(1, fuzzConfig.iters | 0) : 1;
  const fuzzBaseSeed = fuzzEnabled ? fuzzConfig.seed | 0 : 0;

  let fileFailed = 0;
  let fileSkipped = false;
  for (let fuzzIter = 0; fuzzIter < fuzzIters; fuzzIter += 1) {
    const curSeed = fuzzBaseSeed + fuzzIter;
    const fuzzSchedule = fuzzEnabled ? { enabled: true, seed: curSeed } : null;
    const fuzzTag = fuzzEnabled ? ` [fuzz-schedule iter=${fuzzIter + 1}/${fuzzIters} seed=${curSeed}]` : "";
    let iterFailed = 0;
    for (const fn of fnsToRun) {
      let testMem = null;
      const workers = [];
      let instance;
      try {
        const sharedMem = createImportedMemory(emittedBytes, mod);
        testMem = sharedMem;
        const imports = createHostImports(() => testMem, [], {
          sharedMemory: sharedMem,
          wasmModule: mod,
          workers,
          fuzzSchedule,
          onExit(code) {
            if (code === 0) throw new ExitZeroError();
            throw new Error(`exit(${code})`);
          },
        });
        instance = new WebAssembly.Instance(mod, imports);
        testMem = sharedMem || instance.exports.memory;
      } catch (err) {
        for (const w of workers) w.terminate();
        const ffiMatch = err && typeof err.message === "string" ? NATIVE_FFI_IMPORT_RE.exec(err.message) : null;
        if (ffiMatch) {
          skipped += 1;
          fileSkipped = true;
          stdoutLines.push(`  SKIP ${rel} (native FFI import "${ffiMatch[1]}" unavailable in WASM)`);
          break;
        }
        failed += 1;
        fileFailed += 1;
        iterFailed += 1;
        stderrLines.push(`  FAIL ${rel} :: ${fn}()${fuzzTag} instantiate failed: ${err.message}`);
        continue;
      }

      try {
        const rc = instance.exports[fn]() | 0;
        if (expectTrap) {
          failed += 1;
          fileFailed += 1;
          iterFailed += 1;
          stderrLines.push(`  FAIL ${rel} :: ${fn}()${fuzzTag} expected trap, but returned ${rc}`);
        } else if (rc === 0) {
          passed += 1;
        } else {
          failed += 1;
          fileFailed += 1;
          iterFailed += 1;
          stderrLines.push(`  FAIL ${rel} :: ${fn}()${fuzzTag} returned ${rc}`);
        }
      } catch (err) {
        if (err instanceof ExitZeroError) {
          if (expectTrap) {
            failed += 1;
            fileFailed += 1;
            iterFailed += 1;
            stderrLines.push(`  FAIL ${rel} :: ${fn}()${fuzzTag} expected trap, but exited with 0`);
          } else {
            passed += 1;
          }
        } else if (expectTrap && err instanceof WebAssembly.RuntimeError) {
          passed += 1;
        } else {
          failed += 1;
          fileFailed += 1;
          iterFailed += 1;
          stderrLines.push(`  FAIL ${rel} :: ${fn}()${fuzzTag} threw: ${err.message}`);
        }
      } finally {
        for (const w of workers) w.terminate();
      }
    }
    if (iterFailed > 0 || fileSkipped) break;
  }
  const elapsedMs = performance.now() - t0;
  if (fileFailed === 0 && !fileSkipped) {
    stdoutLines.push(
      `  PASS ${rel} (${fnsToRun.length} case${fnsToRun.length === 1 ? "" : "s"}, ${elapsedMs.toFixed(1)}ms)`,
    );
  }
  return { rel, passed, failed, skipped, stdoutLines, stderrLines, elapsedMs };
}

if (!isMainThread) {
  const { compilerModule, globalMscFlags, nativeCompilerPath, fuzzConfig } = workerData;
  parentPort.on("message", (msg) => {
    if (!msg || !msg.file) return;
    try {
      const res = runSingleTestFile(msg.file, compilerModule, globalMscFlags, nativeCompilerPath, fuzzConfig);
      parentPort.postMessage(res);
    } catch (err) {
      const rel = path.relative(nativeRoot, msg.file);
      parentPort.postMessage({
        rel,
        passed: 0,
        failed: 1,
        stdoutLines: [],
        stderrLines: [`  FAIL ${rel}: worker error: ${err?.stack || err}`],
        elapsedMs: 0,
      });
    }
  });
} else {
  const args = process.argv.slice(2);
  const useStage0 = args.includes("--stage0");
  const compilerArg = args.find((a) => a.startsWith("--compiler="));
  const jobsArg = args.find((a) => a.startsWith("--jobs="));
  const fuzzFlag = args.includes("--fuzz-schedule");
  const fuzzItersArg = args.find((a) => a.startsWith("--fuzz-iters="));
  const fuzzSeedArg = args.find((a) => a.startsWith("--fuzz-seed="));
  const globalMscFlags = args.filter((a) => a.startsWith("--msc-flag=")).map((a) => a.slice("--msc-flag=".length));
  const targets = args.filter((a) => !a.startsWith("--"));

  let fuzzIters = fuzzFlag ? 4 : 1;
  if (fuzzItersArg) {
    const parsedIters = Number(fuzzItersArg.slice("--fuzz-iters=".length));
    if (!Number.isInteger(parsedIters) || parsedIters < 1) {
      console.error(`Invalid --fuzz-iters value: ${fuzzItersArg}`);
      process.exit(1);
    }
    fuzzIters = parsedIters;
  }
  let fuzzSeed = 1337;
  if (fuzzSeedArg) {
    const parsedSeed = Number(fuzzSeedArg.slice("--fuzz-seed=".length));
    if (!Number.isInteger(parsedSeed)) {
      console.error(`Invalid --fuzz-seed value: ${fuzzSeedArg}`);
      process.exit(1);
    }
    fuzzSeed = parsedSeed | 0;
  }
  const fuzzConfig = fuzzFlag || fuzzItersArg ? { enabled: true, iters: fuzzIters, seed: fuzzSeed } : null;

  const defaultJobs = Math.max(1, Math.min(os.cpus().length, 8));
  let jobs = defaultJobs;
  if (jobsArg) {
    const rawJobs = jobsArg.slice("--jobs=".length);
    const parsedJobs = Number(rawJobs);
    if (!Number.isInteger(parsedJobs) || parsedJobs < 1) {
      console.error(`Invalid --jobs value: ${rawJobs}`);
      process.exit(1);
    }
    jobs = parsedJobs;
  }

  const nativeCompilerPath = resolveFreshNativeCompiler(useStage0, compilerArg);
  const globalUsesMirVerify = globalMscFlags.some((f) => MIR_VERIFY_FLAGS.has(f));
  const compilerWasmPath = compilerArg
    ? path.resolve(nativeRoot, compilerArg.slice("--compiler=".length))
    : path.join(nativeRoot, "dist", useStage0 ? "bootstrap.wasm" : "msc.wasm");

  let compilerModule = null;
  if (!(nativeCompilerPath !== null && globalUsesMirVerify)) {
    if (!fs.existsSync(compilerWasmPath)) {
      console.error(`Missing ${compilerWasmPath}. Run 'pnpm run bootstrap' first.`);
      process.exit(1);
    }
    compilerModule = await WebAssembly.compile(fs.readFileSync(compilerWasmPath));
  }

  function discoverTests(entryPaths) {
    const files = [];
    const walk = (p) => {
      const stat = fs.statSync(p);
      if (stat.isDirectory()) {
        for (const e of fs.readdirSync(p, { withFileTypes: true })) walk(path.join(p, e.name));
      } else if (p.endsWith(".test.ms")) {
        files.push(p);
      }
    };
    for (const t of entryPaths) walk(path.resolve(nativeRoot, t));
    return files.sort();
  }

  function defaultTargets() {
    const roots = [];
    if (fs.existsSync(path.join(nativeRoot, "tools", "bootstrap", "tests"))) roots.push("tools/bootstrap/tests");
    const pkgsDir = path.join(nativeRoot, "packages");
    if (fs.existsSync(pkgsDir)) {
      for (const e of fs.readdirSync(pkgsDir, { withFileTypes: true })) {
        if (e.isDirectory() && fs.existsSync(path.join(pkgsDir, e.name, "tests"))) {
          roots.push(path.join("packages", e.name, "tests"));
        }
      }
    }
    if (fs.existsSync(path.join(nativeRoot, "testsuite"))) roots.push("testsuite");
    return roots;
  }

  const tStart = performance.now();
  const testFiles = discoverTests(targets.length > 0 ? targets : defaultTargets());
  let passedCases = 0;
  let failedCases = 0;
  let skippedCases = 0;

  const printResult = (res) => {
    passedCases += res.passed;
    failedCases += res.failed;
    skippedCases += res.skipped || 0;
    for (const line of res.stdoutLines) console.log(line);
    for (const line of res.stderrLines) console.error(line);
  };

  const effectiveJobs = Math.min(jobs, Math.max(1, testFiles.length));
  if (effectiveJobs <= 1) {
    for (const file of testFiles) {
      printResult(runSingleTestFile(file, compilerModule, globalMscFlags, nativeCompilerPath, fuzzConfig));
    }
  } else {
    const selfUrl = new URL(import.meta.url);
    const pool = [];
    let nextIdx = 0;
    let remaining = testFiles.length;

    try {
      await new Promise((resolve, reject) => {
        let settled = false;
        const failAll = (err) => {
          if (settled) return;
          settled = true;
          reject(err);
        };
        const dispatch = (worker) => {
          if (settled) return;
          if (nextIdx >= testFiles.length) return;
          const file = testFiles[nextIdx];
          nextIdx += 1;
          worker.postMessage({ file });
        };

        for (let i = 0; i < effectiveJobs; i += 1) {
          const worker = new Worker(selfUrl, {
            workerData: { compilerModule, globalMscFlags, nativeCompilerPath, fuzzConfig },
          });
          pool.push(worker);
          worker.on("message", (res) => {
            printResult(res);
            remaining -= 1;
            if (remaining === 0) {
              if (!settled) {
                settled = true;
                resolve();
              }
            } else {
              dispatch(worker);
            }
          });
          worker.on("error", failAll);
          worker.on("exit", (code) => {
            if (!settled && remaining > 0 && code !== 0) {
              failAll(new Error(`Test worker exited unexpectedly with code ${code}`));
            }
          });
          dispatch(worker);
        }
      });
    } finally {
      for (const w of pool) {
        w.unref();
      }
      let timer = null;
      try {
        await Promise.race([
          Promise.allSettled(pool.map((w) => w.terminate())),
          new Promise((resolve) => {
            timer = setTimeout(resolve, 2000);
            timer.unref();
          }),
        ]);
      } finally {
        if (timer !== null) clearTimeout(timer);
      }
    }
  }

  const totalMs = (performance.now() - tStart).toFixed(1);
  const skipSuffix = skippedCases > 0 ? `, ${skippedCases} skipped` : "";
  const summary = `\n[${useStage0 ? "stage0" : "msc"}] ${passedCases} passed, ${failedCases} failed${skipSuffix} across ${testFiles.length} file(s) in ${totalMs}ms (jobs=${effectiveJobs})\n`;
  const exitCode = failedCases > 0 ? 1 : 0;
  await Promise.all([
    new Promise((resolve) => process.stdout.write(summary, resolve)),
    new Promise((resolve) => process.stderr.write("", resolve)),
  ]);
  process.exit(exitCode);
}
