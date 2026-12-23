#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Permanent 7-kernel pathological benchmark suite comparing:
//   1. x64-v1:    --emit=elf-x64 --opt-mir=2 --cpu=baseline
//   2. x64-v3:    --emit=elf-x64 --opt-mir=2 --cpu=native
//   3. wasm-mir:  --emit=wasm-mir --opt-mir=2 (in-process V8 after 2 warmup runs)
//   4. clang -O3: --emit=c23-mir --opt-mir=2 + clang -std=c23 -O3 -march=native -pthread -lm
//   5. gcc -O3:   --emit=c23-mir --opt-mir=2 + gcc -std=c23 -O3 -march=native -pthread -lm
// Asserts exact 32-bit stdout checksum parity across all 5 targets and prints Markdown tables.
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

function hasCmd(cmd) {
  return spawnSync("which", [cmd], { encoding: "utf8" }).status === 0;
}

const hasClang = hasCmd("clang");
const hasGcc = hasCmd("gcc");
if (!hasClang && !hasGcc) {
  console.error("Neither clang nor gcc found in PATH.");
  process.exit(1);
}

const tmpDir = path.join(nativeRoot, "dist", `.bench-patho-tmp-${process.pid}`);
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
// via Linux `SYS_WRITE` in x64-mir, `ms_wasi_fd_write` in c23-mir, and V8 host in wasm-mir).
const PRELUDE = `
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
      buf[4 + i] = ((48 + nib) if nib < 10 else (87 + nib)) as u8;
      shift -= 4;
    }
    buf[12] = 10 as u8; // '\\n'
    iov[0] = (buf as usize) as i32;
    iov[1] = 13;
    let _rc = fd_write(1, (iov as usize) as i32, 1, (nw as usize) as i32);
  }
}
`;

