#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Compares direct native x86-64 ELF64 (`x64-mir`, 128-bit & 256-bit AVX2) against
// `c23-mir` compiled with `gcc -O2` and `gcc -O0` (falls back to `clang` if needed).
// Measures compile latency (ms), binary size (bytes), median execution time (ms, 3 runs),
// speedup ratios vs C23 -O2 and -O0, and asserts exact 32-bit stdout checksum parity.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createHostImports, nativeRoot } from "./run-wasm.mjs";

const args = process.argv.slice(2);
const compilerArg = args.find((a) => a.startsWith("--compiler="));
const compilerWasmPath = compilerArg
  ? path.resolve(nativeRoot, compilerArg.slice("--compiler=".length))
  : process.env.MSC_WASM
    ? path.resolve(nativeRoot, process.env.MSC_WASM)
    : path.join(nativeRoot, "dist", "msc.wasm");

if (!fs.existsSync(compilerWasmPath)) {
  console.error(`Missing compiler WASM: ${compilerWasmPath}`);
  process.exit(1);
}

function detectCc() {
  for (const cand of ["gcc", "clang"]) {
    const r = spawnSync("which", [cand], { encoding: "utf8" });
    if (r.status === 0) return cand;
  }
  return null;
}

const ccName = detectCc();
if (!ccName) {
  console.error("Neither gcc nor clang found in PATH.");
  process.exit(1);
}

const tmpDir = path.join(nativeRoot, "dist", `.bench-x64-tmp-${process.pid}`);
const cleanup = () => {
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {}
};
process.on("SIGINT", () => {
  cleanup();
  process.exit(130);
});
process.on("SIGTERM", () => {
  cleanup();
  process.exit(143);
});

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
  const t0 = performance.now();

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
  const ms = performance.now() - t0;
  return { exitCode, emittedBytes, stderr: stderrChunks.join(""), ms };
}

// Common freestanding hex checksum printer using WASI `fd_write` (implemented directly
// via Linux `SYS_WRITE` in x64-mir and `ms_wasi_fd_write` in c23-mir).
const CHECKSUM_PRELUDE = `
import { alloc } from "@modelscript/std/mem/arena";
@external("wasi_snapshot_preview1", "fd_write")
declare function fd_write(fd: i32, iovs: i32, iovsLen: i32, nwritten: i32): i32;

function printChecksum(chk: u32): void {
  unsafe {
    let buf = alloc(16) as u8*;
    let iov = alloc(8) as i32*;
    let nw = alloc(4) as i32*;
    buf[0] = 67 as u8; // 'C'
    buf[1] = 72 as u8; // 'H'
    buf[2] = 75 as u8; // 'K'
    buf[3] = 32 as u8; // ' '
    let shift = 28;
    for (let i = 0; i < 8; i += 1) {
      let nib = ((chk >> (shift as u32)) & (15 as u32)) as i32;
      buf[4 + i] = (if nib < 10 then (48 + nib) else (87 + nib)) as u8;
      shift -= 4;
    }
    buf[12] = 10 as u8; // '\\n'
    iov[0] = (buf as usize) as i32;
    iov[1] = 13;
    let _rc = fd_write(1, (iov as usize) as i32, 1, (nw as usize) as i32);
  }
}
`;

// Wait: ModelScript uses ternary `a if cond else b` (not `if cond then a else b`).
const PRELUDE = CHECKSUM_PRELUDE.replace(
  "(if nib < 10 then (48 + nib) else (87 + nib))",
  "((48 + nib) if nib < 10 else (87 + nib))",
);

