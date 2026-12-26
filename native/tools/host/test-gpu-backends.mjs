#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// GPU backend verification runner:
// - Supports MSC_WASM env var to test worker-private compiler builds
// - Compiles positive kernels with `--emit=wgsl-mir`, asserts no `_pc` switch dispatcher,
//   and checks structured nested if/loop + barrier brace depth
// - Compiles positive kernels with `--emit=spirv-mir`, validates via `spirv-val` and
//   `spirv-val --target-env vulkan1.2`, and verifies OpSelectionMerge/OpLoopMerge counts
// - Verifies negative tests fail loudly (uniformity, divergent loop exit, f64, i64, u8,
//   pointer arithmetic, vector/VEC_OP)
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createHostImports, nativeRoot } from "./run-wasm.mjs";

const compilerWasmPath = process.env.MSC_WASM
  ? path.resolve(nativeRoot, process.env.MSC_WASM)
  : path.join(nativeRoot, "dist", "msc.wasm");
if (!fs.existsSync(compilerWasmPath)) {
  console.error(`Missing compiler WASM: ${compilerWasmPath}`);
  process.exit(1);
}

const compilerModule = await WebAssembly.compile(fs.readFileSync(compilerWasmPath));
const tmpDir = path.join(nativeRoot, "dist", `.gpu-tmp-${process.pid}`);
fs.mkdirSync(tmpDir, { recursive: true });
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

async function runMsc(cliArgs) {
  let stderr = "";
  let stdout = "";
  let exitCode = 0;
  let memoryRef = null;
  const host = createHostImports(() => memoryRef, cliArgs, {
    onPrint: (chunk) => {
      stdout += chunk;
    },
    onEprint: (chunk) => {
      stderr += chunk;
    },
    onExit: (code) => {
      exitCode = code;
      throw new HostExit(code);
    },
  });
  const instance = await WebAssembly.instantiate(compilerModule, host);
  memoryRef = instance.exports.memory;
  try {
    if (typeof instance.exports._start === "function") {
      instance.exports._start();
    } else if (typeof instance.exports.main === "function") {
      exitCode = instance.exports.main();
    }
  } catch (err) {
    if (!(err instanceof HostExit)) throw err;
  }
  return { exitCode, stdout, stderr };
}

function bracesBalanced(text) {
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "{") depth++;
    else if (text[i] === "}") {
      depth--;
      if (depth < 0) return false;
    }
  }
  return depth === 0;
}

function braceDepthOfToken(text, tok) {
  const idx = text.indexOf(tok);
  if (idx < 0) return -1;
  let depth = 0;
  for (let i = 0; i < idx; i++) {
    if (text[i] === "{") depth++;
    else if (text[i] === "}") depth--;
  }
  return depth;
}

function scanSpirvOps(spvBytes) {
  const counts = new Map();
  let off = 20; // skip 5-word SPIR-V header
  while (off + 4 <= spvBytes.length) {
    const word = spvBytes.readUInt32LE(off);
    const wc = word >>> 16;
    const op = word & 0xffff;
    if (wc === 0) break;
    counts.set(op, (counts.get(op) || 0) + 1);
    off += wc * 4;
  }
  return counts;
}

const OP_CONTROL_BARRIER = 224;
const OP_LOOP_MERGE = 246;
const OP_SELECTION_MERGE = 247;

const hasSpirvVal = spawnSync("which", ["spirv-val"], { encoding: "utf8" }).status === 0;
if (!hasSpirvVal) {
  console.error("spirv-val not found in PATH");
  cleanup();
  process.exit(1);
}

function findTool(preferredPath, binName) {
  if (preferredPath && fs.existsSync(preferredPath)) return preferredPath;
  const r = spawnSync("which", [binName], { encoding: "utf8" });
  if (r.status === 0) {
    const p = (r.stdout || "").trim().split("\n")[0];
    if (p && fs.existsSync(p)) return p;
  }
  return null;
}

const nagaBin = findTool("/home/omar/.cargo/bin/naga", "naga");
const tintBin = findTool("/usr/local/bin/tint", "tint");
const gccBin = findTool("/usr/bin/gcc", "gcc") || findTool("/usr/bin/clang", "clang");
const hasVulkanLib = fs.existsSync("/usr/lib/x86_64-linux-gnu/libvulkan.so.1");
const hasWgpuLib = fs.existsSync("/usr/local/lib/libwgpu_native.so");
const hasVulkanHdr = fs.existsSync("/usr/include/vulkan/vulkan.h");
const hasWgpuHdr = fs.existsSync("/usr/local/include/webgpu/wgpu.h");
const mscNativeBin = path.join(nativeRoot, "dist", "msc_native");
const hasMscNative = fs.existsSync(mscNativeBin);

console.log(
  `GPU validators: spirv-val=ok naga=${nagaBin || "MISSING"} tint=${tintBin || "MISSING"} ` +
    `vulkan=${hasVulkanLib ? "ok" : "MISSING"} wgpu_native=${hasWgpuLib ? "ok" : "MISSING"}`,
);

// Temp positive kernel exercising uniform subgroup broadcast (`subgroup_shuffle_f32` lane 0).
const sgBroadcastFile = path.join(tmpDir, "sg-broadcast-ok.ms");
fs.writeFileSync(
  sgBroadcastFile,
  `
@kernel
@workgroup_size(64, 1, 1)
export function sg_broadcast_kernel(src: f32*, dst: f32*, n: i32): void {
  let lid = local_id_x();
  let v: f32 = 0.0 as f32;
  if (lid < n) {
    unsafe { v = src[lid]; }
  }
  let b = subgroup_shuffle_f32(v, 0);
  if (b > (0.0 as f32)) {
    let s = subgroup_reduce_add_f32(v);
    if (lid < n) {
      unsafe { dst[lid] = s; }
    }
  }
}
`,
);

// Temp positive kernel exercising a uniform loop containing both a divergent if (no break)
// and a workgroup_barrier().
const loopBarrierFile = path.join(tmpDir, "loop-barrier-ok.ms");
fs.writeFileSync(
  loopBarrierFile,
  `
@kernel
@workgroup_size(64, 1, 1)
export function loop_barrier_kernel(src: f32*, dst: f32*, n: i32): void {
  let lid = local_id_x();
  for (let i = 0; i < n; i += 1) {
    let v: f32 = 0.0 as f32;
    if (lid < 32) {
      unsafe { v = src[i * 64 + lid]; }
    }
    workgroupStoreF32(lid, v);
    workgroup_barrier();
    let loaded = workgroupLoadF32(lid);
    if (lid == 0) {
      unsafe { dst[i] = loaded; }
    }
  }
}
`,
);

// Additional positive @kernel sources matching the 5 numerical E2E tests + @device + multi-kernel.
const writePos = (name, src) => {
  const p = path.join(tmpDir, `${name}.ms`);
  fs.writeFileSync(p, src);
  return path.relative(nativeRoot, p);
};

const stencil2dFile = writePos(
  "stencil2d-kernel",
  `
@kernel
@workgroup_size(8, 8, 1)
export function stencil2d_kernel(src: f32*, dst: f32*, w: i32, h: i32): void {
  let lx = local_id_x();
  let ly = local_id_y();
  let gx = workgroup_id_x() * 8 + lx;
  let gy = workgroup_id_y() * 8 + ly;
  if (gx < w && gy < h) {
    let idx = gy * w + gx;
    unsafe {
      if (gx > 0 && gx < (w - 1) && gy > 0 && gy < (h - 1)) {
        let c = src[idx];
        let l = src[idx - 1];
        let r = src[idx + 1];
        let u = src[idx - w];
        let d = src[idx + w];
        dst[idx] = (0.5 as f32) * c + (0.125 as f32) * (l + r + u + d);
      } else {
        dst[idx] = src[idx];
      }
    }
  }
}
`,
);

const tiledMatmulSharedFile = writePos(
  "tiled-matmul-shared-kernel",
  `
@shared(64)
let tileA: f32* = 0 as f32*;
@shared(64)
let tileB: f32* = 0 as f32*;

@kernel
@workgroup_size(8, 8, 1)
export function tiled_matmul_kernel(a: f32*, b: f32*, c: f32*, n: i32): void {
  let lx = local_id_x();
  let ly = local_id_y();
  let row = workgroup_id_y() * 8 + ly;
  let col = workgroup_id_x() * 8 + lx;
  let acc: f32 = 0.0 as f32;
  let tiles = (n + 7) / 8;
  for (let t = 0; t < tiles; t += 1) {
    let aCol = t * 8 + lx;
    let bRow = t * 8 + ly;
    let av: f32 = 0.0 as f32;
    let bv: f32 = 0.0 as f32;
    if (row < n && aCol < n) {
      unsafe { av = a[row * n + aCol]; }
    }
    if (bRow < n && col < n) {
      unsafe { bv = b[bRow * n + col]; }
    }
    unsafe {
      tileA[ly * 8 + lx] = av;
      tileB[ly * 8 + lx] = bv;
    }
    workgroup_barrier();
    for (let k = 0; k < 8; k += 1) {
      unsafe {
        acc = acc + tileA[ly * 8 + k] * tileB[k * 8 + lx];
      }
    }
    workgroup_barrier();
  }
  if (row < n && col < n) {
    unsafe { c[row * n + col] = acc; }
  }
}
`,
);

const reduceAtomicI32File = writePos(
  "reduce-atomic-i32-kernel",
  `
@shared(64)
let wgDataI: i32* = 0 as i32*;

@kernel
@workgroup_size(64, 1, 1)
export function reduce_atomic_i32_kernel(src: i32*, outSum: i32*, n: i32): void {
  let lid = local_id_x();
  let gid = workgroup_id_x() * 64 + lid;
  let v = 0;
  if (gid < n) {
    unsafe { v = src[gid]; }
  }
  unsafe { wgDataI[lid] = v; }
  workgroup_barrier();
  let stride = 32;
  while (stride > 0) {
    if (lid < stride) {
      unsafe { wgDataI[lid] = wgDataI[lid] + wgDataI[lid + stride]; }
    }
    workgroup_barrier();
    stride = stride / 2;
  }
  if (lid == 0) {
    unsafe {
      let _prev = atomicAdd<i32>(outSum, wgDataI[0], 0);
    }
  }
}
`,
);

const reduceAtomicU32File = writePos(
  "reduce-atomic-u32-kernel",
  `
@shared(64)
let wgDataU: u32* = 0 as u32*;

@kernel
@workgroup_size(64, 1, 1)
export function reduce_atomic_u32_kernel(src: u32*, outSum: u32*, n: i32): void {
  let lid = local_id_x();
  let gid = workgroup_id_x() * 64 + lid;
  let v: u32 = 0 as u32;
  if (gid < n) {
    unsafe { v = src[gid]; }
  }
  unsafe { wgDataU[lid] = v; }
  workgroup_barrier();
  let stride = 32;
  while (stride > 0) {
    if (lid < stride) {
      unsafe { wgDataU[lid] = wgDataU[lid] + wgDataU[lid + stride]; }
    }
    workgroup_barrier();
    stride = stride / 2;
  }
  if (lid == 0) {
    unsafe {
      let _prev = atomicAdd<u32>(outSum, wgDataU[0], 0);
    }
  }
}
`,
);

const sgScanBroadcastFile = writePos(
  "sg-scan-broadcast-kernel",
  `
@kernel
@workgroup_size(64, 1, 1)
export function sg_scan_broadcast_kernel(src: f32*, dst: f32*, n: i32): void {
  let gid = thread_id_x();
  let lane = subgroup_invocation_id();
  let v: f32 = 0.0 as f32;
  if (gid < n) {
    unsafe { v = src[gid]; }
  }
  let sgTotal = subgroup_reduce_add_f32(v);
  let bcast = subgroup_shuffle_f32(v, 0);
  if (gid < n) {
    unsafe { dst[gid] = sgTotal + bcast + (lane as f32); }
  }
}
`,
);

const deviceHelperFile = writePos(
  "device-helper-kernel",
  `
@device
function iter_poly(x: f32, a: f32, iters: i32): f32 {
  let acc: f32 = x;
  for (let i = 0; i < iters; i += 1) {
    acc = acc * a + (1.0 as f32);
  }
  return acc;
}

@kernel
@workgroup_size(64, 1, 1)
export function device_helper_kernel(src: f32*, dst: f32*, a: f32, iters: i32, n: i32): void {
  let gid = thread_id_x();
  if (gid < n) {
    unsafe { dst[gid] = iter_poly(src[gid], a, iters); }
  }
}
`,
);

const multiKernelFile = writePos(
  "multi-kernel",
  `
@kernel
@workgroup_size(64, 1, 1)
export function k_scale(x: f32*, s: f32, n: i32): void {
  let gid = thread_id_x();
  if (gid < n) {
    unsafe { x[gid] = x[gid] * s; }
  }
}

@kernel
@workgroup_size(64, 1, 1)
export function k_bias(x: f32*, b: f32, n: i32): void {
  let gid = thread_id_x();
  if (gid < n) {
    unsafe { x[gid] = x[gid] + b; }
  }
}
`,
);

const workgroup3dFile = writePos(
  "workgroup3d-kernel",
  `
@kernel
@workgroup_size(4, 2, 2)
export function workgroup3d_kernel(dst: i32*, sx: i32, sy: i32, sz: i32): void {
  let gx = thread_id_x();
  let gy = thread_id_y();
  let gz = thread_id_z();
  if (gx < sx && gy < sy && gz < sz) {
    let idx = (gz * sy + gy) * sx + gx;
    unsafe {
      dst[idx] = gx * 100 + gy * 10 + gz;
    }
  }
}
`,
);

