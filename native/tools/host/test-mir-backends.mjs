#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Phase 3 Round 2 parallel backend verification runner:
// Runs tests through BOTH `--mir` (WASM-MIR) AND `--mir --emit=c23` (C23-MIR + clang -std=c23 -O2 -DMS_TEST_MAIN)
// across worker_threads, verifying 0-exit parity on every test.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import { createHostImports, createImportedMemory, nativeRoot } from "./run-wasm.mjs";

class HostExit extends Error {
  constructor(code) {
    super(`exit(${code})`);
    this.code = code;
  }
}

function compileMir(compilerModule, srcFile, emitMode, extraFlags) {
  let mem = null;
  let emittedBytes = null;
  let exitCode = 0;
  const stderrChunks = [];
  const outName = emitMode === "c23" ? "__mem__.c" : "__mem__.wasm";
  const cliArgs = [srcFile, "--mir", ...(emitMode === "c23" ? ["--emit=c23"] : []), "-o", outName, ...extraFlags];
  const imports = createHostImports(() => mem, cliArgs, {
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

function runWasmTestBytes(wasmBytes) {
  const mod = new WebAssembly.Module(wasmBytes);
  const sharedMem = createImportedMemory(wasmBytes, mod);
  let mem = sharedMem;
  const workers = [];
  let exitCode = 0;
  const imports = createHostImports(() => mem, [], {
    sharedMemory: sharedMem,
    wasmModule: mod,
    workers,
    onPrint() {},
    onEprint() {},
    onWriteFile() {
      return 0;
    },
    onExit(code) {
      throw new HostExit(code);
    },
  });
  try {
    const inst = new WebAssembly.Instance(mod, imports);
    mem = inst.exports.memory || sharedMem;
    const testExports = Object.keys(inst.exports).filter(
      (k) => k.startsWith("test_") && typeof inst.exports[k] === "function" && inst.exports[k].length === 0,
    );
    if (testExports.length > 0) {
      for (const name of testExports) {
        try {
          const r = inst.exports[name]();
          if (r !== undefined && (r | 0) !== 0) {
            return { ok: false, error: `${name}() returned ${r}` };
          }
        } catch (e) {
          if (e instanceof HostExit && e.code === 0) continue;
          return { ok: false, error: `${name}() threw ${e}` };
        }
      }
      return { ok: true, count: testExports.length };
    }
    if (typeof inst.exports.main === "function" && inst.exports.main.length === 0) {
      try {
        exitCode = inst.exports.main() | 0;
      } catch (e) {
        if (e instanceof HostExit) exitCode = e.code;
        else return { ok: false, error: `main() threw ${e}` };
      }
      return exitCode === 0 ? { ok: true, count: 1 } : { ok: false, error: `main() returned ${exitCode}` };
    }
    return { ok: true, count: 1 };
  } finally {
    for (const w of workers) w.terminate();
  }
}

function runProcess(cmd, spawnArgs, timeoutMs = 30000) {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let done = false;
    let timer = null;
    const finish = (res) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      resolve(res);
    };
    const child = spawn(cmd, spawnArgs, { cwd: nativeRoot, stdio: ["ignore", "pipe", "pipe"] });
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (c) => {
      stdout += c;
    });
    child.stderr?.on("data", (c) => {
      stderr += c;
    });
    timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish({ status: -1, stdout, stderr: stderr + "\nTIMEOUT" });
    }, timeoutMs);
    timer.unref?.();
    child.on("error", (err) => finish({ status: -1, stdout, stderr: String(err) }));
    child.on("close", (status) => finish({ status, stdout, stderr }));
  });
}

async function runMirBackendFile(idx, file, compilerModule, globalMscFlags, tmpDir) {
  const rel = path.relative(nativeRoot, file);
  const src = fs.readFileSync(file, "utf8");
  if (
    /^\s*\/\/\s*expect-error\b/m.test(src) ||
    /^\s*\/\/\s*expect-trap\b/m.test(src) ||
    /^\s*\/\/\s*expect-stderr:/m.test(src)
  ) {
    return { skipped: 1, wasmPass: 0, c23Pass: 0, failure: null };
  }
  const flagsMatch = src.match(/^\s*\/\/\s*msc-flags:\s*(.+)$/m);
  const fileFlags = flagsMatch
    ? flagsMatch[1]
        .trim()
        .split(/\s+/)
        .filter((f) => f && !f.startsWith("--emit=") && f !== "--mir")
    : [];
  const extraFlags = [...globalMscFlags, ...fileFlags];

  let wasmPass = 0;
  // 1. WASM-MIR
  const wr = compileMir(compilerModule, file, "wasm", extraFlags);
  if (wr.exitCode !== 0 || !wr.emittedBytes) {
    return {
      skipped: 0,
      wasmPass: 0,
      c23Pass: 0,
      failure: `FAIL [wasm-mir emit] ${rel} (exit=${wr.exitCode})\n${wr.stderr.trim()}`,
    };
  }
  try {
    const rr = runWasmTestBytes(wr.emittedBytes);
    if (!rr.ok) {
      return { skipped: 0, wasmPass: 0, c23Pass: 0, failure: `FAIL [wasm-mir run] ${rel}: ${rr.error}` };
    }
    wasmPass = 1;
  } catch (e) {
    return { skipped: 0, wasmPass: 0, c23Pass: 0, failure: `FAIL [wasm-mir validate] ${rel}: ${e}` };
  }

  // 2. C23-MIR
  const cr = compileMir(compilerModule, file, "c23", extraFlags);
  if (cr.exitCode !== 0 || !cr.emittedBytes) {
    return {
      skipped: 0,
      wasmPass,
      c23Pass: 0,
      failure: `FAIL [c23-mir emit] ${rel} (exit=${cr.exitCode})\n${cr.stderr.trim()}`,
    };
  }
  const base = `${idx}_${path.basename(file, ".test.ms").replace(/[^A-Za-z0-9_]/g, "_")}`;
  const cPath = path.join(tmpDir, `${base}.c`);
  const binPath = path.join(tmpDir, base);
  fs.writeFileSync(cPath, cr.emittedBytes);
  const cc = await runProcess("clang", ["-std=c23", "-O2", "-DMS_TEST_MAIN", cPath, "-o", binPath, "-lm"]);
  if (cc.status !== 0) {
    return {
      skipped: 0,
      wasmPass,
      c23Pass: 0,
      failure: `FAIL [c23-mir clang] ${rel}\n${(cc.stderr || cc.stdout).trim()}`,
    };
  }
  const run = await runProcess(binPath, [], 15000);
  if (run.status !== 0) {
    return {
      skipped: 0,
      wasmPass,
      c23Pass: 0,
      failure: `FAIL [c23-mir run] ${rel} (exit=${run.status})\n${(run.stderr || run.stdout).trim()}`,
    };
  }
  return { skipped: 0, wasmPass, c23Pass: 1, failure: null };
}