const benchmarks = [
  {
    name: "fib36",
    category: "scalar",
    src: `${PRELUDE}
function fib(n: i32): i32 {
  if (n <= 1) return n;
  return fib(n - 1) + fib(n - 2);
}

export function main(): i32 {
  let r = fib(36);
  printChecksum(r as u32);
  return 0;
}
`,
  },
  {
    name: "sieve_200k",
    category: "scalar",
    src: `${PRELUDE}
function runSieve(limit: i32, flags: u8*): u32 {
  unsafe {
    for (let i = 0; i <= limit; i += 1) {
      flags[i] = 1 as u8;
    }
    flags[0] = 0 as u8;
    flags[1] = 0 as u8;
    let p = 2;
    while (p * p <= limit) {
      if (flags[p] != (0 as u8)) {
        let m = p * p;
        while (m <= limit) {
          flags[m] = 0 as u8;
          m += p;
        }
      }
      p += 1;
    }
    let count: u32 = 0 as u32;
    let h: u32 = 2166136261 as u32;
    for (let i = 2; i <= limit; i += 1) {
      if (flags[i] != (0 as u8)) {
        count = count + (1 as u32);
        h = (h ^ (i as u32)) * (16777619 as u32);
      }
    }
    return count ^ h;
  }
}

export function main(): i32 {
  let limit = 200000;
  let acc: u32 = 0 as u32;
  unsafe {
    let flags = alloc((limit + 1) as usize) as u8*;
    for (let r = 0; r < 10; r += 1) {
      acc = acc ^ runSieve(limit, flags);
      acc = (acc << (1 as u32)) | (acc >> (31 as u32));
    }
  }
  printChecksum(acc);
  return 0;
}
`,
  },
  {
    name: "imatmul_96",
    category: "scalar",
    src: `${PRELUDE}
function imatmul(a: i32*, b: i32*, c: i32*, n: i32): void {
  unsafe {
    for (let i = 0; i < n; i += 1) {
      let rowA = i * n;
      for (let j = 0; j < n; j += 1) {
        let sum = 0;
        for (let k = 0; k < n; k += 1) {
          sum = sum + a[rowA + k] * b[k * n + j];
        }
        c[rowA + j] = sum;
      }
    }
  }
}

export function main(): i32 {
  let n = 96;
  let total = n * n;
  let h: u32 = 0 as u32;
  unsafe {
    let a = alloc((total as usize) * 4) as i32*;
    let b = alloc((total as usize) * 4) as i32*;
    let c = alloc((total as usize) * 4) as i32*;
    for (let i = 0; i < total; i += 1) {
      a[i] = ((i * 7 + 3) % 31) - 15;
      b[i] = ((i * 11 + 5) % 29) - 14;
      c[i] = 0;
    }
    for (let it = 0; it < 20; it += 1) {
      a[it] = a[it] + 1;
      imatmul(a, b, c, n);
      h = h ^ (c[it * 3 + 7] as u32);
    }
    for (let i = 0; i < total; i += 1) {
      h = (h * (31 as u32)) + (c[i] as u32);
    }
  }
  printChecksum(h);
  return 0;
}
`,
  },
  {
    name: "saxpy_f32",
    category: "simd",
    src: `${PRELUDE}
function saxpyF32(x: f32*, y: f32*, a: f32, n: i32): void {
  for (let i = 0; i < n; i += 1) {
    unsafe { y[i] = a * x[i] + y[i]; }
  }
}

export function main(): i32 {
  let n = 4096;
  let iters = 4000;
  let h: u32 = 0 as u32;
  unsafe {
    let x = alloc((n as usize) * 4) as f32*;
    let y = alloc((n as usize) * 4) as f32*;
    for (let i = 0; i < n; i += 1) {
      x[i] = ((i % 7) - 3) as f32;
      y[i] = ((i % 5) - 2) as f32;
    }
    for (let it = 0; it < iters; it += 1) {
      saxpyF32(x, y, 0.25 as f32, n);
    }
    for (let i = 0; i < n; i += 1) {
      let v = y[i] as i32;
      h = (h * (131 as u32)) ^ (v as u32);
    }
  }
  printChecksum(h);
  return 0;
}
`,
  },
  {
    name: "dot_f64",
    category: "simd",
    mscFlags: ["--fast-math"],
    src: `${PRELUDE}
function dotF64(x: f64*, y: f64*, n: i32): f64 {
  let acc: f64 = 0.0;
  for (let i = 0; i < n; i += 1) {
    unsafe { acc = acc + x[i] * y[i]; }
  }
  return acc;
}

export function main(): i32 {
  let n = 4096;
  let iters = 4000;
  let total: f64 = 0.0;
  unsafe {
    let x = alloc((n as usize) * 8) as f64*;
    let y = alloc((n as usize) * 8) as f64*;
    for (let i = 0; i < n; i += 1) {
      x[i] = ((i % 7) - 3) as f64;
      y[i] = ((i % 5) - 2) as f64;
    }
    for (let it = 0; it < iters; it += 1) {
      x[it & 4095] = ((it % 3) + 1) as f64;
      total = total + dotF64(x, y, n);
    }
  }
  let iv = total as i64;
  printChecksum((iv ^ (iv >> 32)) as u32);
  return 0;
}
`,
  },
  {
    name: "add_i32",
    category: "simd",
    src: `${PRELUDE}
function addI32(a: i32*, b: i32*, out: i32*, n: i32): void {
  for (let i = 0; i < n; i += 1) {
    unsafe { out[i] = a[i] + b[i]; }
  }
}

export function main(): i32 {
  let n = 4096;
  let iters = 6000;
  let h: u32 = 0 as u32;
  unsafe {
    let a = alloc((n as usize) * 4) as i32*;
    let b = alloc((n as usize) * 4) as i32*;
    let out = alloc((n as usize) * 4) as i32*;
    for (let i = 0; i < n; i += 1) {
      a[i] = i * 3 + 1;
      b[i] = i * 5 - 7;
      out[i] = 0;
    }
    for (let it = 0; it < iters; it += 1) {
      a[it & 4095] = a[it & 4095] + 1;
      addI32(a, b, out, n);
      h = h + (out[it & 4095] as u32);
    }
    for (let i = 0; i < n; i += 1) {
      h = (h * (33 as u32)) ^ (out[i] as u32);
    }
  }
  printChecksum(h);
  return 0;
}
`,
  },
];

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