const positives = [
  {
    file: "testsuite/modelscript/gpu/saxpy-kernel.ms",
    wgslNeed: ["@compute", "@workgroup_size(64, 1, 1)", "@group(0) @binding(0)", "global_invocation_id", "if ("],
    wgslForbid: ["var _pc", "switch (_pc)", "loop {"],
    expectLoopMerge: false,
    expectSelMerge: true,
    expectBarrier: false,
  },
  {
    file: "testsuite/modelscript/gpu/matmul-kernel.ms",
    wgslNeed: [
      "@compute",
      "@workgroup_size(8, 8, 1)",
      "@group(0) @binding(0)",
      "global_invocation_id",
      "if (",
      "loop {",
    ],
    wgslForbid: ["var _pc", "switch (_pc)"],
    expectLoopMerge: true,
    expectSelMerge: true,
    expectBarrier: false,
  },
  {
    file: "testsuite/modelscript/gpu/reduce-collective-kernel.ms",
    wgslNeed: [
      "enable subgroups;",
      "@compute",
      "@workgroup_size(64, 1, 1)",
      "workgroupBarrier()",
      "subgroupAdd(",
      "subgroupBroadcast(",
      "subgroupBallot(",
      "var<workgroup> _wg_f32",
      "if (",
    ],
    wgslForbid: ["var _pc", "switch (_pc)", "loop {"],
    expectTopLevelTokens: ["workgroupBarrier()", "subgroupAdd(", "subgroupBroadcast(", "subgroupBallot("],
    expectLoopMerge: false,
    expectSelMerge: true,
    expectBarrier: true,
  },
  {
    file: path.relative(nativeRoot, sgBroadcastFile),
    wgslNeed: ["enable subgroups;", "subgroupBroadcast(", "subgroupAdd("],
    wgslForbid: ["var _pc", "switch (_pc)", "loop {"],
    expectLoopMerge: false,
    expectSelMerge: true,
    expectBarrier: false,
  },
  {
    file: path.relative(nativeRoot, loopBarrierFile),
    wgslNeed: ["loop {", "workgroupBarrier()", "if ("],
    wgslForbid: ["var _pc", "switch (_pc)"],
    expectLoopMerge: true,
    expectSelMerge: true,
    expectBarrier: true,
  },
  {
    file: stencil2dFile,
    wgslNeed: ["@compute", "@workgroup_size(8, 8, 1)", "local_invocation_id", "workgroup_id", "if ("],
    wgslForbid: ["var _pc", "switch (_pc)", "loop {"],
    expectLoopMerge: false,
    expectSelMerge: true,
    expectBarrier: false,
  },
  {
    file: workgroup3dFile,
    wgslNeed: ["@compute", "@workgroup_size(4, 2, 2)", "global_invocation_id", "if ("],
    wgslForbid: ["var _pc", "switch (_pc)", "loop {"],
    expectLoopMerge: false,
    expectSelMerge: true,
    expectBarrier: false,
  },
  {
    file: tiledMatmulSharedFile,
    wgslNeed: ["@compute", "@workgroup_size(8, 8, 1)", "var<workgroup>", "workgroupBarrier()", "loop {"],
    wgslForbid: ["var _pc", "switch (_pc)"],
    expectLoopMerge: true,
    expectSelMerge: true,
    expectBarrier: true,
  },
  {
    file: reduceAtomicI32File,
    wgslNeed: [
      "@compute",
      "@workgroup_size(64, 1, 1)",
      "var<workgroup>",
      "workgroupBarrier()",
      "atomicAdd(",
      "atomic<i32>",
      "loop {",
    ],
    wgslForbid: ["var _pc", "switch (_pc)"],
    expectLoopMerge: true,
    expectSelMerge: true,
    expectBarrier: true,
  },
  {
    file: reduceAtomicU32File,
    wgslNeed: [
      "@compute",
      "@workgroup_size(64, 1, 1)",
      "var<workgroup>",
      "workgroupBarrier()",
      "atomicAdd(",
      "atomic<u32>",
      "loop {",
    ],
    wgslForbid: ["var _pc", "switch (_pc)"],
    expectLoopMerge: true,
    expectSelMerge: true,
    expectBarrier: true,
  },
  {
    file: sgScanBroadcastFile,
    wgslNeed: ["enable subgroups;", "subgroup_invocation_id", "subgroupAdd(", "subgroupBroadcast("],
    wgslForbid: ["var _pc", "switch (_pc)", "loop {"],
    expectLoopMerge: false,
    expectSelMerge: true,
    expectBarrier: false,
  },
  {
    file: deviceHelperFile,
    wgslNeed: ["@compute", "fn _m0_iter_poly(", "loop {"],
    wgslForbid: ["var _pc", "switch (_pc)"],
    expectLoopMerge: true,
    expectSelMerge: true,
    expectBarrier: false,
  },
  {
    file: multiKernelFile,
    wgslNeed: ["@compute", "fn k_scale(", "fn k_bias("],
    wgslForbid: ["var _pc", "switch (_pc)", "loop {"],
    expectLoopMerge: false,
    expectSelMerge: true,
    expectBarrier: false,
  },
];

let passed = 0;
let failed = 0;

for (const k of positives) {
  const base = path.basename(k.file, ".ms");
  const wgslOut = path.join(tmpDir, `${base}.wgsl`);
  const spvOut = path.join(tmpDir, `${base}.spv`);

  // 1. WGSL
  const rw = await runMsc(["--emit=wgsl-mir", k.file, "-o", wgslOut]);
  if (rw.exitCode !== 0 || !fs.existsSync(wgslOut)) {
    console.error(`FAIL [wgsl] ${k.file}: exit=${rw.exitCode} ${rw.stderr.trim()}`);
    failed++;
    continue;
  }
  const wgslText = fs.readFileSync(wgslOut, "utf8");
  let wgslErr = "";
  if (!bracesBalanced(wgslText)) wgslErr = "unbalanced braces";
  for (const tok of k.wgslNeed) {
    if (!wgslText.includes(tok)) wgslErr = `missing '${tok}'`;
  }
  for (const tok of k.wgslForbid || []) {
    if (wgslText.includes(tok)) wgslErr = `forbidden '${tok}' present in WGSL`;
  }
  for (const tok of k.expectTopLevelTokens || []) {
    const d = braceDepthOfToken(wgslText, tok);
    if (d !== 1) wgslErr = `expected '${tok}' at top-level fn brace depth 1, got depth=${d}`;
  }
  if (wgslErr) {
    console.error(`FAIL [wgsl] ${k.file}: ${wgslErr}`);
    failed++;
    continue;
  }
  passed++;

  // 1b. Live naga validation (every emitted WGSL shader)
  if (nagaBin) {
    const usesSg = wgslText.includes("enable subgroups;");
    let nagaTarget = wgslOut;
    let nagaArgs = [wgslOut];
    if (usesSg) {
      // naga 31.0.1 implements subgroup ops behind --capabilities all (gfx-rs/wgpu#5555 tracks `enable subgroups;`).
      nagaTarget = path.join(tmpDir, `${base}.naga-nosg.wgsl`);
      fs.writeFileSync(nagaTarget, wgslText.replace(/^enable subgroups;\s*\n/m, ""));
      nagaArgs = ["--capabilities", "all", nagaTarget];
    }
    const nr = spawnSync(nagaBin, nagaArgs, { encoding: "utf8" });
    if (nr.status !== 0) {
      console.error(`FAIL [naga] ${k.file}: ${(nr.stderr || nr.stdout).trim()}`);
      failed++;
    } else {
      passed++;
    }
  }

  // 1c. Live tint --validate validation (every emitted WGSL shader)
  if (tintBin) {
    const tintOut = path.join(tmpDir, `${base}.tint.wgsl`);
    const tr = spawnSync(tintBin, ["--validate", "--format", "wgsl", "-o", tintOut, wgslOut], { encoding: "utf8" });
    if (tr.status !== 0) {
      console.error(`FAIL [tint] ${k.file}: ${(tr.stderr || tr.stdout).trim()}`);
      failed++;
    } else {
      passed++;
    }
  }

  // 2. SPIR-V 1.3 + live spirv-val + vulkan1.2 + structured CFG opcode checks
  const rs = await runMsc(["--emit=spirv-mir", k.file, "-o", spvOut]);
  if (rs.exitCode !== 0 || !fs.existsSync(spvOut)) {
    console.error(`FAIL [spirv] ${k.file}: exit=${rs.exitCode} ${rs.stderr.trim()}`);
    failed++;
    continue;
  }
  const spvBytes = fs.readFileSync(spvOut);
  if (spvBytes.length < 20 || spvBytes.readUInt32LE(0) !== 0x07230203) {
    console.error(`FAIL [spirv] ${k.file}: invalid SPIR-V magic/size`);
    failed++;
    continue;
  }
  const v1 = spawnSync("spirv-val", [spvOut], { encoding: "utf8" });
  if (v1.status !== 0) {
    console.error(`FAIL [spirv-val] ${k.file}: ${v1.stderr.trim() || v1.stdout.trim()}`);
    failed++;
    continue;
  }
  const v2 = spawnSync("spirv-val", ["--target-env", "vulkan1.2", spvOut], { encoding: "utf8" });
  if (v2.status !== 0) {
    console.error(`FAIL [spirv-val vulkan1.2] ${k.file}: ${v2.stderr.trim() || v2.stdout.trim()}`);
    failed++;
    continue;
  }
  const ops = scanSpirvOps(spvBytes);
  const loopMerges = ops.get(OP_LOOP_MERGE) || 0;
  const selMerges = ops.get(OP_SELECTION_MERGE) || 0;
  const barriers = ops.get(OP_CONTROL_BARRIER) || 0;
  let spvStructErr = "";
  if (k.expectLoopMerge && loopMerges < 1) spvStructErr = "expected OpLoopMerge >= 1";
  if (!k.expectLoopMerge && loopMerges !== 0)
    spvStructErr = `expected no OpLoopMerge in acyclic kernel, got ${loopMerges}`;
  if (k.expectSelMerge && selMerges < 1) spvStructErr = "expected OpSelectionMerge >= 1";
  if (k.expectBarrier && barriers < 1) spvStructErr = "expected OpControlBarrier >= 1";
  if (spvStructErr) {
    console.error(`FAIL [spirv-cfg] ${k.file}: ${spvStructErr}`);
    failed++;
    continue;
  }
  console.log(
    `  PASS ${k.file} (wgsl=${wgslText.length}B, spv=${spvBytes.length}B, sel=${selMerges}, loop=${loopMerges}, barrier=${barriers})`,
  );
  passed++;
}

// 3. Negative tests (both WGSL and SPIR-V must reject loudly with clear diagnostics)
const writeNeg = (name, src) => {
  const p = path.join(tmpDir, `${name}.ms`);
  fs.writeFileSync(p, src);
  return path.relative(nativeRoot, p);
};

const negatives = [
  {
    name: "divergent-barrier",
    file: "testsuite/modelscript/gpu/err-divergent-barrier.ms",
    match: "uniformity",
  },
  {
    name: "divergent-loop-break-barrier",
    file: writeNeg(
      "err-div-loop-break",
      `
@kernel
@workgroup_size(64, 1, 1)
export function bad_div_loop_break(dst: f32*, n: i32): void {
  let lid = local_id_x();
  for (let i = 0; i < n; i += 1) {
    if (lid < i) {
      break;
    }
    workgroup_barrier();
    unsafe { dst[lid] = i as f32; }
  }
}
`,
    ),
    match: "uniformity",
  },
  {
    name: "divergent-loop-return-barrier",
    file: writeNeg(
      "err-div-loop-ret",
      `
@kernel
@workgroup_size(64, 1, 1)
export function bad_div_loop_ret(dst: f32*, n: i32): void {
  let lid = local_id_x();
  for (let i = 0; i < n; i += 1) {
    if (lid == i) {
      return;
    }
  }
  workgroup_barrier();
  unsafe { dst[lid] = 1.0 as f32; }
}
`,
    ),
    match: "uniformity",
  },
  {
    name: "f64-storage-buffer",
    file: writeNeg(
      "err-f64-buf",
      `
@kernel
@workgroup_size(64, 1, 1)
export function bad_f64_buf(dst: f64*, n: i32): void {
  let gid = thread_id_x();
  if (gid < n) {
    unsafe { dst[gid] = 1.0; }
  }
}
`,
    ),
    match: "f64",
  },
  {
    name: "i64-storage-buffer",
    file: writeNeg(
      "err-i64-buf",
      `
@kernel
@workgroup_size(64, 1, 1)
export function bad_i64_buf(dst: i64*, n: i32): void {
  let gid = thread_id_x();
  if (gid < n) {
    unsafe { dst[gid] = 1 as i64; }
  }
}
`,
    ),
    match: "integer width",
  },
  {
    name: "u8-storage-buffer",
    file: writeNeg(
      "err-u8-buf",
      `
@kernel
@workgroup_size(64, 1, 1)
export function bad_u8_buf(dst: u8*, n: i32): void {
  let gid = thread_id_x();
  if (gid < n) {
    unsafe { dst[gid] = 1 as u8; }
  }
}
`,
    ),
    match: "integer width",
  },
  {
    name: "ptr-arith",
    file: writeNeg(
      "err-ptr-arith",
      `
@kernel
@workgroup_size(64, 1, 1)
export function bad_ptr_arith(dst: f32*, n: i32): void {
  let gid = thread_id_x();
  if (gid < n) {
    unsafe {
      let q = ((dst as usize) + 4) as f32*;
      q[gid] = 1.0 as f32;
    }
  }
}
`,
    ),
    match: "pointer",
  },
  {
    name: "vec-op",
    file: writeNeg(
      "err-vec-op",
      `
@kernel
@workgroup_size(64, 1, 1)
export function bad_vec_op(a: f32*, b: f32*, c: f32*, n: i32): void {
  let gid = thread_id_x();
  if (gid < n) {
    unsafe {
      let va = simdLoad128(a);
      let vb = simdLoad128(b);
      let vc = f32x4Add(va, vb);
      c[gid] = f32x4Extract(vc, 0);
    }
  }
}
`,
    ),
    match: "vector",
  },
  {
    name: "non-inlined-call",
    file: writeNeg(
      "err-call",
      `
function big_helper(x: f32): f32 {
  let a = x + (1.0 as f32);
  let b = a * (2.0 as f32);
  let c = b + (3.0 as f32);
  let d = c * (4.0 as f32);
  let e = d + (5.0 as f32);
  let f = e * (6.0 as f32);
  let g = f + (7.0 as f32);
  let h = g * (8.0 as f32);
  let i = h + (9.0 as f32);
  let j = i * (10.0 as f32);
  let k = j + (11.0 as f32);
  let l = k * (12.0 as f32);
  let m = l + (13.0 as f32);
  let n = m * (14.0 as f32);
  return n;
}

@kernel
@workgroup_size(64, 1, 1)
export function bad_call(dst: f32*, n: i32): void {
  let gid = thread_id_x();
  if (gid < n) {
    unsafe { dst[gid] = big_helper(gid as f32); }
  }
}
`,
    ),
    match: "non-inlined",
  },
];

for (const neg of negatives) {
  for (const emit of ["wgsl-mir", "spirv-mir"]) {
    const ext = emit === "wgsl-mir" ? "wgsl" : "spv";
    const outPath = path.join(tmpDir, `${neg.name}.${ext}`);
    const rn = await runMsc([`--emit=${emit}`, neg.file, "-o", outPath]);
    const errLower = rn.stderr.toLowerCase();
    if (rn.exitCode === 0 || !errLower.includes(neg.match)) {
      console.error(
        `FAIL [${emit} ${neg.name}]: expected exit!=0 containing '${neg.match}', got exit=${rn.exitCode} stderr=${rn.stderr.trim()}`,
      );
      failed++;
    } else {
      console.log(`  PASS [neg ${emit}] ${neg.name} (exit=${rn.exitCode}, matched '${neg.match}')`);
      passed++;
    }
  }
}

