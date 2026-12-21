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
      "subgroupShuffle(",
      "subgroupBallot(",
      "var<workgroup> _wg_f32",
      "if (",
    ],
    wgslForbid: ["var _pc", "switch (_pc)", "loop {"],
    expectTopLevelTokens: ["workgroupBarrier()", "subgroupAdd(", "subgroupShuffle(", "subgroupBallot("],
    expectLoopMerge: false,
    expectSelMerge: true,
    expectBarrier: true,
  },
  {
    file: path.relative(nativeRoot, sgBroadcastFile),
    wgslNeed: ["enable subgroups;", "subgroupShuffle(", "subgroupAdd("],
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
    wgslNeed: ["enable subgroups;", "subgroup_invocation_id", "subgroupAdd(", "subgroupShuffle("],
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
  return j;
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
  createGpuSimState,
  dispatch3D,
  dispatch3DPhases,
  GpuSimState,
} from "../../packages/std/src/gpu/dispatch";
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

export function main(): i32 {
  let r1 = testSaxpyE2E(); if (r1 != 0) failCode(r1);
  let r2 = testStencil2DE2E(); if (r2 != 0) failCode(r2);
  let r3 = testTiledMatmulE2E(); if (r3 != 0) failCode(r3);
  let r4 = testReduceAtomicE2E(); if (r4 != 0) failCode(r4);
  let r5 = testSubgroupScanBroadcastE2E(); if (r5 != 0) failCode(r5);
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

cleanup();
console.log(`GPU backends: ${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