function runTimed(binPath, runs = 3) {
  // Warmup run + capture checksum
  const w = spawnSync(binPath, [], { encoding: "utf8", timeout: 60000 });
  if (w.status !== 0) {
    return { ok: false, error: `exit=${w.status} signal=${w.signal} stderr=${(w.stderr || "").trim()}` };
  }
  const match = (w.stdout || "").match(/CHK\s+([0-9a-fA-F]{8})/);
  if (!match) {
    return { ok: false, error: `missing CHK line in stdout=${JSON.stringify(w.stdout)}` };
  }
  const checksum = match[1].toLowerCase();
  const times = [];
  for (let i = 0; i < runs; i++) {
    const t0 = process.hrtime.bigint();
    const r = spawnSync(binPath, [], { encoding: "utf8", timeout: 60000 });
    const dtMs = Number(process.hrtime.bigint() - t0) / 1e6;
    if (r.status !== 0) {
      return { ok: false, error: `run ${i} exit=${r.status} signal=${r.signal}` };
    }
    times.push(dtMs);
  }
  return { ok: true, checksum, medianMs: median(times), times };
}

function countVecInsns(elfPath) {
  let od = spawnSync("objdump", ["-d", elfPath], { encoding: "utf8", timeout: 30000 });
  // Sectionless ET_EXEC ELF64 emitted by elf64.ms has PT_LOAD segments without section headers;
  // fall back to disassembling the PF_X loadable segment with `-D -b binary -m i386:x86-64`.
  if (od.status === 0 && !/\b[0-9a-f]+:\s+/.test(od.stdout)) {
    const buf = fs.readFileSync(elfPath);
    let start = 0x1000;
    let stop = buf.length;
    if (buf.length >= 64 && buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46) {
      const ePhoff = Number(buf.readBigUInt64LE(32));
      const ePhentsize = buf.readUInt16LE(54);
      const ePhnum = buf.readUInt16LE(56);
      for (let i = 0; i < ePhnum; i++) {
        const off = ePhoff + i * ePhentsize;
        if (off + 56 <= buf.length) {
          const pType = buf.readUInt32LE(off);
          const pFlags = buf.readUInt32LE(off + 4);
          if (pType === 1 && (pFlags & 1) !== 0) {
            start = Number(buf.readBigUInt64LE(off + 8));
            stop = start + Number(buf.readBigUInt64LE(off + 32));
            break;
          }
        }
      }
    }
    od = spawnSync(
      "objdump",
      ["-D", "-b", "binary", "-m", "i386:x86-64", `--start-address=${start}`, `--stop-address=${stop}`, elfPath],
      { encoding: "utf8", timeout: 30000 },
    );
  }
  if (od.status !== 0) return { ymm: -1, vmovdqu: -1, vfma: -1, vaddps: -1, vaddpd: -1, vpaddd: -1 };
  const s = od.stdout;
  const count = (re) => (s.match(re) || []).length;
  return {
    ymm: count(/%ymm\d+/g),
    vmovdqu: count(/\bvmovdqu\b/g),
    vfma: count(/\bvfmadd231\w*\b/g),
    vaddps: count(/\bvaddps\b/g),
    vaddpd: count(/\bvaddpd\b/g),
    vpaddd: count(/\bvpaddd\b/g),
  };
}