// 4. Numerical E2E GPU kernel verification via `packages/std/src/gpu/dispatch.ms`.
// Executes 5 representative kernels through `dispatch3D` / `dispatch3DPhases` and checks
// exact / ULP-bounded numerical agreement against scalar reference implementations.
const e2eSimFile = path.join(tmpDir, "gpu-e2e-dispatch.ms");
const e2eSimWasm = path.join(tmpDir, "gpu-e2e-dispatch.wasm");
fs.writeFileSync(
  e2eSimFile,
  `
import {
  GPU_BACKEND_AUTO,
  GPU_BACKEND_CPU_SIM,
  GPU_BACKEND_VULKAN,
  GPU_BACKEND_WGPU,
  GpuBackendCaps,
  GpuSimState,
  createGpuSimState,
  dispatch3D,
  dispatch3DPhases,
  gpuBackendName,
  selectGpuBackend,
  selectGpuBackendAuto,
} from "../../packages/std/src/gpu/dispatch";
import { vulkanFindMemoryType } from "../../packages/std/src/gpu/vulkan-ffi";
import {
  wgpuVersionBuild,
  wgpuVersionMajor,
  wgpuVersionMinor,
  wgpuVersionPatch,
} from "../../packages/std/src/gpu/wgpu-ffi";
import { alloc } from "../../packages/std/src/mem/arena";
import { exit } from "../../packages/std/src/sys/bootstrap/sys";

function absF32(x: f32): f32 {
  return -x if x < (0.0 as f32) else x;
}

function approxUlpF32(a: f32, b: f32, maxAbsErr: f32): bool {
  return absF32(a - b) <= maxAbsErr;
}

function failCode(code: i32): void {
  exit(code);
}

// Kernel 1: 1D SAXPY (y = a * x + y) with non-multiple-of-workgroup tail (n=130, wg=64, grid=3).
function testSaxpyE2E(): i32 {
  let n = 130;
  let a: f32 = 2.75 as f32;
  unsafe {
    let x = alloc((n as usize) * 4) as f32*;
    let y = alloc((n as usize) * 4) as f32*;
    let yRef = alloc((n as usize) * 4) as f32*;
    for (let i = 0; i < n; i += 1) {
      let xv = (((i % 17) - 8) as f32) * (0.25 as f32);
      let yv = (((i % 13) - 6) as f32) * (0.5 as f32);
      x[i] = xv;
      y[i] = yv;
      yRef[i] = a * xv + yv;
    }
    let st = createGpuSimState(64, 1, 1, 3, 1, 1, 8, 64);
    dispatch3D(st, (s: GpuSimState): void => {
      let gid = s.threadIdX();
      if (gid < n) {
        unsafe {
          y[gid] = a * x[gid] + y[gid];
        }
      }
    });
    for (let i = 0; i < n; i += 1) {
      if (!approxUlpF32(y[i], yRef[i], 0.000001 as f32)) return 11;
    }
  }
  return 0;
}

// Kernel 2: 2D 5-point stencil (local_id_x/y, workgroup_id_x/y, interior & boundary).
function testStencil2DE2E(): i32 {
  let w = 10;
  let h = 10;
  let total = w * h;
  unsafe {
    let src = alloc((total as usize) * 4) as f32*;
    let dst = alloc((total as usize) * 4) as f32*;
    let ref = alloc((total as usize) * 4) as f32*;
    for (let gy = 0; gy < h; gy += 1) {
      for (let gx = 0; gx < w; gx += 1) {
        let idx = gy * w + gx;
        src[idx] = (((gx * 3 + gy * 7) % 29) as f32) * (0.25 as f32);
        dst[idx] = -999.0 as f32;
      }
    }
    for (let gy = 0; gy < h; gy += 1) {
      for (let gx = 0; gx < w; gx += 1) {
        let idx = gy * w + gx;
        if (gx > 0 && gx < (w - 1) && gy > 0 && gy < (h - 1)) {
          ref[idx] = (0.5 as f32) * src[idx] +
            (0.125 as f32) * (src[idx - 1] + src[idx + 1] + src[idx - w] + src[idx + w]);
        } else {
          ref[idx] = src[idx];
        }
      }
    }
    // 2x2 workgroups of 8x8 -> covers 16x16 with tail clipped at 10x10
    let st = createGpuSimState(8, 8, 1, 2, 2, 1, 8, 64);
    dispatch3D(st, (s: GpuSimState): void => {
      let lx = s.localIdX();
      let ly = s.localIdY();
      let gx = s.workgroupIdX() * 8 + lx;
      let gy = s.workgroupIdY() * 8 + ly;
      if (gx < w && gy < h) {
        let idx = gy * w + gx;
        unsafe {
          if (gx > 0 && gx < (w - 1) && gy > 0 && gy < (h - 1)) {
            dst[idx] = (0.5 as f32) * src[idx] +
              (0.125 as f32) * (src[idx - 1] + src[idx + 1] + src[idx - w] + src[idx + w]);
          } else {
            dst[idx] = src[idx];
          }
        }
      }
    });
    for (let i = 0; i < total; i += 1) {
      if (!approxUlpF32(dst[i], ref[i], 0.000001 as f32)) return 21;
    }
  }
  return 0;
}

// Kernel 3: Shared-memory tiled matmul (N=10, tile=4x4, grid=3x3 -> tail-clipped boundary tiles).
function testTiledMatmulE2E(): i32 {
  let n = 10;
  let tile = 4;
  let tiles = (n + tile - 1) / tile;
  let total = n * n;
  unsafe {
    let a = alloc((total as usize) * 4) as f32*;
    let b = alloc((total as usize) * 4) as f32*;
    let c = alloc((total as usize) * 4) as f32*;
    let cRef = alloc((total as usize) * 4) as f32*;
    for (let r = 0; r < n; r += 1) {
      for (let k = 0; k < n; k += 1) {
        let idx = r * n + k;
        a[idx] = (((r * 5 + k * 3) % 11 - 5) as f32) * (0.5 as f32);
        b[idx] = (((r * 2 + k * 7) % 13 - 6) as f32) * (0.25 as f32);
        c[idx] = 0.0 as f32;
      }
    }
    for (let r = 0; r < n; r += 1) {
      for (let col = 0; col < n; col += 1) {
        let acc: f32 = 0.0 as f32;
        for (let k = 0; k < n; k += 1) {
          acc = acc + a[r * n + k] * b[k * n + col];
        }
        cRef[r * n + col] = acc;
      }
    }
    // Each tile uses 2 phases: ph=2*t loads tileA[0..15] & tileB[16..31], ph=2*t+1 multiplies & accumulates.
    let st = createGpuSimState(tile, tile, 1, tiles, tiles, 1, 8, 64);
    dispatch3DPhases(st, tiles * 2, (s: GpuSimState, ph: i32): void => {
      let lx = s.localIdX();
      let ly = s.localIdY();
      let row = s.workgroupIdY() * tile + ly;
      let col = s.workgroupIdX() * tile + lx;
      let t = ph / 2;
      if ((ph % 2) == 0) {
        let aCol = t * tile + lx;
        let bRow = t * tile + ly;
        let av: f32 = 0.0 as f32;
        let bv: f32 = 0.0 as f32;
        unsafe {
          if (row < n && aCol < n) av = a[row * n + aCol];
          if (bRow < n && col < n) bv = b[bRow * n + col];
        }
        s.sharedStoreF32(ly * tile + lx, av);
        s.sharedStoreF32(16 + ly * tile + lx, bv);
      } else {
        if (row < n && col < n) {
          let sum: f32 = 0.0 as f32;
          for (let k = 0; k < tile; k += 1) {
            sum = sum + s.sharedLoadF32(ly * tile + k) * s.sharedLoadF32(16 + k * tile + lx);
          }
          unsafe {
            c[row * n + col] = c[row * n + col] + sum;
          }
        }
      }
    });
    if (st.barrierCount != tiles * tiles * (tiles * 2 - 1)) return 31;
    for (let i = 0; i < total; i += 1) {
      if (!approxUlpF32(c[i], cRef[i], 0.00001 as f32)) return 32;
    }
  }
  return 0;
}

// Kernel 4: Workgroup tree reduction + GPU atomic accumulation (i32 & u32 across 2 workgroups).
function testReduceAtomicE2E(): i32 {
  let n = 110; // non-multiple of 64 across 2 workgroups
  unsafe {
    let srcI = alloc((n as usize) * 4) as i32*;
    let srcU = alloc((n as usize) * 4) as u32*;
    let outI = alloc(4) as i32*;
    let outU = alloc(4) as u32*;
    let outAtomicShared = alloc(4) as i32*;
    let refI = 0;
    let refU: u32 = 0 as u32;
    for (let i = 0; i < n; i += 1) {
      let vi = (i % 19) - 9;
      let vu = (i * 7 + 3) as u32;
      srcI[i] = vi;
      srcU[i] = vu;
      refI = refI + vi;
      refU = refU + vu;
    }
    outI[0] = 0;
    outU[0] = 0 as u32;
    outAtomicShared[0] = 0;

    // 2 workgroups of 64: ph=0 load, ph=1..6 tree reduce (strides 32,16,8,4,2,1), ph=7 global atomicAdd + shared atomic test
    let st = createGpuSimState(64, 1, 1, 2, 1, 1, 8, 128);
    dispatch3DPhases(st, 8, (s: GpuSimState, ph: i32): void => {
      let lid = s.localIdX();
      let gid = s.workgroupIdX() * 64 + lid;
      if (ph == 0) {
        let vi = 0;
        let vu: u32 = 0 as u32;
        if (gid < n) {
          unsafe {
            vi = srcI[gid];
            vu = srcU[gid];
          }
        }
        s.sharedStoreI32(lid, vi);
        s.sharedStoreU32(lid, vu);
        if (lid == 0) {
          s.sharedStoreI32(64, 0);
        }
      } else if (ph >= 1 && ph <= 6) {
        let stride = 32 >> (ph - 1);
        if (lid < stride) {
          s.sharedStoreI32(lid, s.sharedLoadI32(lid) + s.sharedLoadI32(lid + stride));
          s.sharedStoreU32(lid, s.sharedLoadU32(lid) + s.sharedLoadU32(lid + stride));
        }
      } else {
        // Also verify all 64 threads contending on sharedAtomicAddI32 slot 64 (sum of 1..64 = 2080 per wg)
        s.sharedAtomicAddI32(64, lid + 1);
        if (lid == 0) {
          unsafe {
            let _pi = atomicAdd<i32>(outI, s.sharedLoadI32(0), 0);
            let _pu = atomicAdd<u32>(outU, s.sharedLoadU32(0), 0);
          }
        }
      }
    });
    if (outI[0] != refI) return 41;
    if (outU[0] != refU) return 42;

    // Second pass verifying sharedAtomicAddI32 exact sum across all 64 threads in 1 workgroup
    let stSh = createGpuSimState(64, 1, 1, 1, 1, 1, 8, 128);
    dispatch3DPhases(stSh, 3, (s: GpuSimState, ph: i32): void => {
      let lid = s.localIdX();
      if (ph == 0) {
        if (lid == 0) s.sharedStoreI32(0, 0);
      } else if (ph == 1) {
        s.sharedAtomicAddI32(0, lid + 1);
      } else {
        if (lid == 0) {
          unsafe { outAtomicShared[0] = s.sharedLoadI32(0); }
        }
      }
    });
    if (outAtomicShared[0] != 2080) return 43;
  }
  return 0;
}

// Kernel 5: Subgroup inclusive scan & lane-0 broadcast across 4 subgroups of size 8 (wg=32).
function testSubgroupScanBroadcastE2E(): i32 {
  let wgSize = 32;
  let sgSize = 8;
  unsafe {
    let src = alloc((wgSize as usize) * 4) as f32*;
    let scanOut = alloc((wgSize as usize) * 4) as f32*;
    let sumOut = alloc((wgSize as usize) * 4) as f32*;
    let bcastOut = alloc((wgSize as usize) * 4) as f32*;
    let scanRef = alloc((wgSize as usize) * 4) as f32*;
    let sumRef = alloc((wgSize as usize) * 4) as f32*;
    let bcastRef = alloc((wgSize as usize) * 4) as f32*;
    for (let i = 0; i < wgSize; i += 1) {
      src[i] = (((i % 9) + 1) as f32) * (0.5 as f32);
    }
    for (let g = 0; g < wgSize / sgSize; g += 1) {
      let base = g * sgSize;
      let run: f32 = 0.0 as f32;
      for (let lane = 0; lane < sgSize; lane += 1) {
        run = run + src[base + lane];
        scanRef[base + lane] = run;
      }
      for (let lane = 0; lane < sgSize; lane += 1) {
        sumRef[base + lane] = run;
        bcastRef[base + lane] = src[base];
      }
    }

    // Hillis-Steele subgroup inclusive scan using subgroupShuffleF32(lane - offset) for offset = 1, 2, 4
    // Phases:
    //   0: init cur = src[lid], publish cur -> sgF32
    //   1: shuffle(lane - 1), add if lane >= 1, save cur -> sharedF32[lid]
    //   2: publish sharedF32[lid] -> sgF32
    //   3: shuffle(lane - 2), add if lane >= 2, save cur -> sharedF32[lid]
    //   4: publish sharedF32[lid] -> sgF32
    //   5: shuffle(lane - 4), add if lane >= 4, write scanOut[lid]
    //   6: publish original src[lid] -> sgF32 (separate phase avoids WAR race on sgF32)
    //   7: read subgroupAddF32() -> sumOut[lid], subgroupShuffleF32(0) -> bcastOut[lid]
    let st = createGpuSimState(wgSize, 1, 1, 1, 1, 1, sgSize, 64);
    dispatch3DPhases(st, 8, (s: GpuSimState, ph: i32): void => {
      let lid = s.localIdX();
      let lane = s.subgroupInvocationId();
      if (ph == 0) {
        unsafe {
          let v = src[lid];
          s.sharedStoreF32(lid, v);
          s.sgPublishF32(v);
        }
      } else if (ph == 1) {
        let cur = s.sharedLoadF32(lid);
        if (lane >= 1) cur = cur + s.subgroupShuffleF32(lane - 1);
        s.sharedStoreF32(lid, cur);
      } else if (ph == 2) {
        s.sgPublishF32(s.sharedLoadF32(lid));
      } else if (ph == 3) {
        let cur = s.sharedLoadF32(lid);
        if (lane >= 2) cur = cur + s.subgroupShuffleF32(lane - 2);
        s.sharedStoreF32(lid, cur);
      } else if (ph == 4) {
        s.sgPublishF32(s.sharedLoadF32(lid));
      } else if (ph == 5) {
        let cur = s.sharedLoadF32(lid);
        if (lane >= 4) cur = cur + s.subgroupShuffleF32(lane - 4);
        unsafe {
          scanOut[lid] = cur;
        }
      } else if (ph == 6) {
        unsafe {
          s.sgPublishF32(src[lid]);
        }
      } else {
        unsafe {
          sumOut[lid] = s.subgroupAddF32();
          bcastOut[lid] = s.subgroupShuffleF32(0);
        }
      }
    });
    for (let i = 0; i < wgSize; i += 1) {
      if (!approxUlpF32(scanOut[i], scanRef[i], 0.000001 as f32)) return 51;
      if (!approxUlpF32(sumOut[i], sumRef[i], 0.000001 as f32)) return 52;
      if (!approxUlpF32(bcastOut[i], bcastRef[i], 0.000001 as f32)) return 53;
    }
  }
  return 0;
}

function testBackendSelectionAndFfiHelpers(): i32 {
  if (selectGpuBackend(GPU_BACKEND_AUTO, true, true) != GPU_BACKEND_VULKAN) return 61;
  if (selectGpuBackend(GPU_BACKEND_AUTO, false, true) != GPU_BACKEND_WGPU) return 62;
  if (selectGpuBackend(GPU_BACKEND_AUTO, false, false) != GPU_BACKEND_CPU_SIM) return 63;
  if (selectGpuBackend(GPU_BACKEND_VULKAN, false, true) != GPU_BACKEND_WGPU) return 64;
  if (selectGpuBackend(GPU_BACKEND_WGPU, true, false) != GPU_BACKEND_CPU_SIM) return 65;
  if (selectGpuBackend(GPU_BACKEND_CPU_SIM, true, true) != GPU_BACKEND_CPU_SIM) return 66;
  if (selectGpuBackendAuto(true, false) != GPU_BACKEND_VULKAN) return 67;
  let caps = new GpuBackendCaps(true, true, GPU_BACKEND_AUTO, 0x1d000101 as u32);
  if (caps.activeBackend != GPU_BACKEND_VULKAN) return 68;
  if (wgpuVersionMajor(caps.wgpuVersion) != (29 as u32)) return 69;
  if (wgpuVersionMinor(caps.wgpuVersion) != (0 as u32)) return 70;
  if (wgpuVersionPatch(caps.wgpuVersion) != (1 as u32)) return 71;
  if (wgpuVersionBuild(caps.wgpuVersion) != (1 as u32)) return 72;
  let _n0 = gpuBackendName(GPU_BACKEND_VULKAN);
  let _n1 = gpuBackendName(GPU_BACKEND_WGPU);
  let _n2 = gpuBackendName(GPU_BACKEND_CPU_SIM);
  if ((_n0 as usize) == 0 || (_n1 as usize) == 0 || (_n2 as usize) == 0) return 73;

  // Verify vulkanFindMemoryType parsing against a synthetic VkPhysicalDeviceMemoryProperties blob.
  unsafe {
    let mp = alloc(260) as u32*;
    mp[0] = 3 as u32; // memoryTypeCount
    mp[1] = 0x01 as u32; mp[2] = 0 as u32; // type 0: DEVICE_LOCAL
    mp[3] = 0x06 as u32; mp[4] = 1 as u32; // type 1: HOST_VISIBLE | HOST_COHERENT
    mp[5] = 0x0e as u32; mp[6] = 1 as u32; // type 2: HOST_VISIBLE | HOST_COHERENT | HOST_CACHED
    let idx = vulkanFindMemoryType(mp as usize, 0x07 as u32, 0x06 as u32);
    if (idx != 1) return 74;
    let idx2 = vulkanFindMemoryType(mp as usize, 0x05 as u32, 0x06 as u32);
    if (idx2 != 2) return 75;
    let idxNone = vulkanFindMemoryType(mp as usize, 0x01 as u32, 0x06 as u32);
    if (idxNone != -1) return 76;
  }
  return 0;
}

export function main(): i32 {
  let r1 = testSaxpyE2E(); if (r1 != 0) failCode(r1);
  let r2 = testStencil2DE2E(); if (r2 != 0) failCode(r2);
  let r3 = testTiledMatmulE2E(); if (r3 != 0) failCode(r3);
  let r4 = testReduceAtomicE2E(); if (r4 != 0) failCode(r4);
  let r5 = testSubgroupScanBroadcastE2E(); if (r5 != 0) failCode(r5);
  let r6 = testBackendSelectionAndFfiHelpers(); if (r6 != 0) failCode(r6);
  return 0;
}
`,
);

