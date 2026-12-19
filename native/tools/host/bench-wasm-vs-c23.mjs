#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Compiles testsuite/modelscript/bench/perf-suite.ms to both WASM and Native C23 (-O3 -march=native),
// runs both backends, asserts exit code 0 and exact checksum parity, and prints a Markdown table.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createHostImports, nativeRoot } from "./run-wasm.mjs";

const args = process.argv.slice(2);
const compilerArg = args.find((a) => a.startsWith("--compiler="));

const compilerWasmPath = compilerArg
  ? path.resolve(nativeRoot, compilerArg.slice("--compiler=".length))
  : path.join(nativeRoot, "dist", "msc.wasm");

if (!fs.existsSync(compilerWasmPath)) {
  console.error(`Missing compiler WASM: ${compilerWasmPath}`);
  process.exit(1);
}

const benchSrcPath = path.join(nativeRoot, "testsuite", "modelscript", "bench", "perf-suite.ms");
if (!fs.existsSync(benchSrcPath)) {
  console.error(`Missing benchmark suite: ${benchSrcPath}`);
  process.exit(1);
}

const tmpDir = path.join(nativeRoot, "dist", ".bench-tmp");
const wasmOutPath = path.join(tmpDir, "perf.wasm");
const cOutPath = path.join(tmpDir, "perf.c");
const binOutPath = path.join(tmpDir, "perf_c23");

class HostExit extends Error {
  constructor(code) {
    super(`exit(${code})`);
    this.code = code;
  }
}

function compileWithMsc(compilerModule, cliArgs) {
  let mem = null;
  let emittedBytes = null;
  let exitCode = 0;
  const stderrChunks = [];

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

function parseBenchLines(stdout) {
  const results = new Map();
  const order = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    const m = line.match(/^BENCH\s+(\S+)\s+(\d+)\s+(\d+)\s+(\S+)$/);
    if (!m) continue;
    const [, name, itersStr, nsStr, checksum] = m;
    results.set(name, {
      name,
      iters: BigInt(itersStr),
      totalNs: BigInt(nsStr),
      checksum,
    });
    order.push(name);
  }
  return { results, order };
}

function formatMs(nsBigInt) {
  return (Number(nsBigInt) / 1e6).toFixed(3);
}

function formatSpeedup(wasmNs, c23Ns) {
  const w = Number(wasmNs);
  const c = Number(c23Ns);
  if (c <= 0) return w > 0 ? "inf" : "1.00x";
  return `${(w / c).toFixed(2)}x`;
}