const benchmarks = [
  {
    name: "const_divmod",
    src: `${PRELUDE}
function runDivMod(iters: i32): u32 {
  let acc: u32 = 2166136261 as u32;
  let x: u32 = 123456789 as u32;
  for (let i = 0; i < iters; i += 1) {
    let q3 = x / (3 as u32);
    let r5 = x % (5 as u32);
    let q7 = x / (7 as u32);
    let r9 = x % (9 as u32);
    let q10 = x / (10 as u32);
    let r13 = x % (13 as u32);
    let q100 = x / (100 as u32);
    let rBig = x % (1000003 as u32);
    let sx = (x & (0x7fffffff as u32)) as i32;
    let sq3 = sx / 3;
    let sr7 = sx % 7;
    let mix = q3 ^ r5 ^ q7 ^ r9 ^ q10 ^ r13 ^ q100 ^ rBig ^ (sq3 as u32) ^ (sr7 as u32);
    acc = acc ^ mix;
    x = x * (1664525 as u32) + (1013904223 as u32) + (mix & (255 as u32));
  }
  return acc;
}

export function main(): i32 {
  let chk = runDivMod(2500000);
  printChecksum(chk);
  return 0;
}
`,
  },
  {
    name: "reg_spill_16",
    src: `${PRELUDE}
function rotl32(v: u32, n: u32): u32 {
  return (v << n) | (v >> ((32 as u32) - n));
}

function chachaMix(rounds: i32): u32 {
  let x0: u32 = 0x61707865 as u32;
  let x1: u32 = 0x3320646e as u32;
  let x2: u32 = 0x79622d32 as u32;
  let x3: u32 = 0x6b206574 as u32;
  let x4: u32 = 0x03020100 as u32;
  let x5: u32 = 0x07060504 as u32;
  let x6: u32 = 0x0b0a0908 as u32;
  let x7: u32 = 0x0f0e0d0c as u32;
  let x8: u32 = 0x13121110 as u32;
  let x9: u32 = 0x17161514 as u32;
  let x10: u32 = 0x1b1a1918 as u32;
  let x11: u32 = 0x1f1e1d1c as u32;
  let x12: u32 = 0x00000001 as u32;
  let x13: u32 = 0x09000000 as u32;
  let x14: u32 = 0x4a000000 as u32;
  let x15: u32 = 0x00000000 as u32;

  for (let i = 0; i < rounds; i += 1) {
    // Column round
    x0 += x4; x12 = rotl32(x12 ^ x0, 16 as u32); x8 += x12; x4 = rotl32(x4 ^ x8, 12 as u32);
    x0 += x4; x12 = rotl32(x12 ^ x0, 8 as u32);  x8 += x12; x4 = rotl32(x4 ^ x8, 7 as u32);

    x1 += x5; x13 = rotl32(x13 ^ x1, 16 as u32); x9 += x13; x5 = rotl32(x5 ^ x9, 12 as u32);
    x1 += x5; x13 = rotl32(x13 ^ x1, 8 as u32);  x9 += x13; x5 = rotl32(x5 ^ x9, 7 as u32);

    x2 += x6; x14 = rotl32(x14 ^ x2, 16 as u32); x10 += x14; x6 = rotl32(x6 ^ x10, 12 as u32);
    x2 += x6; x14 = rotl32(x14 ^ x2, 8 as u32);  x10 += x14; x6 = rotl32(x6 ^ x10, 7 as u32);

    x3 += x7; x15 = rotl32(x15 ^ x3, 16 as u32); x11 += x15; x7 = rotl32(x7 ^ x11, 12 as u32);
    x3 += x7; x15 = rotl32(x15 ^ x3, 8 as u32);  x11 += x15; x7 = rotl32(x7 ^ x11, 7 as u32);

    // Diagonal round
    x0 += x5; x15 = rotl32(x15 ^ x0, 16 as u32); x10 += x15; x5 = rotl32(x5 ^ x10, 12 as u32);
    x0 += x5; x15 = rotl32(x15 ^ x0, 8 as u32);  x10 += x15; x5 = rotl32(x5 ^ x10, 7 as u32);

    x1 += x6; x12 = rotl32(x12 ^ x1, 16 as u32); x11 += x12; x6 = rotl32(x6 ^ x11, 12 as u32);
    x1 += x6; x12 = rotl32(x12 ^ x1, 8 as u32);  x11 += x12; x6 = rotl32(x6 ^ x11, 7 as u32);

    x2 += x7; x13 = rotl32(x13 ^ x2, 16 as u32); x8 += x13; x7 = rotl32(x7 ^ x8, 12 as u32);
    x2 += x7; x13 = rotl32(x13 ^ x2, 8 as u32);  x8 += x13; x7 = rotl32(x7 ^ x8, 7 as u32);

    x3 += x4; x14 = rotl32(x14 ^ x3, 16 as u32); x9 += x14; x4 = rotl32(x4 ^ x9, 12 as u32);
    x3 += x4; x14 = rotl32(x14 ^ x3, 8 as u32);  x9 += x14; x4 = rotl32(x4 ^ x9, 7 as u32);
  }

  return (x0 ^ x1 ^ x2 ^ x3) + (x4 ^ x5 ^ x6 ^ x7) + (x8 ^ x9 ^ x10 ^ x11) + (x12 ^ x13 ^ x14 ^ x15);
}

export function main(): i32 {
  let chk = chachaMix(1500000);
  printChecksum(chk);
  return 0;
}
`,
  },
  {
    name: "cond_sum_branchy",
    src: `${PRELUDE}
function condWideningSum(arr: i32*, n: i32, threshold: i32): i64 {
  let acc: i64 = 0 as i64;
  unsafe {
    for (let i = 0; i < n; i += 1) {
      let v = arr[i];
      if (v > threshold) {
        acc = acc + (v as i64);
      }
    }
  }
  return acc;
}

export function main(): i32 {
  let n = 8192;
  let total: i64 = 0 as i64;
  unsafe {
    let arr = alloc((n as usize) * 4) as i32*;
    let seed: u32 = 0x12345678 as u32;
    for (let i = 0; i < n; i += 1) {
      seed = seed * (1664525 as u32) + (1013904223 as u32);
      arr[i] = (seed >> (1 as u32)) as i32 - 1073741824;
    }
    for (let r = 0; r < 6000; r += 1) {
      let thresh = ((r & 15) - 8) * 10000000;
      total = total + condWideningSum(arr, n, thresh);
    }
  }
  printChecksum((total ^ (total >> (32 as i64))) as u32);
  return 0;
}
`,
  },
  {
    name: "bit_popcount",
    src: `${PRELUDE}
function popcount32(x: u32): i32 {
  let v = x;
  let c = 0;
  while (v != (0 as u32)) {
    v = v & (v - (1 as u32));
    c += 1;
  }
  return c;
}

function popcount64(x: u64): i32 {
  let v = x;
  let c = 0;
  while (v != (0 as u64)) {
    v = v & (v - (1 as u64));
    c += 1;
  }
  return c;
}

export function main(): i32 {
  let n = 4096;
  let h: u32 = 0 as u32;
  unsafe {
    let a32 = alloc((n as usize) * 4) as u32*;
    let a64 = alloc((n as usize) * 8) as u64*;
    let s: u32 = 0x9e3779b9 as u32;
    for (let i = 0; i < n; i += 1) {
      s = s * (1664525 as u32) + (1013904223 as u32);
      a32[i] = s;
      let hi = (s ^ (s >> (11 as u32))) as u64;
      s = s * (1664525 as u32) + (1013904223 as u32);
      a64[i] = (hi << (32 as u64)) | (s as u64);
    }
    for (let r = 0; r < 1200; r += 1) {
      let sum = 0;
      for (let i = 0; i < n; i += 1) {
        sum += popcount32(a32[i]) + popcount64(a64[i]);
      }
      h = (h * (31 as u32)) ^ (sum as u32);
    }
  }
  printChecksum(h);
  return 0;
}
`,
  },
  {
    name: "scev_poly_sum",
    src: `${PRELUDE}
function polySum(n: i32): i32 {
  let acc = 0;
  for (let i = 0; i < n; i += 1) {
    acc = acc + (i * 3 + 7);
  }
  return acc;
}

export function main(): i32 {
  let h: u32 = 0 as u32;
  for (let r = 0; r < 50000; r += 1) {
    let n = 500 + (r & 1023);
    h = h + (polySum(n) as u32);
  }
  printChecksum(h);
  return 0;
}
`,
  },
  {
    name: "stencil_2d_f64",
    src: `${PRELUDE}
function jacobiStep(src: f64*, dst: f64*, w: i32, h: i32): void {
  unsafe {
    for (let y = 1; y < h - 1; y += 1) {
      let row = y * w;
      for (let x = 1; x < w - 1; x += 1) {
        let idx = row + x;
        dst[idx] = 0.25 * (src[idx - w] + src[idx + w] + src[idx - 1] + src[idx + 1]);
      }
    }
  }
}

export function main(): i32 {
  let w = 256;
  let h = 256;
  let total = w * h;
  let chk: i64 = 0 as i64;
  unsafe {
    let a = alloc((total as usize) * 8) as f64*;
    let b = alloc((total as usize) * 8) as f64*;
    for (let y = 0; y < h; y += 1) {
      for (let x = 0; x < w; x += 1) {
        let v = ((y * 7 + x * 3) % 17) as f64;
        a[y * w + x] = v;
        b[y * w + x] = v;
      }
    }
    for (let step = 0; step < 300; step += 1) {
      if ((step & 1) == 0) jacobiStep(a, b, w, h);
      else jacobiStep(b, a, w, h);
    }
    for (let i = 0; i < total; i += 16) {
      chk = chk * (31 as i64) + ((a[i] * 1024.0) as i64);
    }
  }
  printChecksum((chk ^ (chk >> (32 as i64))) as u32);
  return 0;
}
`,
  },
  {
    name: "switch_vm",
    src: `${PRELUDE}
function runVm(prog: u8*, progLen: i32, iters: i32): u32 {
  let r0: u32 = 17 as u32;
  let r1: u32 = 29 as u32;
  let r2: u32 = 43 as u32;
  unsafe {
    for (let it = 0; it < iters; it += 1) {
      for (let pc = 0; pc < progLen; pc += 1) {
        let op = prog[pc] as i32;
        switch (op) {
          case 0: r0 = r0 + r1; break;
          case 1: r1 = r1 ^ r2; break;
          case 2: r2 = r2 - r0; break;
          case 3: r0 = r0 * (13 as u32) + (7 as u32); break;
          case 4: r1 = (r1 << (3 as u32)) | (r1 >> (29 as u32)); break;
          case 5: r2 = r2 ^ (r0 >> (5 as u32)); break;
          case 6: r0 = r0 + (r2 & (0xffff as u32)); break;
          case 7: r1 = r1 + r0 + (11 as u32); break;
          case 8: r2 = (r2 << (7 as u32)) | (r2 >> (25 as u32)); break;
          case 9: r0 = r0 ^ (r1 * (3 as u32)); break;
          case 10: r1 = r1 - (r2 & (0xff as u32)); break;
          case 11: r2 = r2 + (r1 ^ r0); break;
          default: r0 = r0 + (1 as u32); break;
        }
      }
    }
  }
  return r0 ^ r1 ^ r2;
}

export function main(): i32 {
  let progLen = 1024;
  let chk: u32 = 0 as u32;
  unsafe {
    let prog = alloc(progLen as usize) as u8*;
    let s: u32 = 0xabcdef01 as u32;
    for (let i = 0; i < progLen; i += 1) {
      s = s * (1664525 as u32) + (1013904223 as u32);
      prog[i] = ((s >> (16 as u32)) % (12 as u32)) as u8;
    }
    chk = runVm(prog, progLen, 20000);
  }
  printChecksum(chk);
  return 0;
}
`,
  },
];

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