// Also run individual entry functions so we get per-kernel pass/fail counts (5 distinct E2E checks).
const e2eNames = [
  "saxpy-1d",
  "stencil-2d-5pt",
  "tiled-matmul-shared",
  "reduce-tree-atomic-i32-u32",
  "subgroup-inclusive-scan-broadcast",
  "backend-selection-and-ffi-helpers",
];
const e2eCompile = await runMsc([path.relative(nativeRoot, e2eSimFile), "-o", e2eSimWasm]);
if (e2eCompile.exitCode !== 0 || !fs.existsSync(e2eSimWasm)) {
  console.error(`FAIL [e2e-compile] gpu-e2e-dispatch.ms: exit=${e2eCompile.exitCode} ${e2eCompile.stderr.trim()}`);
  failed += e2eNames.length;
} else {
  const e2eRun = spawnSync(process.execPath, [path.join(nativeRoot, "tools", "host", "run-wasm.mjs"), e2eSimWasm], {
    cwd: nativeRoot,
    encoding: "utf8",
    timeout: 60000,
  });
  if (e2eRun.status === 0) {
    for (const nm of e2eNames) {
      console.log(`  PASS [e2e dispatch] ${nm}`);
      passed++;
    }
  } else {
    const code = e2eRun.status ?? -1;
    const failedIdx =
      code >= 10 && code < 20
        ? 0
        : code >= 20 && code < 30
          ? 1
          : code >= 30 && code < 40
            ? 2
            : code >= 40 && code < 50
              ? 3
              : code >= 50
                ? 4
                : -1;
    console.error(`FAIL [e2e dispatch] exit=${code} stderr=${(e2eRun.stderr || "").trim()}`);
    for (let i = 0; i < e2eNames.length; i++) {
      if (failedIdx >= 0 && i < failedIdx) {
        console.log(`  PASS [e2e dispatch] ${e2eNames[i]}`);
        passed++;
      } else {
        console.error(`  FAIL [e2e dispatch] ${e2eNames[i]}`);
        failed++;
      }
    }
  }
}

// 5. Opt-in SPIR-V Float64 / Int64 (`setSpirvEnableF64` / `setSpirvEnableI64`) verification.
const spv64F64Path = path.join(tmpDir, "saxpy_f64.spv");
const spv64I64Path = path.join(tmpDir, "vec_add_i64.spv");
let haveSpv64 = false;
if (hasMscNative) {
  const spv64Src = path.join(tmpDir, "emit_spv64.ms");
  const spv64Wasm = path.join(tmpDir, "emit_spv64.wasm");
  const relF64 = path.relative(nativeRoot, spv64F64Path);
  const relI64 = path.relative(nativeRoot, spv64I64Path);
  fs.writeFileSync(
    spv64Src,
    `// SPDX-License-Identifier: AGPL-3.0-or-later
import { writeFile } from "../../packages/std/src/sys/bootstrap/fs";
import { exit } from "../../packages/std/src/sys/bootstrap/sys";
import { MirFunc, MirModule } from "../../packages/compiler/src/ir/mir";
import { MirBuilder } from "../../packages/compiler/src/ir/mir-builder";
import { BUILTIN_THREAD_ID_X } from "../../packages/compiler/src/ir/types";
import {
  AS_GLOBAL, CC_KERNEL, LINK_EXPORT, MIR_CC_SLT, MIR_OP_ADD, MIR_OP_BUILTIN,
  MIR_OP_FADD, MIR_OP_FMUL, MIR_OP_ICMP, MIR_OP_INDEX_ADDR, MIR_OP_LOAD, MIR_OP_STORE,
  TY_MIR_BOOL, TY_MIR_F64, TY_MIR_I32, TY_MIR_I64, TY_MIR_VOID,
} from "../../packages/compiler/src/ir/mir-types";
import { emitSpirvMir, setSpirvEnableF64, setSpirvEnableI64 } from "../../packages/compiler/src/emit/spirv-mir";

function buildSaxpyF64(): MirModule {
  let mod = new MirModule();
  let ptrF64 = mod.internPtrType(TY_MIR_F64, AS_GLOBAL);
  let name = "saxpy_f64_kernel" as u8*;
  let fn = new MirFunc(0, name as usize, 16, 0, TY_MIR_VOID, LINK_EXPORT, CC_KERNEL, 0);
  fn.wgSizeX = 64; fn.wgSizeY = 1; fn.wgSizeZ = 1;
  let b = new MirBuilder(mod, fn);
  let r0 = b.addRegion(0, -1, 0, 0, 0);
  let entry = b.addBlock(r0); let thenBlk = b.addBlock(r0); let exitBlk = b.addBlock(r0);
  let pX = b.addFuncParam(ptrF64); let pY = b.addFuncParam(ptrF64);
  let pA = b.addFuncParam(TY_MIR_F64); let pN = b.addFuncParam(TY_MIR_I32);
  b.positionAtBlock(entry);
  let gid = b.appendInst0(MIR_OP_BUILTIN, TY_MIR_I32, 0, BUILTIN_THREAD_ID_X, 0 as i64, 0);
  let cond = b.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_SLT, 0 as i64, 0, gid, pN);
  b.setTermBr(entry, cond, thenBlk, 0, 0, exitBlk, 0, 0);
  b.positionAtBlock(thenBlk);
  let pxG = b.appendInst2(MIR_OP_INDEX_ADDR, ptrF64, 0, 0, 0 as i64, 0, pX, gid);
  let xv = b.appendInst1(MIR_OP_LOAD, TY_MIR_F64, 0, 0, 0 as i64, 0, pxG);
  let ax = b.appendInst2(MIR_OP_FMUL, TY_MIR_F64, 0, 0, 0 as i64, 0, pA, xv);
  let pyG = b.appendInst2(MIR_OP_INDEX_ADDR, ptrF64, 0, 0, 0 as i64, 0, pY, gid);
  let yv = b.appendInst1(MIR_OP_LOAD, TY_MIR_F64, 0, 0, 0 as i64, 0, pyG);
  let sum = b.appendInst2(MIR_OP_FADD, TY_MIR_F64, 0, 0, 0 as i64, 0, ax, yv);
  let _st = b.appendInst2(MIR_OP_STORE, TY_MIR_VOID, 0, 0, 0 as i64, 0, pyG, sum);
  b.setTermJmp(thenBlk, exitBlk, 0, 0);
  b.positionAtBlock(exitBlk);
  b.setTermRet(exitBlk, -1);
  mod.addFunc(fn);
  return mod;
}

function buildVecAddI64(): MirModule {
  let mod = new MirModule();
  let ptrI64 = mod.internPtrType(TY_MIR_I64, AS_GLOBAL);
  let name = "vec_add_i64_kernel" as u8*;
  let fn = new MirFunc(0, name as usize, 18, 0, TY_MIR_VOID, LINK_EXPORT, CC_KERNEL, 0);
  fn.wgSizeX = 64; fn.wgSizeY = 1; fn.wgSizeZ = 1;
  let b = new MirBuilder(mod, fn);
  let r0 = b.addRegion(0, -1, 0, 0, 0);
  let entry = b.addBlock(r0); let thenBlk = b.addBlock(r0); let exitBlk = b.addBlock(r0);
  let pA = b.addFuncParam(ptrI64); let pB = b.addFuncParam(ptrI64); let pOut = b.addFuncParam(ptrI64);
  let pBias = b.addFuncParam(TY_MIR_I64); let pN = b.addFuncParam(TY_MIR_I32);
  b.positionAtBlock(entry);
  let gid = b.appendInst0(MIR_OP_BUILTIN, TY_MIR_I32, 0, BUILTIN_THREAD_ID_X, 0 as i64, 0);
  let cond = b.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_SLT, 0 as i64, 0, gid, pN);
  b.setTermBr(entry, cond, thenBlk, 0, 0, exitBlk, 0, 0);
  b.positionAtBlock(thenBlk);
  let paG = b.appendInst2(MIR_OP_INDEX_ADDR, ptrI64, 0, 0, 0 as i64, 0, pA, gid);
  let pbG = b.appendInst2(MIR_OP_INDEX_ADDR, ptrI64, 0, 0, 0 as i64, 0, pB, gid);
  let poG = b.appendInst2(MIR_OP_INDEX_ADDR, ptrI64, 0, 0, 0 as i64, 0, pOut, gid);
  let av = b.appendInst1(MIR_OP_LOAD, TY_MIR_I64, 0, 0, 0 as i64, 0, paG);
  let bv = b.appendInst1(MIR_OP_LOAD, TY_MIR_I64, 0, 0, 0 as i64, 0, pbG);
  let s1 = b.appendInst2(MIR_OP_ADD, TY_MIR_I64, 0, 0, 0 as i64, 0, av, bv);
  let s2 = b.appendInst2(MIR_OP_ADD, TY_MIR_I64, 0, 0, 0 as i64, 0, s1, pBias);
  let _st = b.appendInst2(MIR_OP_STORE, TY_MIR_VOID, 0, 0, 0 as i64, 0, poG, s2);
  b.setTermJmp(thenBlk, exitBlk, 0, 0);
  b.positionAtBlock(exitBlk);
  b.setTermRet(exitBlk, -1);
  mod.addFunc(fn);
  return mod;
}

export function main(): i32 {
  setSpirvEnableF64(true);
  let spvF = emitSpirvMir(buildSaxpyF64());
  if (writeFile("${relF64}" as usize, ${relF64.length}, spvF.data as usize, spvF.len as usize) < 0) exit(11);
  setSpirvEnableF64(false);
  setSpirvEnableI64(true);
  let spvI = emitSpirvMir(buildVecAddI64());
  if (writeFile("${relI64}" as usize, ${relI64.length}, spvI.data as usize, spvI.len as usize) < 0) exit(12);
  setSpirvEnableI64(false);
  return 0;
}
`,
  );
  const c64 = spawnSync(mscNativeBin, ["--opt-mir=0", spv64Src, "-o", spv64Wasm], {
    cwd: nativeRoot,
    encoding: "utf8",
    timeout: 60000,
  });
  if (c64.status !== 0 || !fs.existsSync(spv64Wasm)) {
    console.error(`FAIL [spirv-64 compile]: ${(c64.stderr || c64.stdout).trim()}`);
    failed += 2;
  } else {
    const r64 = spawnSync(process.execPath, [path.join(nativeRoot, "tools", "host", "run-wasm.mjs"), spv64Wasm], {
      cwd: nativeRoot,
      encoding: "utf8",
      timeout: 60000,
    });
    if (r64.status !== 0) {
      console.error(`FAIL [spirv-64 run]: ${(r64.stderr || r64.stdout).trim()}`);
      failed += 2;
    } else {
      const scan64 = (file) => {
        const b = fs.readFileSync(file);
        let off = 20;
        let capF64 = false;
        let capI64 = false;
        let tyF64 = false;
        let tyI64 = false;
        let stride8 = false;
        while (off + 4 <= b.length) {
          const w = b.readUInt32LE(off);
          const wc = w >>> 16;
          const op = w & 0xffff;
          if (wc === 0) break;
          if (op === 17 && wc === 2) {
            const cap = b.readUInt32LE(off + 4);
            if (cap === 10) capF64 = true;
            if (cap === 11) capI64 = true;
          } else if (op === 22 && wc === 3 && b.readUInt32LE(off + 8) === 64) {
            tyF64 = true;
          } else if (op === 21 && wc === 4 && b.readUInt32LE(off + 8) === 64) {
            tyI64 = true;
          } else if (op === 71 && wc === 4 && b.readUInt32LE(off + 8) === 6 && b.readUInt32LE(off + 12) === 8) {
            stride8 = true;
          }
          off += wc * 4;
        }
        return { capF64, capI64, tyF64, tyI64, stride8, size: b.length };
      };
      const sf = scan64(spv64F64Path);
      const vf = spawnSync("spirv-val", ["--target-env", "vulkan1.2", spv64F64Path], { encoding: "utf8" });
      if (vf.status === 0 && sf.capF64 && sf.tyF64 && sf.stride8) {
        console.log(`  PASS [spirv-64] saxpy-f64 (spv=${sf.size}B, Float64+ArrayStride=8, vulkan1.2 ok)`);
        passed++;
      } else {
        console.error(`FAIL [spirv-64] saxpy-f64: ${JSON.stringify(sf)} ${(vf.stderr || "").trim()}`);
        failed++;
      }
      const si = scan64(spv64I64Path);
      const vi = spawnSync("spirv-val", ["--target-env", "vulkan1.2", spv64I64Path], { encoding: "utf8" });
      if (vi.status === 0 && si.capI64 && si.tyI64 && si.stride8) {
        console.log(`  PASS [spirv-64] vec-add-i64 (spv=${si.size}B, Int64+ArrayStride=8, vulkan1.2 ok)`);
        passed++;
      } else {
        console.error(`FAIL [spirv-64] vec-add-i64: ${JSON.stringify(si)} ${(vi.stderr || "").trim()}`);
        failed++;
      }
      haveSpv64 = vf.status === 0 && vi.status === 0;
    }
  }
}