if (!isMainThread) {
  const { compilerModule, globalMscFlags, tmpDir } = workerData;
  parentPort.on("message", async (msg) => {
    if (!msg || !msg.file) return;
    try {
      const res = await runMirBackendFile(msg.idx, msg.file, compilerModule, globalMscFlags, tmpDir);
      parentPort.postMessage(res);
    } catch (err) {
      const rel = path.relative(nativeRoot, msg.file);
      parentPort.postMessage({
        skipped: 0,
        wasmPass: 0,
        c23Pass: 0,
        failure: `FAIL [worker] ${rel}: ${err?.stack || err}`,
      });
    }
  });
} else {
  const args = process.argv.slice(2);
  const compilerArg = args.find((a) => a.startsWith("--compiler="));
  const jobsArg = args.find((a) => a.startsWith("--jobs="));
  const globalMscFlags = args.filter((a) => a.startsWith("--msc-flag=")).map((a) => a.slice("--msc-flag=".length));
  const targets = args.filter((a) => !a.startsWith("--"));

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

  const compilerWasmPath = compilerArg
    ? path.resolve(nativeRoot, compilerArg.slice("--compiler=".length))
    : path.join(nativeRoot, "dist", "msc.wasm");

  if (!fs.existsSync(compilerWasmPath)) {
    console.error(`Missing compiler WASM: ${compilerWasmPath}`);
    process.exit(1);
  }

  const compilerModule = await WebAssembly.compile(fs.readFileSync(compilerWasmPath));
  const tmpDir = path.join(nativeRoot, "dist", `.mir-backends-tmp-${process.pid}`);
  fs.mkdirSync(tmpDir, { recursive: true });
  const cleanupTmp = () => {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  };
  process.on("SIGINT", () => {
    cleanupTmp();
    process.exit(130);
  });
  process.on("SIGTERM", () => {
    cleanupTmp();
    process.exit(143);
  });

  function defaultTargets() {
    const candidates = [
      "testsuite/modelscript/operators",
      "testsuite/modelscript/control-flow",
      "testsuite/modelscript/functions",
      "testsuite/modelscript/pointers",
      "testsuite/modelscript/simd",
      "tools/bootstrap/tests",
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
      } else if (p.endsWith(".test.ms")) {
        files.push(p);
      }
    };
    for (const t of entryPaths) walk(path.resolve(nativeRoot, t));
    return files.sort();
  }

  const files = discoverTests(targets.length > 0 ? targets : defaultTargets());
  const failures = [];
  let wasmPass = 0;
  let c23Pass = 0;
  let skipped = 0;
  const t0 = performance.now();

  const applyResult = (res) => {
    skipped += res.skipped;
    wasmPass += res.wasmPass;
    c23Pass += res.c23Pass;
    if (res.failure) failures.push(res.failure);
  };

  const effectiveJobs = Math.min(jobs, Math.max(1, files.length));
  try {
    if (effectiveJobs <= 1) {
      for (let i = 0; i < files.length; i += 1) {
        applyResult(await runMirBackendFile(i, files[i], compilerModule, globalMscFlags, tmpDir));
      }
    } else {
      const selfUrl = new URL(import.meta.url);
      const pool = [];
      let nextIdx = 0;
      let remaining = files.length;
      try {
        await new Promise((resolve, reject) => {
          let settled = false;
          const failAll = (err) => {
            if (settled) return;
            settled = true;
            reject(err);
          };
          const dispatch = (worker) => {
            if (settled || nextIdx >= files.length) return;
            const idx = nextIdx;
            nextIdx += 1;
            worker.postMessage({ idx, file: files[idx] });
          };
          for (let i = 0; i < effectiveJobs; i += 1) {
            const worker = new Worker(selfUrl, {
              workerData: { compilerModule, globalMscFlags, tmpDir },
            });
            pool.push(worker);
            worker.on("message", (res) => {
              applyResult(res);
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
                failAll(new Error(`MIR backend worker exited unexpectedly with code ${code}`));
              }
            });
            dispatch(worker);
          }
        });
      } finally {
        await Promise.all(pool.map((w) => w.terminate()));
      }
    }
  } finally {
    cleanupTmp();
  }

  const elapsed = ((performance.now() - t0) / 1000).toFixed(1);
  for (const f of failures) console.error(f);
  console.log(
    `MIR backends: wasm-mir=${wasmPass}, c23-mir=${c23Pass}, skipped=${skipped}, failed=${failures.length} (${files.length} files, ${elapsed}s, jobs=${effectiveJobs})`,
  );
  process.exit(failures.length > 0 ? 1 : 0);
}