async function main() {
  fs.mkdirSync(tmpDir, { recursive: true });
  const compilerModule = await WebAssembly.compile(fs.readFileSync(compilerWasmPath));

  // 1. Compile & run WASM
  let wasmOk = false;
  let wasmParsed = { results: new Map(), order: [] };
  const wasmEmit = compileWithMsc(compilerModule, [benchSrcPath, "-o", "__mem__.wasm"]);
  if (wasmEmit.exitCode !== 0 || !wasmEmit.emittedBytes) {
    console.error(`FAIL [wasm-emit] (exit=${wasmEmit.exitCode})\n${wasmEmit.stderr.trim()}`);
  } else {
    fs.writeFileSync(wasmOutPath, wasmEmit.emittedBytes);
    const wasmRun = spawnSync(process.execPath, [path.join(nativeRoot, "tools", "host", "run-wasm.mjs"), wasmOutPath], {
      cwd: nativeRoot,
      encoding: "utf8",
      timeout: 120000,
    });
    if (wasmRun.status !== 0) {
      console.error(
        `FAIL [wasm-run] (status=${wasmRun.status}, signal=${wasmRun.signal})\n${(wasmRun.stderr || wasmRun.stdout || "").trim()}`,
      );
    } else {
      wasmParsed = parseBenchLines(wasmRun.stdout || "");
      wasmOk = wasmParsed.order.length > 0;
      if (!wasmOk) {
        console.error(`FAIL [wasm-parse] No BENCH lines found in stdout:\n${wasmRun.stdout}`);
      }
    }
  }

  // 2. Compile & run Native C23 (-O3 -march=native)
  let c23Ok = false;
  let c23Parsed = { results: new Map(), order: [] };
  const c23Emit = compileWithMsc(compilerModule, [benchSrcPath, "--emit=c23", "-o", "__mem__.c"]);
  if (c23Emit.exitCode !== 0 || !c23Emit.emittedBytes) {
    console.error(`FAIL [c23-emit] (exit=${c23Emit.exitCode})\n${c23Emit.stderr.trim()}`);
  } else {
    fs.writeFileSync(cOutPath, c23Emit.emittedBytes);
    const cc = spawnSync(
      "clang",
      ["-std=c23", "-O3", "-march=native", "-pthread", "-DMS_TEST_MAIN", cOutPath, "-lm", "-o", binOutPath],
      { cwd: nativeRoot, encoding: "utf8", timeout: 120000 },
    );
    if (cc.status !== 0) {
      console.error(`FAIL [c23-clang] (status=${cc.status})\n${(cc.stderr || cc.stdout || "").trim()}`);
    } else {
      const c23Run = spawnSync(binOutPath, [], { cwd: nativeRoot, encoding: "utf8", timeout: 120000 });
      if (c23Run.status !== 0) {
        console.error(
          `FAIL [c23-run] (status=${c23Run.status}, signal=${c23Run.signal})\n${(c23Run.stderr || c23Run.stdout || "").trim()}`,
        );
      } else {
        c23Parsed = parseBenchLines(c23Run.stdout || "");
        c23Ok = c23Parsed.order.length > 0;
        if (!c23Ok) {
          console.error(`FAIL [c23-parse] No BENCH lines found in stdout:\n${c23Run.stdout}`);
        }
      }
    }
  }

  // 3. Report table & assert checksum parity
  const allNames = [];
  for (const n of wasmParsed.order) if (!allNames.includes(n)) allNames.push(n);
  for (const n of c23Parsed.order) if (!allNames.includes(n)) allNames.push(n);

  let parityErrors = 0;
  if (allNames.length > 0) {
    console.log("");
    console.log("| Benchmark | WASM (ms) | Native C23 -O3 (ms) | Speedup | Checksum |");
    console.log("| --- | ---: | ---: | ---: | ---: |");
    for (const name of allNames) {
      const w = wasmParsed.results.get(name);
      const c = c23Parsed.results.get(name);
      const wMs = w ? formatMs(w.totalNs) : "N/A";
      const cMs = c ? formatMs(c.totalNs) : "N/A";
      const speedup = w && c ? formatSpeedup(w.totalNs, c.totalNs) : "N/A";
      let checksumCell = "MISSING";
      if (w && c) {
        if (w.checksum === c.checksum) {
          checksumCell = w.checksum;
        } else {
          checksumCell = `MISMATCH (wasm=${w.checksum}, c23=${c.checksum})`;
          parityErrors++;
        }
      } else if (w) {
        checksumCell = `${w.checksum} (wasm only)`;
      } else if (c) {
        checksumCell = `${c.checksum} (c23 only)`;
      }
      console.log(`| ${name} | ${wMs} | ${cMs} | ${speedup} | ${checksumCell} |`);
    }
    console.log("");
  }

  if (!wasmOk || !c23Ok || parityErrors > 0 || wasmParsed.order.length !== c23Parsed.order.length) {
    console.error(
      `Benchmark failed: wasmOk=${wasmOk}, c23Ok=${c23Ok}, wasmCount=${wasmParsed.order.length}, c23Count=${c23Parsed.order.length}, parityErrors=${parityErrors}`,
    );
    process.exitCode = 1;
  } else {
    console.log(`All ${allNames.length} benchmarks passed with exact WASM == C23 checksum parity.`);
  }
}

try {
  await main();
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