function runNativeTimed(binPath, runs = 3) {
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

function runWasmInProcess(wasmMod, warmups = 2, runs = 3) {
  let checksum = null;
  const runOnce = () => {
    let mem = null;
    const out = [];
    const err = [];
    let exitCode = 0;
    const imports = createHostImports(() => mem, [], {
      onPrint(s) {
        out.push(s);
      },
      onEprint(s) {
        err.push(s);
      },
      onExit(code) {
        throw new HostExit(code);
      },
    });
    const inst = new WebAssembly.Instance(wasmMod, imports);
    mem = inst.exports.memory;
    const t0 = process.hrtime.bigint();
    try {
      exitCode = inst.exports.main() | 0;
    } catch (e) {
      if (e instanceof HostExit) exitCode = e.code;
      else return { ok: false, error: String(e) };
    }
    const dtMs = Number(process.hrtime.bigint() - t0) / 1e6;
    if (exitCode !== 0) return { ok: false, error: `exit=${exitCode} stderr=${err.join("").trim()}` };
    return { ok: true, dtMs, stdout: out.join("") };
  };

  for (let i = 0; i < warmups; i++) {
    const w = runOnce();
    if (!w.ok) return w;
    if (i === 0) {
      const match = w.stdout.match(/CHK\s+([0-9a-fA-F]{8})/);
      if (!match) return { ok: false, error: `missing CHK line in stdout=${JSON.stringify(w.stdout)}` };
      checksum = match[1].toLowerCase();
    }
  }
  const times = [];
  for (let i = 0; i < runs; i++) {
    const r = runOnce();
    if (!r.ok) return r;
    times.push(r.dtMs);
  }
  return { ok: true, checksum, medianMs: median(times), times };
}

function fmtSpeedup(baseMs, targetMs) {
  if (!Number.isFinite(baseMs) || !Number.isFinite(targetMs) || targetMs <= 0) return "N/A";
  return `${(baseMs / targetMs).toFixed(2)}x`;
}

async function main() {
  fs.mkdirSync(tmpDir, { recursive: true });
  const compilerModule = await WebAssembly.compile(fs.readFileSync(compilerWasmPath));
  const clangVer = hasClang
    ? (spawnSync("clang", ["--version"], { encoding: "utf8" }).stdout || "").split("\n")[0]
    : "missing";
  const gccVer = hasGcc
    ? (spawnSync("gcc", ["--version"], { encoding: "utf8" }).stdout || "").split("\n")[0]
    : "missing";
  console.log(`Compiler: ${path.relative(nativeRoot, compilerWasmPath)}`);
  console.log(`clang: ${clangVer} | gcc: ${gccVer}`);
  console.log("");

  const targets = [
    { key: "x64_v1", label: "x64-v1", kind: "x64", cpu: "baseline" },
    { key: "x64_v3", label: "x64-v3", kind: "x64", cpu: "native" },
    { key: "wasm_mir", label: "wasm-mir", kind: "wasm" },
    { key: "clang_O3", label: "clang -O3", kind: "c23", cc: "clang", enabled: hasClang },
    { key: "gcc_O3", label: "gcc -O3", kind: "c23", cc: "gcc", enabled: hasGcc },
  ];

  const rows = [];
  let failures = 0;

  for (const b of benchmarks) {
    const srcPath = path.join(tmpDir, `${b.name}.ms`);
    fs.writeFileSync(srcPath, b.src);

    // Emit C23 once per benchmark so clang -O3 and gcc -O3 share the same emitted .c source
    const cPath = path.join(tmpDir, `${b.name}.c`);
    const cEmit = compileWithMsc(compilerModule, [srcPath, "--emit=c23-mir", "--opt-mir=2", "-o", "__mem__.c"]);
    if (cEmit.exitCode !== 0 || !cEmit.emittedBytes) {
      console.error(`FAIL [${b.name} c23-mir emit] exit=${cEmit.exitCode} ${cEmit.stderr.trim()}`);
      failures++;
      continue;
    }
    fs.writeFileSync(cPath, cEmit.emittedBytes);

    const resMap = {};
    for (const t of targets) {
      if (t.enabled === false) {
        resMap[t.key] = { ok: false, skipped: true };
        continue;
      }
      if (t.kind === "x64") {
        const binPath = path.join(tmpDir, `${b.name}_${t.key}`);
        const em = compileWithMsc(compilerModule, [
          srcPath,
          "--emit=elf-x64",
          "--opt-mir=2",
          `--cpu=${t.cpu}`,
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
        const sizeBytes = fs.statSync(binPath).size;
        const run = runNativeTimed(binPath, 3);
        if (!run.ok) {
          console.error(`FAIL [${b.name} ${t.label} run] ${run.error}`);
          resMap[t.key] = { ok: false };
          failures++;
          continue;
        }
        resMap[t.key] = {
          ok: true,
          compileMs: em.ms,
          emitMs: em.ms,
          ccMs: 0,
          sizeBytes,
          medianMs: run.medianMs,
          checksum: run.checksum,
        };
      } else if (t.kind === "wasm") {
        const em = compileWithMsc(compilerModule, [srcPath, "--emit=wasm-mir", "--opt-mir=2", "-o", "__mem__.wasm"]);
        if (em.exitCode !== 0 || !em.emittedBytes) {
          console.error(`FAIL [${b.name} ${t.label} emit] exit=${em.exitCode} ${em.stderr.trim()}`);
          resMap[t.key] = { ok: false };
          failures++;
          continue;
        }
        let wasmMod;
        try {
          wasmMod = await WebAssembly.compile(em.emittedBytes);
        } catch (e) {
          console.error(`FAIL [${b.name} ${t.label} compile] ${e}`);
          resMap[t.key] = { ok: false };
          failures++;
          continue;
        }
        const run = runWasmInProcess(wasmMod, 2, 3);
        if (!run.ok) {
          console.error(`FAIL [${b.name} ${t.label} run] ${run.error}`);
          resMap[t.key] = { ok: false };
          failures++;
          continue;
        }
        resMap[t.key] = {
          ok: true,
          compileMs: em.ms,
          emitMs: em.ms,
          ccMs: 0,
          sizeBytes: em.emittedBytes.byteLength,
          medianMs: run.medianMs,
          checksum: run.checksum,
        };
      } else {
        const binPath = path.join(tmpDir, `${b.name}_${t.key}`);
        const t0 = performance.now();
        const ccRes = spawnSync(t.cc, ["-std=c23", "-O3", "-march=native", "-pthread", cPath, "-lm", "-o", binPath], {
          encoding: "utf8",
          timeout: 120000,
        });
        const ccMs = performance.now() - t0;
        if (ccRes.status !== 0) {
          console.error(`FAIL [${b.name} ${t.label} ${t.cc}] ${(ccRes.stderr || ccRes.stdout || "").trim()}`);
          resMap[t.key] = { ok: false };
          failures++;
          continue;
        }
        const sizeBytes = fs.statSync(binPath).size;
        const run = runNativeTimed(binPath, 3);
        if (!run.ok) {
          console.error(`FAIL [${b.name} ${t.label} run] ${run.error}`);
          resMap[t.key] = { ok: false };
          failures++;
          continue;
        }
        resMap[t.key] = {
          ok: true,
          compileMs: cEmit.ms + ccMs,
          emitMs: cEmit.ms,
          ccMs,
          sizeBytes,
          medianMs: run.medianMs,
          checksum: run.checksum,
        };
      }
    }

    const expectedCount = targets.filter((t) => t.enabled !== false).length;
    const checks = Object.entries(resMap)
      .filter(([, v]) => v.ok)
      .map(([k, v]) => [k, v.checksum]);
    const uniq = new Set(checks.map(([, c]) => c));
    let parity = "N/A";
    if (uniq.size === 1 && checks.length === expectedCount) {
      parity = checks[0][1];
    } else if (uniq.size > 1) {
      parity = `MISMATCH (${checks.map(([k, c]) => `${k}=${c}`).join(", ")})`;
      failures++;
    } else if (checks.length > 0) {
      parity = `PARTIAL (${checks[0][1]})`;
    }

    rows.push({ name: b.name, resMap, parity });
  }

  // Table 1: Execution time & speedup ratios vs clang -O3
  console.log("### Execution Time (median of 3 runs, ms) & Speedup vs clang -O3");
  console.log("");
  console.log(
    "| Benchmark | x64-v1 (ms) | x64-v3 (ms) | wasm-mir (ms) | clang -O3 (ms) | gcc -O3 (ms) | x64-v1 vs clang | x64-v3 vs clang | wasm vs clang | gcc vs clang | Checksum |",
  );
  console.log("| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |");
  for (const r of rows) {
    const v1 = r.resMap.x64_v1;
    const v3 = r.resMap.x64_v3;
    const wm = r.resMap.wasm_mir;
    const cl = r.resMap.clang_O3;
    const gc = r.resMap.gcc_O3;
    const fmt = (v) => (v && v.ok ? v.medianMs.toFixed(2) : v?.skipped ? "SKIP" : "ERR");
    console.log(
      `| ${r.name} | ${fmt(v1)} | ${fmt(v3)} | ${fmt(wm)} | ${fmt(cl)} | ${fmt(gc)} | ` +
        `${cl?.ok && v1?.ok ? fmtSpeedup(cl.medianMs, v1.medianMs) : "N/A"} | ` +
        `${cl?.ok && v3?.ok ? fmtSpeedup(cl.medianMs, v3.medianMs) : "N/A"} | ` +
        `${cl?.ok && wm?.ok ? fmtSpeedup(cl.medianMs, wm.medianMs) : "N/A"} | ` +
        `${cl?.ok && gc?.ok ? fmtSpeedup(cl.medianMs, gc.medianMs) : "N/A"} | ${r.parity} |`,
    );
  }
  console.log("");

  // Table 2: Compile latency & binary size
  console.log("### Compile Latency (ms) & Binary Size (bytes)");
  console.log("");
  console.log(
    "| Benchmark | x64-v1 emit | x64-v3 emit | wasm emit | clang (emit+cc) | gcc (emit+cc) | x64-v1 size | x64-v3 size | wasm size | clang size | gcc size |",
  );
  console.log("| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |");
  for (const r of rows) {
    const v1 = r.resMap.x64_v1;
    const v3 = r.resMap.x64_v3;
    const wm = r.resMap.wasm_mir;
    const cl = r.resMap.clang_O3;
    const gc = r.resMap.gcc_O3;
    const fc = (v) => (v && v.ok ? v.compileMs.toFixed(1) : v?.skipped ? "SKIP" : "ERR");
    const fcSplit = (v) =>
      v && v.ok
        ? `${v.compileMs.toFixed(1)} (${v.emitMs.toFixed(0)}+${v.ccMs.toFixed(0)})`
        : v?.skipped
          ? "SKIP"
          : "ERR";
    const fsb = (v) => (v && v.ok ? String(v.sizeBytes) : v?.skipped ? "SKIP" : "ERR");
    console.log(
      `| ${r.name} | ${fc(v1)} | ${fc(v3)} | ${fc(wm)} | ${fcSplit(cl)} | ${fcSplit(gc)} | ` +
        `${fsb(v1)} | ${fsb(v3)} | ${fsb(wm)} | ${fsb(cl)} | ${fsb(gc)} |`,
    );
  }
  console.log("");

  if (failures > 0) {
    console.error(`bench-x64-pathological: FAILED (${failures} errors)`);
    process.exitCode = 1;
  } else {
    console.log(`bench-x64-pathological: ALL ${rows.length} benchmarks passed with exact checksum parity.`);
  }
}

try {
  await main();
} finally {
  cleanup();
}