function fmtSpeedup(baseMs, targetMs) {
  if (!Number.isFinite(baseMs) || !Number.isFinite(targetMs) || targetMs <= 0) return "N/A";
  return `${(baseMs / targetMs).toFixed(2)}x`;
}

async function main() {
  fs.mkdirSync(tmpDir, { recursive: true });
  const compilerModule = await WebAssembly.compile(fs.readFileSync(compilerWasmPath));
  const ccVer = (spawnSync(ccName, ["--version"], { encoding: "utf8" }).stdout || "").split("\n")[0];
  console.log(`Compiler: ${path.relative(nativeRoot, compilerWasmPath)} | C compiler: ${ccName} (${ccVer})`);
  console.log("");

  const rows = [];
  let failures = 0;

  for (const b of benchmarks) {
    const srcPath = path.join(tmpDir, `${b.name}.ms`);
    fs.writeFileSync(srcPath, b.src);

    const targets = [
      { key: "x64_128", label: "x64-128", kind: "x64", simd: "128" },
      { key: "x64_256", label: "x64-256", kind: "x64", simd: "256" },
      { key: "c23_O2", label: "c23 -O2", kind: "c23", opt: "-O2", extra: ["-march=native"] },
      { key: "c23_O0", label: "c23 -O0", kind: "c23", opt: "-O0", extra: [] },
    ];

    const extraMscFlags = b.mscFlags || [];
    // Emit C23 once per benchmark so both -O2 and -O0 share the same emitted .c source
    const cPath = path.join(tmpDir, `${b.name}.c`);
    const cEmit = compileWithMsc(compilerModule, [
      srcPath,
      "--emit=c23-mir",
      "--opt-mir=2",
      ...extraMscFlags,
      "-o",
      "__mem__.c",
    ]);
    if (cEmit.exitCode !== 0 || !cEmit.emittedBytes) {
      console.error(`FAIL [${b.name} c23-mir emit] exit=${cEmit.exitCode} ${cEmit.stderr.trim()}`);
      failures++;
      continue;
    }
    fs.writeFileSync(cPath, cEmit.emittedBytes);

    const resMap = {};
    for (const t of targets) {
      const binPath = path.join(tmpDir, `${b.name}_${t.key}`);
      let compileMs = 0;
      let emitMs = 0;
      let ccMs = 0;
      if (t.kind === "x64") {
        const em = compileWithMsc(compilerModule, [
          srcPath,
          "--emit=elf-x64",
          "--opt-mir=2",
          ...extraMscFlags,
          `--simd-width=${t.simd}`,
          "-o",
          "__mem__.elf",
        ]);
        if (em.exitCode !== 0 || !em.emittedBytes) {
          console.error(`FAIL [${b.name} ${t.label} emit] exit=${em.exitCode} ${em.stderr.trim()}`);
          resMap[t.key] = { ok: false };
          failures++;
          continue;
        }
        fs.writeFileSync(binPath, em.emittedBytes);
        fs.chmodSync(binPath, 0o755);
        emitMs = em.ms;
        compileMs = em.ms;
      } else {
        const t0 = performance.now();
        const ccRes = spawnSync(ccName, ["-std=c23", t.opt, ...t.extra, "-pthread", cPath, "-lm", "-o", binPath], {
          encoding: "utf8",
          timeout: 120000,
        });
        ccMs = performance.now() - t0;
        if (ccRes.status !== 0) {
          console.error(`FAIL [${b.name} ${t.label} ${ccName}] ${(ccRes.stderr || ccRes.stdout || "").trim()}`);
          resMap[t.key] = { ok: false };
          failures++;
          continue;
        }
        emitMs = cEmit.ms;
        compileMs = cEmit.ms + ccMs;
      }

      const sizeBytes = fs.statSync(binPath).size;
      const run = runTimed(binPath, 3);
      if (!run.ok) {
        console.error(`FAIL [${b.name} ${t.label} run] ${run.error}`);
        resMap[t.key] = { ok: false };
        failures++;
        continue;
      }
      const vecStats = t.kind === "x64" && t.simd === "256" && b.category === "simd" ? countVecInsns(binPath) : null;
      resMap[t.key] = {
        ok: true,
        compileMs,
        emitMs,
        ccMs,
        sizeBytes,
        medianMs: run.medianMs,
        checksum: run.checksum,
        vecStats,
      };
    }

    // Verify exact checksum parity across all successful targets
    const checks = Object.entries(resMap)
      .filter(([, v]) => v.ok)
      .map(([k, v]) => [k, v.checksum]);
    const uniq = new Set(checks.map(([, c]) => c));
    let parity = "N/A";
    if (uniq.size === 1 && checks.length === targets.length) {
      parity = checks[0][1];
    } else if (uniq.size > 1) {
      parity = `MISMATCH (${checks.map(([k, c]) => `${k}=${c}`).join(", ")})`;
      failures++;
    } else if (checks.length > 0) {
      parity = `PARTIAL (${checks[0][1]})`;
    }

    rows.push({ name: b.name, category: b.category, resMap, parity });
  }

  // Table 1: Execution time & speedup ratios
  console.log("### Execution Time (median of 3 runs, ms) & Speedup");
  console.log("");
  console.log(
    "| Benchmark | Kind | x64-128 (ms) | x64-256 (ms) | c23 -O2 (ms) | c23 -O0 (ms) | x64-128 vs -O2 | x64-256 vs -O2 | x64-256 vs -O0 | Checksum |",
  );
  console.log("| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |");
  for (const r of rows) {
    const x128 = r.resMap.x64_128;
    const x256 = r.resMap.x64_256;
    const o2 = r.resMap.c23_O2;
    const o0 = r.resMap.c23_O0;
    const fmt = (v) => (v && v.ok ? v.medianMs.toFixed(2) : "ERR");
    console.log(
      `| ${r.name} | ${r.category} | ${fmt(x128)} | ${fmt(x256)} | ${fmt(o2)} | ${fmt(o0)} | ` +
        `${o2?.ok && x128?.ok ? fmtSpeedup(o2.medianMs, x128.medianMs) : "N/A"} | ` +
        `${o2?.ok && x256?.ok ? fmtSpeedup(o2.medianMs, x256.medianMs) : "N/A"} | ` +
        `${o0?.ok && x256?.ok ? fmtSpeedup(o0.medianMs, x256.medianMs) : "N/A"} | ${r.parity} |`,
    );
  }
  console.log("");

  // Table 2: Compile latency & binary size
  console.log("### Compile Latency (ms) & Binary Size (bytes)");
  console.log("");
  console.log(
    `| Benchmark | x64-128 emit | x64-256 emit | c23 -O2 (emit+${ccName}) | c23 -O0 (emit+${ccName}) | x64-128 size | x64-256 size | c23 -O2 size | c23 -O0 size | AVX2 ymm | vmovdqu/vfma/vaddps/vaddpd/vpaddd |`,
  );
  console.log("| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |");
  for (const r of rows) {
    const x128 = r.resMap.x64_128;
    const x256 = r.resMap.x64_256;
    const o2 = r.resMap.c23_O2;
    const o0 = r.resMap.c23_O0;
    const fc = (v) => (v && v.ok ? v.compileMs.toFixed(1) : "ERR");
    const fcSplit = (v) =>
      v && v.ok ? `${v.compileMs.toFixed(1)} (${v.emitMs.toFixed(0)}+${v.ccMs.toFixed(0)})` : "ERR";
    const fsb = (v) => (v && v.ok ? String(v.sizeBytes) : "ERR");
    const vs = x256?.ok ? x256.vecStats : null;
    const ymm = vs ? String(vs.ymm) : "-";
    const ops = vs ? `${vs.vmovdqu}/${vs.vfma}/${vs.vaddps}/${vs.vaddpd}/${vs.vpaddd}` : "-";
    console.log(
      `| ${r.name} | ${fc(x128)} | ${fc(x256)} | ${fcSplit(o2)} | ${fcSplit(o0)} | ` +
        `${fsb(x128)} | ${fsb(x256)} | ${fsb(o2)} | ${fsb(o0)} | ${ymm} | ${ops} |`,
    );
  }
  console.log("");

  if (failures > 0) {
    console.error(`bench-x64-vs-c23: FAILED (${failures} errors)`);
    process.exitCode = 1;
  } else {
    console.log(`bench-x64-vs-c23: ALL ${rows.length} benchmarks passed with exact checksum parity.`);
  }
}

try {
  await main();
} finally {
  cleanup();
}