// 6. Live Hardware GPU Execution Verification (Vulkan 1.4 Intel ARL + wgpu-native).
if (gccBin && hasVulkanLib && hasVulkanHdr && hasWgpuLib && hasWgpuHdr) {
  const runnerSrc = path.join(tmpDir, "gpu_host_runner.c");
  const runnerBin = path.join(tmpDir, "gpu_host_runner");
  fs.writeFileSync(
    runnerSrc,
    `// SPDX-License-Identifier: AGPL-3.0-or-later
#define _POSIX_C_SOURCE 200809L
#include <dlfcn.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <vulkan/vulkan.h>
#include <webgpu/wgpu.h>

typedef struct { int is_uniform; const char *path; uint8_t *data; size_t size; } BufArg;

static uint8_t *read_all(const char *path, size_t *out_size) {
  FILE *f = fopen(path, "rb");
  if (!f) { fprintf(stderr, "cannot open %s\\n", path); return NULL; }
  fseek(f, 0, SEEK_END);
  long sz = ftell(f);
  fseek(f, 0, SEEK_SET);
  if (sz < 0) { fclose(f); return NULL; }
  uint8_t *buf = (uint8_t *)malloc((size_t)sz + 1);
  if (!buf) { fclose(f); return NULL; }
  size_t rd = fread(buf, 1, (size_t)sz, f);
  fclose(f);
  if (rd != (size_t)sz) { free(buf); return NULL; }
  buf[sz] = 0;
  *out_size = (size_t)sz;
  return buf;
}

static int write_all(const char *path, const uint8_t *data, size_t size) {
  FILE *f = fopen(path, "wb");
  if (!f) return -1;
  size_t wr = fwrite(data, 1, size, f);
  fclose(f);
  return wr == size ? 0 : -1;
}

static uint32_t find_mem_type(const VkPhysicalDeviceMemoryProperties *props, uint32_t bits, VkMemoryPropertyFlags req) {
  for (uint32_t i = 0; i < props->memoryTypeCount; i++) {
    if ((bits & (1u << i)) && (props->memoryTypes[i].propertyFlags & req) == req) return i;
  }
  return UINT32_MAX;
}

static int run_vulkan(int argc, char **argv) {
  if (argc < 8) return 2;
  const char *spv_path = argv[2];
  const char *entry = argv[3];
  uint32_t gx = (uint32_t)strtoul(argv[4], NULL, 10);
  uint32_t gy = (uint32_t)strtoul(argv[5], NULL, 10);
  uint32_t gz = (uint32_t)strtoul(argv[6], NULL, 10);
  int enable64 = atoi(argv[7]);
  int nbuf = argc - 8;
  BufArg *bufs = (BufArg *)calloc((size_t)(nbuf > 0 ? nbuf : 1), sizeof(BufArg));
  for (int i = 0; i < nbuf; i++) {
    const char *spec = argv[8 + i];
    bufs[i].is_uniform = (spec[0] == 'u' && spec[1] == ':') ? 1 : 0;
    bufs[i].path = spec + 2;
    bufs[i].data = read_all(bufs[i].path, &bufs[i].size);
    if (!bufs[i].data) return 3;
  }
  size_t spv_size = 0;
  uint8_t *spv = read_all(spv_path, &spv_size);
  if (!spv || (spv_size % 4) != 0) return 3;

  void *lib = dlopen("/usr/lib/x86_64-linux-gnu/libvulkan.so.1", RTLD_LAZY);
  if (!lib) return 10;
  #define VK_LOAD(name) PFN_##name p_##name = (PFN_##name)dlsym(lib, #name); if (!p_##name) return 11;
  VK_LOAD(vkCreateInstance); VK_LOAD(vkDestroyInstance); VK_LOAD(vkEnumeratePhysicalDevices);
  VK_LOAD(vkGetPhysicalDeviceProperties); VK_LOAD(vkGetPhysicalDeviceFeatures);
  VK_LOAD(vkGetPhysicalDeviceMemoryProperties); VK_LOAD(vkGetPhysicalDeviceQueueFamilyProperties);
  VK_LOAD(vkCreateDevice); VK_LOAD(vkDestroyDevice); VK_LOAD(vkGetDeviceQueue);
  VK_LOAD(vkCreateBuffer); VK_LOAD(vkDestroyBuffer); VK_LOAD(vkGetBufferMemoryRequirements);
  VK_LOAD(vkAllocateMemory); VK_LOAD(vkFreeMemory); VK_LOAD(vkBindBufferMemory);
  VK_LOAD(vkMapMemory); VK_LOAD(vkUnmapMemory);
  VK_LOAD(vkCreateShaderModule); VK_LOAD(vkDestroyShaderModule);
  VK_LOAD(vkCreateDescriptorSetLayout); VK_LOAD(vkDestroyDescriptorSetLayout);
  VK_LOAD(vkCreatePipelineLayout); VK_LOAD(vkDestroyPipelineLayout);
  VK_LOAD(vkCreateComputePipelines); VK_LOAD(vkDestroyPipeline);
  VK_LOAD(vkCreateDescriptorPool); VK_LOAD(vkDestroyDescriptorPool);
  VK_LOAD(vkAllocateDescriptorSets); VK_LOAD(vkUpdateDescriptorSets);
  VK_LOAD(vkCreateCommandPool); VK_LOAD(vkDestroyCommandPool);
  VK_LOAD(vkAllocateCommandBuffers); VK_LOAD(vkBeginCommandBuffer); VK_LOAD(vkEndCommandBuffer);
  VK_LOAD(vkCmdBindPipeline); VK_LOAD(vkCmdBindDescriptorSets); VK_LOAD(vkCmdDispatch);
  VK_LOAD(vkQueueSubmit); VK_LOAD(vkQueueWaitIdle);

  VkApplicationInfo app = { .sType = VK_STRUCTURE_TYPE_APPLICATION_INFO, .pApplicationName = "msc-gpu-test", .apiVersion = VK_API_VERSION_1_2 };
  VkInstanceCreateInfo ici = { .sType = VK_STRUCTURE_TYPE_INSTANCE_CREATE_INFO, .pApplicationInfo = &app };
  VkInstance inst = VK_NULL_HANDLE;
  if (p_vkCreateInstance(&ici, NULL, &inst) != VK_SUCCESS) return 12;

  uint32_t dev_count = 0;
  p_vkEnumeratePhysicalDevices(inst, &dev_count, NULL);
  if (dev_count == 0) return 13;
  VkPhysicalDevice *devs = (VkPhysicalDevice *)calloc(dev_count, sizeof(VkPhysicalDevice));
  p_vkEnumeratePhysicalDevices(inst, &dev_count, devs);
  VkPhysicalDevice phys = devs[0];
  VkPhysicalDeviceProperties chosen_props;
  memset(&chosen_props, 0, sizeof(chosen_props));
  int best_score = -1;
  for (uint32_t i = 0; i < dev_count; i++) {
    VkPhysicalDeviceProperties pr;
    p_vkGetPhysicalDeviceProperties(devs[i], &pr);
    int score = (pr.deviceType == VK_PHYSICAL_DEVICE_TYPE_DISCRETE_GPU) ? 3 :
                (pr.deviceType == VK_PHYSICAL_DEVICE_TYPE_INTEGRATED_GPU) ? 2 :
                (pr.deviceType == VK_PHYSICAL_DEVICE_TYPE_CPU) ? 0 : 1;
    if (score > best_score) { best_score = score; phys = devs[i]; chosen_props = pr; }
  }
  free(devs);

  uint32_t qf_count = 0;
  p_vkGetPhysicalDeviceQueueFamilyProperties(phys, &qf_count, NULL);
  VkQueueFamilyProperties *qfs = (VkQueueFamilyProperties *)calloc(qf_count, sizeof(VkQueueFamilyProperties));
  p_vkGetPhysicalDeviceQueueFamilyProperties(phys, &qf_count, qfs);
  uint32_t comp_qf = UINT32_MAX;
  for (uint32_t i = 0; i < qf_count; i++) {
    if (qfs[i].queueFlags & VK_QUEUE_COMPUTE_BIT) { comp_qf = i; break; }
  }
  free(qfs);
  if (comp_qf == UINT32_MAX) return 14;

  VkPhysicalDeviceFeatures avail_feat, req_feat;
  p_vkGetPhysicalDeviceFeatures(phys, &avail_feat);
  memset(&req_feat, 0, sizeof(req_feat));
  if (enable64) {
    if (!avail_feat.shaderFloat64 || !avail_feat.shaderInt64) return 15;
    req_feat.shaderFloat64 = VK_TRUE;
    req_feat.shaderInt64 = VK_TRUE;
  }

  float prio = 1.0f;
  VkDeviceQueueCreateInfo qci = { .sType = VK_STRUCTURE_TYPE_DEVICE_QUEUE_CREATE_INFO, .queueFamilyIndex = comp_qf, .queueCount = 1, .pQueuePriorities = &prio };
  VkDeviceCreateInfo dci = { .sType = VK_STRUCTURE_TYPE_DEVICE_CREATE_INFO, .queueCreateInfoCount = 1, .pQueueCreateInfos = &qci, .pEnabledFeatures = &req_feat };
  VkDevice dev = VK_NULL_HANDLE;
  if (p_vkCreateDevice(phys, &dci, NULL, &dev) != VK_SUCCESS) return 16;
  VkQueue queue = VK_NULL_HANDLE;
  p_vkGetDeviceQueue(dev, comp_qf, 0, &queue);
  VkPhysicalDeviceMemoryProperties mem_props;
  p_vkGetPhysicalDeviceMemoryProperties(phys, &mem_props);
  printf("VULKAN_DEVICE=%s api=%u.%u.%u\\n", chosen_props.deviceName,
         VK_VERSION_MAJOR(chosen_props.apiVersion), VK_VERSION_MINOR(chosen_props.apiVersion), VK_VERSION_PATCH(chosen_props.apiVersion));

  VkBuffer *vkbufs = (VkBuffer *)calloc((size_t)(nbuf > 0 ? nbuf : 1), sizeof(VkBuffer));
  VkDeviceMemory *vkmems = (VkDeviceMemory *)calloc((size_t)(nbuf > 0 ? nbuf : 1), sizeof(VkDeviceMemory));
  VkDescriptorSetLayoutBinding *bindings = (VkDescriptorSetLayoutBinding *)calloc((size_t)(nbuf > 0 ? nbuf : 1), sizeof(VkDescriptorSetLayoutBinding));
  VkDescriptorBufferInfo *dbis = (VkDescriptorBufferInfo *)calloc((size_t)(nbuf > 0 ? nbuf : 1), sizeof(VkDescriptorBufferInfo));
  VkWriteDescriptorSet *writes = (VkWriteDescriptorSet *)calloc((size_t)(nbuf > 0 ? nbuf : 1), sizeof(VkWriteDescriptorSet));

  uint32_t n_sb = 0, n_ub = 0;
  for (int i = 0; i < nbuf; i++) {
    VkBufferUsageFlags usage = bufs[i].is_uniform ? VK_BUFFER_USAGE_UNIFORM_BUFFER_BIT : VK_BUFFER_USAGE_STORAGE_BUFFER_BIT;
    VkBufferCreateInfo bci = { .sType = VK_STRUCTURE_TYPE_BUFFER_CREATE_INFO, .size = bufs[i].size > 0 ? bufs[i].size : 16, .usage = usage, .sharingMode = VK_SHARING_MODE_EXCLUSIVE };
    if (p_vkCreateBuffer(dev, &bci, NULL, &vkbufs[i]) != VK_SUCCESS) return 17;
    VkMemoryRequirements mr;
    p_vkGetBufferMemoryRequirements(dev, vkbufs[i], &mr);
    uint32_t mt = find_mem_type(&mem_props, mr.memoryTypeBits, VK_MEMORY_PROPERTY_HOST_VISIBLE_BIT | VK_MEMORY_PROPERTY_HOST_COHERENT_BIT);
    if (mt == UINT32_MAX) return 18;
    VkMemoryAllocateInfo mai = { .sType = VK_STRUCTURE_TYPE_MEMORY_ALLOCATE_INFO, .allocationSize = mr.size, .memoryTypeIndex = mt };
    if (p_vkAllocateMemory(dev, &mai, NULL, &vkmems[i]) != VK_SUCCESS) return 19;
    p_vkBindBufferMemory(dev, vkbufs[i], vkmems[i], 0);
    void *mapped = NULL;
    p_vkMapMemory(dev, vkmems[i], 0, bufs[i].size > 0 ? bufs[i].size : 16, 0, &mapped);
    if (bufs[i].size > 0) memcpy(mapped, bufs[i].data, bufs[i].size);
    p_vkUnmapMemory(dev, vkmems[i]);
    if (bufs[i].is_uniform) n_ub++; else n_sb++;
    bindings[i] = (VkDescriptorSetLayoutBinding){ .binding = (uint32_t)i, .descriptorType = bufs[i].is_uniform ? VK_DESCRIPTOR_TYPE_UNIFORM_BUFFER : VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, .descriptorCount = 1, .stageFlags = VK_SHADER_STAGE_COMPUTE_BIT };
    dbis[i] = (VkDescriptorBufferInfo){ .buffer = vkbufs[i], .offset = 0, .range = VK_WHOLE_SIZE };
  }

  VkShaderModuleCreateInfo smci = { .sType = VK_STRUCTURE_TYPE_SHADER_MODULE_CREATE_INFO, .codeSize = spv_size, .pCode = (const uint32_t *)spv };
  VkShaderModule smod = VK_NULL_HANDLE;
  if (p_vkCreateShaderModule(dev, &smci, NULL, &smod) != VK_SUCCESS) return 20;
  VkDescriptorSetLayoutCreateInfo dslci = { .sType = VK_STRUCTURE_TYPE_DESCRIPTOR_SET_LAYOUT_CREATE_INFO, .bindingCount = (uint32_t)nbuf, .pBindings = bindings };
  VkDescriptorSetLayout dsl = VK_NULL_HANDLE;
  if (p_vkCreateDescriptorSetLayout(dev, &dslci, NULL, &dsl) != VK_SUCCESS) return 21;
  VkPipelineLayoutCreateInfo plci = { .sType = VK_STRUCTURE_TYPE_PIPELINE_LAYOUT_CREATE_INFO, .setLayoutCount = 1, .pSetLayouts = &dsl };
  VkPipelineLayout pl = VK_NULL_HANDLE;
  if (p_vkCreatePipelineLayout(dev, &plci, NULL, &pl) != VK_SUCCESS) return 22;
  VkComputePipelineCreateInfo cpci = {
    .sType = VK_STRUCTURE_TYPE_COMPUTE_PIPELINE_CREATE_INFO,
    .stage = { .sType = VK_STRUCTURE_TYPE_PIPELINE_SHADER_STAGE_CREATE_INFO, .stage = VK_SHADER_STAGE_COMPUTE_BIT, .module = smod, .pName = entry },
    .layout = pl,
  };
  VkPipeline pipe = VK_NULL_HANDLE;
  if (p_vkCreateComputePipelines(dev, VK_NULL_HANDLE, 1, &cpci, NULL, &pipe) != VK_SUCCESS) return 23;

  VkDescriptorPoolSize psizes[2];
  uint32_t np = 0;
  if (n_sb > 0) psizes[np++] = (VkDescriptorPoolSize){ .type = VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, .descriptorCount = n_sb };
  if (n_ub > 0) psizes[np++] = (VkDescriptorPoolSize){ .type = VK_DESCRIPTOR_TYPE_UNIFORM_BUFFER, .descriptorCount = n_ub };
  VkDescriptorPoolCreateInfo dpci = { .sType = VK_STRUCTURE_TYPE_DESCRIPTOR_POOL_CREATE_INFO, .maxSets = 1, .poolSizeCount = np, .pPoolSizes = psizes };
  VkDescriptorPool dpool = VK_NULL_HANDLE;
  if (p_vkCreateDescriptorPool(dev, &dpci, NULL, &dpool) != VK_SUCCESS) return 24;
  VkDescriptorSetAllocateInfo dsai = { .sType = VK_STRUCTURE_TYPE_DESCRIPTOR_SET_ALLOCATE_INFO, .descriptorPool = dpool, .descriptorSetCount = 1, .pSetLayouts = &dsl };
  VkDescriptorSet dset = VK_NULL_HANDLE;
  if (p_vkAllocateDescriptorSets(dev, &dsai, &dset) != VK_SUCCESS) return 25;
  for (int i = 0; i < nbuf; i++) {
    writes[i] = (VkWriteDescriptorSet){
      .sType = VK_STRUCTURE_TYPE_WRITE_DESCRIPTOR_SET, .dstSet = dset, .dstBinding = (uint32_t)i,
      .descriptorCount = 1, .descriptorType = bufs[i].is_uniform ? VK_DESCRIPTOR_TYPE_UNIFORM_BUFFER : VK_DESCRIPTOR_TYPE_STORAGE_BUFFER,
      .pBufferInfo = &dbis[i],
    };
  }
  p_vkUpdateDescriptorSets(dev, (uint32_t)nbuf, writes, 0, NULL);

  VkCommandPoolCreateInfo cmdpci = { .sType = VK_STRUCTURE_TYPE_COMMAND_POOL_CREATE_INFO, .queueFamilyIndex = comp_qf };
  VkCommandPool cpool = VK_NULL_HANDLE;
  if (p_vkCreateCommandPool(dev, &cmdpci, NULL, &cpool) != VK_SUCCESS) return 26;
  VkCommandBufferAllocateInfo cbai = { .sType = VK_STRUCTURE_TYPE_COMMAND_BUFFER_ALLOCATE_INFO, .commandPool = cpool, .level = VK_COMMAND_BUFFER_LEVEL_PRIMARY, .commandBufferCount = 1 };
  VkCommandBuffer cbuf = VK_NULL_HANDLE;
  if (p_vkAllocateCommandBuffers(dev, &cbai, &cbuf) != VK_SUCCESS) return 27;
  VkCommandBufferBeginInfo cbbi = { .sType = VK_STRUCTURE_TYPE_COMMAND_BUFFER_BEGIN_INFO, .flags = VK_COMMAND_BUFFER_USAGE_ONE_TIME_SUBMIT_BIT };
  p_vkBeginCommandBuffer(cbuf, &cbbi);
  p_vkCmdBindPipeline(cbuf, VK_PIPELINE_BIND_POINT_COMPUTE, pipe);
  p_vkCmdBindDescriptorSets(cbuf, VK_PIPELINE_BIND_POINT_COMPUTE, pl, 0, 1, &dset, 0, NULL);
  p_vkCmdDispatch(cbuf, gx, gy, gz);
  p_vkEndCommandBuffer(cbuf);

  VkSubmitInfo si = { .sType = VK_STRUCTURE_TYPE_SUBMIT_INFO, .commandBufferCount = 1, .pCommandBuffers = &cbuf };
  if (p_vkQueueSubmit(queue, 1, &si, VK_NULL_HANDLE) != VK_SUCCESS) return 28;
  if (p_vkQueueWaitIdle(queue) != VK_SUCCESS) return 29;

  for (int i = 0; i < nbuf; i++) {
    if (!bufs[i].is_uniform && bufs[i].size > 0) {
      void *mapped = NULL;
      p_vkMapMemory(dev, vkmems[i], 0, bufs[i].size, 0, &mapped);
      if (write_all(bufs[i].path, (const uint8_t *)mapped, bufs[i].size) != 0) return 30;
      p_vkUnmapMemory(dev, vkmems[i]);
    }
  }
  p_vkDestroyCommandPool(dev, cpool, NULL);
  p_vkDestroyDescriptorPool(dev, dpool, NULL);
  p_vkDestroyPipeline(dev, pipe, NULL);
  p_vkDestroyPipelineLayout(dev, pl, NULL);
  p_vkDestroyDescriptorSetLayout(dev, dsl, NULL);
  p_vkDestroyShaderModule(dev, smod, NULL);
  for (int i = 0; i < nbuf; i++) { p_vkDestroyBuffer(dev, vkbufs[i], NULL); p_vkFreeMemory(dev, vkmems[i], NULL); free(bufs[i].data); }
  p_vkDestroyDevice(dev, NULL);
  p_vkDestroyInstance(inst, NULL);
  free(spv); free(bufs); free(vkbufs); free(vkmems); free(bindings); free(dbis); free(writes);
  dlclose(lib);
  return 0;
}

typedef struct { WGPUAdapter adapter; int done; WGPURequestAdapterStatus status; } WgpuAdState;
typedef struct { WGPUDevice device; int done; WGPURequestDeviceStatus status; } WgpuDvState;
typedef struct { int done; WGPUMapAsyncStatus status; } WgpuMapState;

static void on_adapter(WGPURequestAdapterStatus st, WGPUAdapter ad, WGPUStringView msg, void *u1, void *u2) {
  (void)msg; (void)u2; WgpuAdState *s = (WgpuAdState *)u1; s->adapter = ad; s->status = st; s->done = 1;
}
static void on_device(WGPURequestDeviceStatus st, WGPUDevice dv, WGPUStringView msg, void *u1, void *u2) {
  (void)u2; (void)msg; WgpuDvState *s = (WgpuDvState *)u1; s->device = dv; s->status = st; s->done = 1;
}
static void on_map(WGPUMapAsyncStatus st, WGPUStringView msg, void *u1, void *u2) {
  (void)msg; (void)u2; WgpuMapState *s = (WgpuMapState *)u1; s->status = st; s->done = 1;
}

static int run_wgpu(int argc, char **argv) {
  if (argc < 7) return 2;
  const char *wgsl_path = argv[2];
  const char *entry = argv[3];
  uint32_t gx = (uint32_t)strtoul(argv[4], NULL, 10);
  uint32_t gy = (uint32_t)strtoul(argv[5], NULL, 10);
  uint32_t gz = (uint32_t)strtoul(argv[6], NULL, 10);
  int nbuf = argc - 7;
  BufArg *bufs = (BufArg *)calloc((size_t)(nbuf > 0 ? nbuf : 1), sizeof(BufArg));
  for (int i = 0; i < nbuf; i++) {
    const char *spec = argv[7 + i];
    bufs[i].is_uniform = (spec[0] == 'u' && spec[1] == ':') ? 1 : 0;
    bufs[i].path = spec + 2;
    bufs[i].data = read_all(bufs[i].path, &bufs[i].size);
    if (!bufs[i].data) return 3;
  }
  size_t wgsl_size = 0;
  uint8_t *wgsl = read_all(wgsl_path, &wgsl_size);
  if (!wgsl) return 3;

  void *lib = dlopen("/usr/local/lib/libwgpu_native.so", RTLD_LAZY);
  if (!lib) return 10;
  #define WG_LOAD(name) typeof(name) *p_##name = (typeof(name) *)dlsym(lib, #name); if (!p_##name) return 11;
  WG_LOAD(wgpuGetVersion); WG_LOAD(wgpuCreateInstance); WG_LOAD(wgpuInstanceRelease); WG_LOAD(wgpuInstanceRequestAdapter);
  WG_LOAD(wgpuAdapterGetInfo); WG_LOAD(wgpuAdapterInfoFreeMembers); WG_LOAD(wgpuAdapterRequestDevice); WG_LOAD(wgpuAdapterRelease);
  WG_LOAD(wgpuDeviceGetQueue); WG_LOAD(wgpuDeviceCreateBuffer); WG_LOAD(wgpuDeviceCreateShaderModule);
  WG_LOAD(wgpuDeviceCreateBindGroupLayout); WG_LOAD(wgpuDeviceCreatePipelineLayout);
  WG_LOAD(wgpuDeviceCreateComputePipeline); WG_LOAD(wgpuDeviceCreateBindGroup);
  WG_LOAD(wgpuDeviceCreateCommandEncoder); WG_LOAD(wgpuDevicePoll); WG_LOAD(wgpuDeviceRelease);
  WG_LOAD(wgpuQueueWriteBuffer); WG_LOAD(wgpuQueueSubmit); WG_LOAD(wgpuQueueRelease);
  WG_LOAD(wgpuCommandEncoderBeginComputePass); WG_LOAD(wgpuComputePassEncoderSetPipeline);
  WG_LOAD(wgpuComputePassEncoderSetBindGroup); WG_LOAD(wgpuComputePassEncoderDispatchWorkgroups);
  WG_LOAD(wgpuComputePassEncoderEnd); WG_LOAD(wgpuComputePassEncoderRelease);
  WG_LOAD(wgpuCommandEncoderCopyBufferToBuffer); WG_LOAD(wgpuCommandEncoderFinish); WG_LOAD(wgpuCommandEncoderRelease);
  WG_LOAD(wgpuCommandBufferRelease); WG_LOAD(wgpuBufferMapAsync); WG_LOAD(wgpuBufferGetConstMappedRange);
  WG_LOAD(wgpuBufferUnmap); WG_LOAD(wgpuBufferDestroy); WG_LOAD(wgpuBufferRelease);
  WG_LOAD(wgpuBindGroupRelease); WG_LOAD(wgpuBindGroupLayoutRelease);
  WG_LOAD(wgpuPipelineLayoutRelease); WG_LOAD(wgpuComputePipelineRelease); WG_LOAD(wgpuShaderModuleRelease);

  uint32_t ver = p_wgpuGetVersion();
  printf("WGPU_VERSION=%u.%u.%u.%u\\n", (ver >> 24) & 0xff, (ver >> 16) & 0xff, (ver >> 8) & 0xff, ver & 0xff);
  WGPUInstanceDescriptor idesc = WGPU_INSTANCE_DESCRIPTOR_INIT;
  WGPUInstance inst = p_wgpuCreateInstance(&idesc);
  if (!inst) return 12;
  WgpuAdState ad_st = {0};
  WGPURequestAdapterOptions aopts = WGPU_REQUEST_ADAPTER_OPTIONS_INIT;
  aopts.powerPreference = WGPUPowerPreference_HighPerformance;
  WGPURequestAdapterCallbackInfo aci = { .mode = WGPUCallbackMode_AllowProcessEvents, .callback = on_adapter, .userdata1 = &ad_st };
  p_wgpuInstanceRequestAdapter(inst, &aopts, aci);
  if (!ad_st.done || ad_st.status != WGPURequestAdapterStatus_Success || !ad_st.adapter) return 13;
  WGPUAdapterInfo info = WGPU_ADAPTER_INFO_INIT;
  p_wgpuAdapterGetInfo(ad_st.adapter, &info);
  printf("WGPU_ADAPTER=%.*s backend=%u\\n", (int)info.device.length, info.device.data ? info.device.data : "unknown", (unsigned)info.backendType);
  p_wgpuAdapterInfoFreeMembers(info);

  WgpuDvState dv_st = {0};
  WGPUDeviceDescriptor ddesc = WGPU_DEVICE_DESCRIPTOR_INIT;
  WGPURequestDeviceCallbackInfo dci = { .mode = WGPUCallbackMode_AllowProcessEvents, .callback = on_device, .userdata1 = &dv_st };
  p_wgpuAdapterRequestDevice(ad_st.adapter, &ddesc, dci);
  if (!dv_st.done || dv_st.status != WGPURequestDeviceStatus_Success || !dv_st.device) return 14;
  WGPUDevice dev = dv_st.device;
  WGPUQueue queue = p_wgpuDeviceGetQueue(dev);

  WGPUShaderSourceWGSL wgsl_src = WGPU_SHADER_SOURCE_WGSL_INIT;
  wgsl_src.code = (WGPUStringView){ .data = (const char *)wgsl, .length = wgsl_size };
  WGPUShaderModuleDescriptor smd = WGPU_SHADER_MODULE_DESCRIPTOR_INIT;
  smd.nextInChain = &wgsl_src.chain;
  WGPUShaderModule smod = p_wgpuDeviceCreateShaderModule(dev, &smd);
  if (!smod) return 15;

  WGPUBuffer *wbufs = (WGPUBuffer *)calloc((size_t)(nbuf > 0 ? nbuf : 1), sizeof(WGPUBuffer));
  WGPUBuffer *staging = (WGPUBuffer *)calloc((size_t)(nbuf > 0 ? nbuf : 1), sizeof(WGPUBuffer));
  WGPUBindGroupLayoutEntry *lentries = (WGPUBindGroupLayoutEntry *)calloc((size_t)(nbuf > 0 ? nbuf : 1), sizeof(WGPUBindGroupLayoutEntry));
  WGPUBindGroupEntry *bgentries = (WGPUBindGroupEntry *)calloc((size_t)(nbuf > 0 ? nbuf : 1), sizeof(WGPUBindGroupEntry));

  for (int i = 0; i < nbuf; i++) {
    uint64_t bsz = bufs[i].size > 0 ? (uint64_t)((bufs[i].size + 3u) & ~3u) : 16u;
    WGPUBufferDescriptor bd = WGPU_BUFFER_DESCRIPTOR_INIT;
    bd.size = bsz;
    bd.usage = bufs[i].is_uniform ? (WGPUBufferUsage_Uniform | WGPUBufferUsage_CopyDst) : (WGPUBufferUsage_Storage | WGPUBufferUsage_CopyDst | WGPUBufferUsage_CopySrc);
    wbufs[i] = p_wgpuDeviceCreateBuffer(dev, &bd);
    if (bufs[i].size > 0) p_wgpuQueueWriteBuffer(queue, wbufs[i], 0, bufs[i].data, bufs[i].size);
    if (!bufs[i].is_uniform) {
      WGPUBufferDescriptor sd = WGPU_BUFFER_DESCRIPTOR_INIT;
      sd.size = bsz; sd.usage = WGPUBufferUsage_MapRead | WGPUBufferUsage_CopyDst;
      staging[i] = p_wgpuDeviceCreateBuffer(dev, &sd);
    }
    WGPUBindGroupLayoutEntry le = WGPU_BIND_GROUP_LAYOUT_ENTRY_INIT;
    le.binding = (uint32_t)i; le.visibility = WGPUShaderStage_Compute;
    le.buffer.type = bufs[i].is_uniform ? WGPUBufferBindingType_Uniform : WGPUBufferBindingType_Storage;
    lentries[i] = le;
    WGPUBindGroupEntry be = WGPU_BIND_GROUP_ENTRY_INIT;
    be.binding = (uint32_t)i; be.buffer = wbufs[i]; be.offset = 0; be.size = bsz;
    bgentries[i] = be;
  }

  WGPUBindGroupLayoutDescriptor bgld = WGPU_BIND_GROUP_LAYOUT_DESCRIPTOR_INIT;
  bgld.entryCount = (size_t)nbuf; bgld.entries = lentries;
  WGPUBindGroupLayout bgl = p_wgpuDeviceCreateBindGroupLayout(dev, &bgld);
  WGPUPipelineLayoutDescriptor pld = WGPU_PIPELINE_LAYOUT_DESCRIPTOR_INIT;
  pld.bindGroupLayoutCount = 1; pld.bindGroupLayouts = &bgl;
  WGPUPipelineLayout pl = p_wgpuDeviceCreatePipelineLayout(dev, &pld);
  WGPUComputePipelineDescriptor cpd = WGPU_COMPUTE_PIPELINE_DESCRIPTOR_INIT;
  cpd.layout = pl; cpd.compute.module = smod;
  cpd.compute.entryPoint = (WGPUStringView){ .data = entry, .length = strlen(entry) };
  WGPUComputePipeline pipe = p_wgpuDeviceCreateComputePipeline(dev, &cpd);
  if (!pipe) return 16;
  WGPUBindGroupDescriptor bgd = WGPU_BIND_GROUP_DESCRIPTOR_INIT;
  bgd.layout = bgl; bgd.entryCount = (size_t)nbuf; bgd.entries = bgentries;
  WGPUBindGroup bg = p_wgpuDeviceCreateBindGroup(dev, &bgd);

  WGPUCommandEncoderDescriptor ced = WGPU_COMMAND_ENCODER_DESCRIPTOR_INIT;
  WGPUCommandEncoder enc = p_wgpuDeviceCreateCommandEncoder(dev, &ced);
  WGPUComputePassDescriptor passd = WGPU_COMPUTE_PASS_DESCRIPTOR_INIT;
  WGPUComputePassEncoder pass = p_wgpuCommandEncoderBeginComputePass(enc, &passd);
  p_wgpuComputePassEncoderSetPipeline(pass, pipe);
  p_wgpuComputePassEncoderSetBindGroup(pass, 0, bg, 0, NULL);
  p_wgpuComputePassEncoderDispatchWorkgroups(pass, gx, gy, gz);
  p_wgpuComputePassEncoderEnd(pass);
  p_wgpuComputePassEncoderRelease(pass);
  for (int i = 0; i < nbuf; i++) {
    if (!bufs[i].is_uniform && bufs[i].size > 0) {
      p_wgpuCommandEncoderCopyBufferToBuffer(enc, wbufs[i], 0, staging[i], 0, (uint64_t)((bufs[i].size + 3u) & ~3u));
    }
  }
  WGPUCommandBufferDescriptor cbd = WGPU_COMMAND_BUFFER_DESCRIPTOR_INIT;
  WGPUCommandBuffer cmd = p_wgpuCommandEncoderFinish(enc, &cbd);
  p_wgpuCommandEncoderRelease(enc);
  p_wgpuQueueSubmit(queue, 1, &cmd);
  p_wgpuCommandBufferRelease(cmd);
  p_wgpuDevicePoll(dev, 1, NULL);

  for (int i = 0; i < nbuf; i++) {
    if (!bufs[i].is_uniform && bufs[i].size > 0) {
      uint64_t bsz = (uint64_t)((bufs[i].size + 3u) & ~3u);
      WgpuMapState mst = {0};
      WGPUBufferMapCallbackInfo mci = { .mode = WGPUCallbackMode_AllowProcessEvents, .callback = on_map, .userdata1 = &mst };
      p_wgpuBufferMapAsync(staging[i], WGPUMapMode_Read, 0, (size_t)bsz, mci);
      p_wgpuDevicePoll(dev, 1, NULL);
      if (!mst.done || mst.status != WGPUMapAsyncStatus_Success) return 17;
      const void *mapped = p_wgpuBufferGetConstMappedRange(staging[i], 0, (size_t)bsz);
      if (!mapped || write_all(bufs[i].path, (const uint8_t *)mapped, bufs[i].size) != 0) return 18;
      p_wgpuBufferUnmap(staging[i]);
    }
  }
  for (int i = 0; i < nbuf; i++) {
    if (staging[i]) { p_wgpuBufferDestroy(staging[i]); p_wgpuBufferRelease(staging[i]); }
    p_wgpuBufferDestroy(wbufs[i]); p_wgpuBufferRelease(wbufs[i]);
    free(bufs[i].data);
  }
  p_wgpuBindGroupRelease(bg); p_wgpuComputePipelineRelease(pipe); p_wgpuPipelineLayoutRelease(pl);
  p_wgpuBindGroupLayoutRelease(bgl); p_wgpuShaderModuleRelease(smod); p_wgpuQueueRelease(queue);
  p_wgpuDeviceRelease(dev); p_wgpuAdapterRelease(ad_st.adapter); p_wgpuInstanceRelease(inst);
  free(wgsl); free(bufs); free(wbufs); free(staging); free(lentries); free(bgentries);
  dlclose(lib);
  return 0;
}

int main(int argc, char **argv) {
  if (argc < 2) return 2;
  if (strcmp(argv[1], "vulkan") == 0) return run_vulkan(argc, argv);
  if (strcmp(argv[1], "wgpu") == 0) return run_wgpu(argc, argv);
  return 2;
}
`,
  );
  const cc = spawnSync(gccBin, ["-O2", "-std=gnu17", "-I/usr/local/include", runnerSrc, "-o", runnerBin, "-ldl"], {
    encoding: "utf8",
  });
  if (cc.status !== 0) {
    console.error(`FAIL [gpu-host-runner build]: ${(cc.stderr || cc.stdout).trim()}`);
    failed++;
  } else {
    const runGpu = (backend, shaderPath, entry, gx, gy, gz, enable64, bufSpecs) => {
      const args =
        backend === "vulkan"
          ? ["vulkan", shaderPath, entry, String(gx), String(gy), String(gz), enable64 ? "1" : "0", ...bufSpecs]
          : ["wgpu", shaderPath, entry, String(gx), String(gy), String(gz), ...bufSpecs];
      return spawnSync(runnerBin, args, { encoding: "utf8", timeout: 30000 });
    };
    const wgslEntryOf = (p) =>
      fs.readFileSync(p, "utf8").match(/@compute[^\n]*\nfn\s+([a-zA-Z0-9_]+)\s*\(/)?.[1] || "main";
    const mkBuf = (name, buf) => {
      const p = path.join(tmpDir, name);
      fs.writeFileSync(p, buf);
      return p;
    };

    const runParity = (label, backend, base, entry, gx, gy, gz, enable64, spvOverride, checkFn) => {
      const shader = spvOverride || path.join(tmpDir, `${base}.${backend === "vulkan" ? "spv" : "wgsl"}`);
      const res = checkFn(backend, shader, entry, gx, gy, gz, enable64);
      if (res.ok) {
        console.log(`  PASS [live ${backend}] ${label} (${res.detail})`);
        passed++;
      } else {
        console.error(`FAIL [live ${backend}] ${label}: ${res.detail}`);
        failed++;
      }
    };

    // A. SAXPY 1D (non-multiple tail n=130, wg=64, grid=3)
    const testLiveSaxpy = (backend, shader, _entry, gx, gy, gz, en64) => {
      const n = 130;
      const a = 2.75;
      const x = new Float32Array(n);
      const y = new Float32Array(n);
      const ref = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        x[i] = ((i % 17) - 8) * 0.25;
        y[i] = ((i % 13) - 6) * 0.5;
        ref[i] = Math.fround(Math.fround(a * x[i]) + y[i]);
      }
      const u = Buffer.alloc(16);
      u.writeFloatLE(a, 0);
      u.writeInt32LE(n, 4);
      const xf = mkBuf(`lx_${backend}.bin`, Buffer.from(x.buffer));
      const yf = mkBuf(`ly_${backend}.bin`, Buffer.from(y.buffer));
      const uf = mkBuf(`lu_${backend}.bin`, u);
      const r = runGpu(backend, shader, "saxpy_kernel", gx, gy, gz, en64, [`s:${xf}`, `s:${yf}`, `u:${uf}`]);
      if (r.status !== 0) return { ok: false, detail: `rc=${r.status} ${(r.stderr || "").trim()}` };
      const ob = fs.readFileSync(yf);
      const out = new Float32Array(ob.buffer, ob.byteOffset, n);
      let maxErr = 0;
      for (let i = 0; i < n; i++) maxErr = Math.max(maxErr, Math.abs(out[i] - ref[i]));
      const info = (r.stdout || "").trim().replace(/\n/g, " ");
      return { ok: maxErr <= 1e-5, detail: `maxErr=${maxErr} ${info}` };
    };
    runParity("saxpy-1d", "vulkan", "saxpy-kernel", "saxpy_kernel", 3, 1, 1, false, null, testLiveSaxpy);
    runParity("saxpy-1d", "wgpu", "saxpy-kernel", "saxpy_kernel", 3, 1, 1, false, null, testLiveSaxpy);

    // B. 2D 5-point stencil (w=10, h=10, wg=8x8, grid=2x2)
    const testLiveStencil = (backend, shader, _entry, gx, gy, gz, en64) => {
      const w = 10;
      const h = 10;
      const total = w * h;
      const src = new Float32Array(total);
      const dst = new Float32Array(total);
      const ref = new Float32Array(total);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const i = y * w + x;
          src[i] = ((x * 3 + y * 7) % 29) * 0.25;
          dst[i] = -999;
        }
      }
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const i = y * w + x;
          ref[i] =
            x > 0 && x < w - 1 && y > 0 && y < h - 1
              ? 0.5 * src[i] + 0.125 * (src[i - 1] + src[i + 1] + src[i - w] + src[i + w])
              : src[i];
        }
      }
      const u = Buffer.alloc(16);
      u.writeInt32LE(w, 0);
      u.writeInt32LE(h, 4);
      const sf = mkBuf(`ls_${backend}.bin`, Buffer.from(src.buffer));
      const df = mkBuf(`ld_${backend}.bin`, Buffer.from(dst.buffer));
      const uf = mkBuf(`lsu_${backend}.bin`, u);
      const r = runGpu(backend, shader, "stencil2d_kernel", gx, gy, gz, en64, [`s:${sf}`, `s:${df}`, `u:${uf}`]);
      if (r.status !== 0) return { ok: false, detail: `rc=${r.status} ${(r.stderr || "").trim()}` };
      const ob = fs.readFileSync(df);
      const out = new Float32Array(ob.buffer, ob.byteOffset, total);
      let maxErr = 0;
      for (let i = 0; i < total; i++) maxErr = Math.max(maxErr, Math.abs(out[i] - ref[i]));
      return { ok: maxErr <= 1e-5, detail: `maxErr=${maxErr}` };
    };
    runParity(
      "stencil-2d-5pt",
      "vulkan",
      "stencil2d-kernel",
      "stencil2d_kernel",
      2,
      2,
      1,
      false,
      null,
      testLiveStencil,
    );
    runParity("stencil-2d-5pt", "wgpu", "stencil2d-kernel", "stencil2d_kernel", 2, 2, 1, false, null, testLiveStencil);

    // C. 3D workgroup dispatch (sx=6, sy=3, sz=3, wg=4x2x2, grid=2x2x2)
    const testLiveWg3d = (backend, shader, _entry, gx, gy, gz, en64) => {
      const sx = 6;
      const sy = 3;
      const sz = 3;
      const total = sx * sy * sz;
      const dst = new Int32Array(total);
      const u = Buffer.alloc(16);
      u.writeInt32LE(sx, 0);
      u.writeInt32LE(sy, 4);
      u.writeInt32LE(sz, 8);
      const df = mkBuf(`lw3_${backend}.bin`, Buffer.from(dst.buffer));
      const uf = mkBuf(`lw3u_${backend}.bin`, u);
      const r = runGpu(backend, shader, "workgroup3d_kernel", gx, gy, gz, en64, [`s:${df}`, `u:${uf}`]);
      if (r.status !== 0) return { ok: false, detail: `rc=${r.status} ${(r.stderr || "").trim()}` };
      const ob = fs.readFileSync(df);
      const out = new Int32Array(ob.buffer, ob.byteOffset, total);
      let mism = 0;
      for (let z = 0; z < sz; z++) {
        for (let y = 0; y < sy; y++) {
          for (let x = 0; x < sx; x++) {
            const idx = (z * sy + y) * sx + x;
            if (out[idx] !== x * 100 + y * 10 + z) mism++;
          }
        }
      }
      return { ok: mism === 0, detail: `mismatches=${mism}` };
    };
    runParity("workgroup-3d", "vulkan", "workgroup3d-kernel", "workgroup3d_kernel", 2, 2, 2, false, null, testLiveWg3d);
    runParity("workgroup-3d", "wgpu", "workgroup3d-kernel", "workgroup3d_kernel", 2, 2, 2, false, null, testLiveWg3d);

    // D. Shared-memory tiled matmul (n=10, wg=8x8, grid=2x2)
    const testLiveTiledMatmul = (backend, shader, _entry, gx, gy, gz, en64) => {
      const n = 10;
      const total = n * n;
      const a = new Float32Array(total);
      const b = new Float32Array(total);
      const c = new Float32Array(total);
      const ref = new Float32Array(total);
      for (let r = 0; r < n; r++) {
        for (let k = 0; k < n; k++) {
          const i = r * n + k;
          a[i] = (((r * 5 + k * 3) % 11) - 5) * 0.5;
          b[i] = (((r * 2 + k * 7) % 13) - 6) * 0.25;
        }
      }
      for (let r = 0; r < n; r++) {
        for (let col = 0; col < n; col++) {
          let acc = 0;
          for (let k = 0; k < n; k++) acc += a[r * n + k] * b[k * n + col];
          ref[r * n + col] = acc;
        }
      }
      const u = Buffer.alloc(16);
      u.writeInt32LE(n, 0);
      const af = mkBuf(`lma_${backend}.bin`, Buffer.from(a.buffer));
      const bf = mkBuf(`lmb_${backend}.bin`, Buffer.from(b.buffer));
      const cf = mkBuf(`lmc_${backend}.bin`, Buffer.from(c.buffer));
      const uf = mkBuf(`lmu_${backend}.bin`, u);
      const r = runGpu(backend, shader, "tiled_matmul_kernel", gx, gy, gz, en64, [
        `s:${af}`,
        `s:${bf}`,
        `s:${cf}`,
        `u:${uf}`,
      ]);
      if (r.status !== 0) return { ok: false, detail: `rc=${r.status} ${(r.stderr || "").trim()}` };
      const ob = fs.readFileSync(cf);
      const out = new Float32Array(ob.buffer, ob.byteOffset, total);
      let maxErr = 0;
      for (let i = 0; i < total; i++) maxErr = Math.max(maxErr, Math.abs(out[i] - ref[i]));
      return { ok: maxErr <= 1e-4, detail: `maxErr=${maxErr}` };
    };
    runParity(
      "tiled-matmul-shared",
      "vulkan",
      "tiled-matmul-shared-kernel",
      "tiled_matmul_kernel",
      2,
      2,
      1,
      false,
      null,
      testLiveTiledMatmul,
    );
    runParity(
      "tiled-matmul-shared",
      "wgpu",
      "tiled-matmul-shared-kernel",
      "tiled_matmul_kernel",
      2,
      2,
      1,
      false,
      null,
      testLiveTiledMatmul,
    );

    // E. Workgroup tree reduction + global atomicAdd<i32> & atomicAdd<u32>
    const testLiveReduceI32 = (backend, shader, _entry, gx, gy, gz, en64) => {
      const n = 110;
      const src = new Int32Array(n);
      let ref = 0;
      for (let i = 0; i < n; i++) {
        src[i] = (i % 19) - 9;
        ref += src[i];
      }
      const outBuf = new Int32Array(1);
      const u = Buffer.alloc(16);
      u.writeInt32LE(n, 0);
      const sf = mkBuf(`lri_${backend}.bin`, Buffer.from(src.buffer));
      const of = mkBuf(`lro_${backend}.bin`, Buffer.from(outBuf.buffer));
      const uf = mkBuf(`lru_${backend}.bin`, u);
      const r = runGpu(backend, shader, "reduce_atomic_i32_kernel", gx, gy, gz, en64, [
        `s:${sf}`,
        `s:${of}`,
        `u:${uf}`,
      ]);
      if (r.status !== 0) return { ok: false, detail: `rc=${r.status} ${(r.stderr || "").trim()}` };
      const got = fs.readFileSync(of).readInt32LE(0);
      return { ok: got === ref, detail: `got=${got} ref=${ref}` };
    };
    runParity(
      "reduce-atomic-i32",
      "vulkan",
      "reduce-atomic-i32-kernel",
      "reduce_atomic_i32_kernel",
      2,
      1,
      1,
      false,
      null,
      testLiveReduceI32,
    );
    runParity(
      "reduce-atomic-i32",
      "wgpu",
      "reduce-atomic-i32-kernel",
      "reduce_atomic_i32_kernel",
      2,
      1,
      1,
      false,
      null,
      testLiveReduceI32,
    );

    const testLiveReduceU32 = (backend, shader, _entry, gx, gy, gz, en64) => {
      const n = 110;
      const src = new Uint32Array(n);
      let ref = 0;
      for (let i = 0; i < n; i++) {
        src[i] = (i * 7 + 3) >>> 0;
        ref = (ref + src[i]) >>> 0;
      }
      const outBuf = new Uint32Array(1);
      const u = Buffer.alloc(16);
      u.writeInt32LE(n, 0);
      const sf = mkBuf(`lru32s_${backend}.bin`, Buffer.from(src.buffer));
      const of = mkBuf(`lru32o_${backend}.bin`, Buffer.from(outBuf.buffer));
      const uf = mkBuf(`lru32u_${backend}.bin`, u);
      const r = runGpu(backend, shader, "reduce_atomic_u32_kernel", gx, gy, gz, en64, [
        `s:${sf}`,
        `s:${of}`,
        `u:${uf}`,
      ]);
      if (r.status !== 0) return { ok: false, detail: `rc=${r.status} ${(r.stderr || "").trim()}` };
      const got = fs.readFileSync(of).readUInt32LE(0);
      return { ok: got === ref, detail: `got=${got} ref=${ref}` };
    };
    runParity(
      "reduce-atomic-u32",
      "vulkan",
      "reduce-atomic-u32-kernel",
      "reduce_atomic_u32_kernel",
      2,
      1,
      1,
      false,
      null,
      testLiveReduceU32,
    );
    runParity(
      "reduce-atomic-u32",
      "wgpu",
      "reduce-atomic-u32-kernel",
      "reduce_atomic_u32_kernel",
      2,
      1,
      1,
      false,
      null,
      testLiveReduceU32,
    );

    // F. @device helper function kernel
    const testLiveDeviceHelper = (backend, shader, _entry, gx, gy, gz, en64) => {
      const n = 64;
      const a = 1.5;
      const iters = 4;
      const src = new Float32Array(n);
      const dst = new Float32Array(n);
      const ref = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        src[i] = (i % 11) * 0.25;
        let acc = src[i];
        for (let k = 0; k < iters; k++) acc = Math.fround(Math.fround(acc * a) + 1.0);
        ref[i] = acc;
      }
      const u = Buffer.alloc(16);
      u.writeFloatLE(a, 0);
      u.writeInt32LE(iters, 4);
      u.writeInt32LE(n, 8);
      const sf = mkBuf(`ldhs_${backend}.bin`, Buffer.from(src.buffer));
      const df = mkBuf(`ldhd_${backend}.bin`, Buffer.from(dst.buffer));
      const uf = mkBuf(`ldhu_${backend}.bin`, u);
      const r = runGpu(backend, shader, "device_helper_kernel", gx, gy, gz, en64, [`s:${sf}`, `s:${df}`, `u:${uf}`]);
      if (r.status !== 0) return { ok: false, detail: `rc=${r.status} ${(r.stderr || "").trim()}` };
      const ob = fs.readFileSync(df);
      const out = new Float32Array(ob.buffer, ob.byteOffset, n);
      let maxErr = 0;
      for (let i = 0; i < n; i++) maxErr = Math.max(maxErr, Math.abs(out[i] - ref[i]));
      return { ok: maxErr <= 1e-5, detail: `maxErr=${maxErr}` };
    };
    runParity(
      "device-helper-poly",
      "vulkan",
      "device-helper-kernel",
      "device_helper_kernel",
      1,
      1,
      1,
      false,
      null,
      testLiveDeviceHelper,
    );
    runParity(
      "device-helper-poly",
      "wgpu",
      "device-helper-kernel",
      "device_helper_kernel",
      1,
      1,
      1,
      false,
      null,
      testLiveDeviceHelper,
    );

    // Fb. Live Vulkan 1.4 subgroup collective (subgroupAdd + subgroupBroadcast + subgroupBallot + SubgroupId + barrier)
    runParity(
      "reduce-collective-subgroups",
      "vulkan",
      "reduce-collective-kernel",
      "reduce_collective_kernel",
      2,
      1,
      1,
      false,
      null,
      (backend, shader, entry, gx, gy, gz, en64) => {
        const n = 128;
        const src = new Float32Array(n).fill(1.0);
        const dst = new Float32Array(n);
        const u = Buffer.alloc(16);
        u.writeInt32LE(n, 0);
        const sf = mkBuf("lsgs.bin", Buffer.from(src.buffer));
        const df = mkBuf("lsgd.bin", Buffer.from(dst.buffer));
        const uf = mkBuf("lsgu.bin", u);
        const r = runGpu(backend, shader, entry, gx, gy, gz, en64, [`s:${sf}`, `s:${df}`, `u:${uf}`]);
        if (r.status !== 0) return { ok: false, detail: `rc=${r.status} ${(r.stderr || "").trim()}` };
        const ob = fs.readFileSync(df);
        const out = new Float32Array(ob.buffer, ob.byteOffset, n);
        const expectedFor = (sg) => sg + (sg === 32 ? -1 : (1 << sg) - 1);
        const sg = [8, 16, 32, 64].find((s) => out[0] === expectedFor(s));
        if (!sg) return { ok: false, detail: `unexpected subgroup out[0]=${out[0]}` };
        const base = expectedFor(sg);
        let mism = 0;
        for (let w = 0; w < 2; w++) {
          for (let lid = 0; lid < 64; lid++) {
            if (out[w * 64 + lid] !== base + Math.floor(lid / sg)) mism++;
          }
        }
        return { ok: mism === 0, detail: `sgSize=${sg} out[0]=${out[0]} mismatches=${mism}` };
      },
    );

    // G. Live Vulkan 1.4 Float64 & Int64 execution (opt-in SPIR-V 64-bit)
    if (haveSpv64) {
      runParity(
        "saxpy-f64-vulkan",
        "vulkan",
        "saxpy_f64",
        "saxpy_f64_kernel",
        3,
        1,
        1,
        true,
        spv64F64Path,
        (backend, shader, entry, gx, gy, gz, en64) => {
          const n = 130;
          const a = 1.0000000000012345;
          const x = new Float64Array(n);
          const y = new Float64Array(n);
          const ref = new Float64Array(n);
          for (let i = 0; i < n; i++) {
            x[i] = (i + 1) * 1.1234567890123;
            y[i] = (i - 64) * 0.9876543210987;
            ref[i] = a * x[i] + y[i];
          }
          const u = Buffer.alloc(16);
          u.writeDoubleLE(a, 0);
          u.writeInt32LE(n, 8);
          const xf = mkBuf("f64x.bin", Buffer.from(x.buffer));
          const yf = mkBuf("f64y.bin", Buffer.from(y.buffer));
          const uf = mkBuf("f64u.bin", u);
          const r = runGpu(backend, shader, entry, gx, gy, gz, en64, [`s:${xf}`, `s:${yf}`, `u:${uf}`]);
          if (r.status !== 0) return { ok: false, detail: `rc=${r.status} ${(r.stderr || "").trim()}` };
          const ob = fs.readFileSync(yf);
          const out = new Float64Array(ob.buffer, ob.byteOffset, n);
          let maxErr = 0;
          for (let i = 0; i < n; i++) maxErr = Math.max(maxErr, Math.abs(out[i] - ref[i]));
          return { ok: maxErr <= 1e-12, detail: `maxErr=${maxErr}` };
        },
      );
      runParity(
        "vec-add-i64-vulkan",
        "vulkan",
        "vec_add_i64",
        "vec_add_i64_kernel",
        3,
        1,
        1,
        true,
        spv64I64Path,
        (backend, shader, entry, gx, gy, gz, en64) => {
          const n = 130;
          const bias = 1099511627777n;
          const ia = new BigInt64Array(n);
          const ib = new BigInt64Array(n);
          const io = new BigInt64Array(n);
          const ref = new BigInt64Array(n);
          for (let i = 0; i < n; i++) {
            ia[i] = BigInt(i) * 1000000000003n - 50000000000000n;
            ib[i] = BigInt(i * 3 + 7) * 999999999989n;
            ref[i] = ia[i] + ib[i] + bias;
          }
          const u = Buffer.alloc(16);
          u.writeBigInt64LE(bias, 0);
          u.writeInt32LE(n, 8);
          const af = mkBuf("i64a.bin", Buffer.from(ia.buffer));
          const bf = mkBuf("i64b.bin", Buffer.from(ib.buffer));
          const of = mkBuf("i64o.bin", Buffer.from(io.buffer));
          const uf = mkBuf("i64u.bin", u);
          const r = runGpu(backend, shader, entry, gx, gy, gz, en64, [`s:${af}`, `s:${bf}`, `s:${of}`, `u:${uf}`]);
          if (r.status !== 0) return { ok: false, detail: `rc=${r.status} ${(r.stderr || "").trim()}` };
          const ob = fs.readFileSync(of);
          const out = new BigInt64Array(ob.buffer, ob.byteOffset, n);
          let mism = 0;
          for (let i = 0; i < n; i++) if (out[i] !== ref[i]) mism++;
          return { ok: mism === 0, detail: `mismatches=${mism}` };
        },
      );
    }
    void wgslEntryOf;
  }
}

cleanup();
console.log(`GPU backends: ${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
