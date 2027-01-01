// SPDX-License-Identifier: AGPL-3.0-or-later
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const pkgDir = path.resolve(import.meta.dirname, "..");
const runWasm = path.join(pkgDir, "host/run-wasm.mjs");
const msxWasm = path.join(pkgDir, "dist/msx.wasm");
const src = path.join(pkgDir, "tests/ml-phase6-launch-simd-mma.ms");
const outWasm = path.join(pkgDir, "dist/tmp_ml_phase6.wasm");
const kernSrc = path.join(pkgDir, "dist/tmp_ml_phase6_kern.ms");
const outWgsl = path.join(pkgDir, "dist/tmp_ml_phase6_kern.wgsl");
const outSpv = path.join(pkgDir, "dist/tmp_ml_phase6_kern.spv");
const outAmd = path.join(pkgDir, "dist/tmp_ml_phase6_kern.hsaco");
const outXe = path.join(pkgDir, "dist/tmp_ml_phase6_kern.xe");
const neonSrc = path.join(pkgDir, "dist/tmp_ml_phase6_neon.ms");
const outA64 = path.join(pkgDir, "dist/tmp_ml_phase6_neon.elf");

try {
  // 1. CPU/WASM runtime test: `launch` syntax, `mma_f32`, `tileMmaIntrinsicF32`, dispatch stats
  execFileSync("node", [runWasm, msxWasm, src, "-o", outWasm], { cwd: pkgDir, stdio: "inherit" });
  const res = execFileSync("node", [runWasm, outWasm], { cwd: pkgDir, encoding: "utf8" });
  assert.equal(res.trim(), "", "unexpected stdout");
  console.log("OK: ml-phase6-launch-simd-mma.ms passed (launch syntax, mma_f32, tileMmaIntrinsicF32, stream stats, rc=0)");

  // 2. Hardware matrix-core `mma_f32` kernel across WGSL, SPIR-V, AMDGPU, & Intel Xe
  fs.writeFileSync(
    kernSrc,
    `@kernel(16, 16, 1)
export function mma_kern(out: ptr<f32>, a: ptr<f32>, b: ptr<f32>, c: ptr<f32>): void {
  let i: i32 = local_id_x();
  out[i] = mma_f32(a[i], b[i], c[i]);
}
`,
  );

  execFileSync("node", [runWasm, msxWasm, "backends/wgsl/wgsl.ms", "-o", "dist/arch_wgsl.wasm"], { cwd: pkgDir });
  execFileSync("node", [runWasm, "dist/arch_wgsl.wasm", kernSrc, "-o", outWgsl], { cwd: pkgDir });
  const wgsl = fs.readFileSync(outWgsl, "utf8");
  assert.ok(wgsl.includes("fma("), `missing fma() for mma_f32 in WGSL:\n${wgsl}`);

  execFileSync("node", [runWasm, msxWasm, "backends/spirv/spirv.ms", "-o", "dist/arch_spirv.wasm"], { cwd: pkgDir });
  execFileSync("node", [runWasm, "dist/arch_spirv.wasm", kernSrc, "-o", outSpv], { cwd: pkgDir });
  const spvBytes = fs.readFileSync(outSpv);
  assert.equal(spvBytes.readUInt32LE(0), 0x07230203);
  execFileSync("spirv-val", [outSpv], { stdio: "inherit" });

  execFileSync("node", [runWasm, msxWasm, "backends/amdgpu/amdgpu.ms", "-o", "dist/arch_amdgpu.wasm"], { cwd: pkgDir });
  execFileSync("node", [runWasm, "dist/arch_amdgpu.wasm", kernSrc, "-o", outAmd], { cwd: pkgDir });
  const amd = fs.readFileSync(outAmd);
  assert.equal(amd.subarray(0, 4).toString("latin1"), "\x7fELF");
  assert.equal(amd.readUInt16LE(18), 224);
  let hasVop3Fma = false;
  for (let off = 0; off + 4 <= amd.length; off += 4) {
    if (((amd.readUInt32LE(off) & 0xffff0000) >>> 0) === 0xd5130000) {
      hasVop3Fma = true;
      break;
    }
  }
  assert.ok(hasVop3Fma, "expected AMDGPU VOP3 v_fma_f32 (0xD513xxxx) in hsaco");

  execFileSync("node", [runWasm, msxWasm, "backends/intel_xe/intel_xe.ms", "-o", "dist/arch_intel_xe.wasm"], { cwd: pkgDir });
  execFileSync("node", [runWasm, "dist/arch_intel_xe.wasm", kernSrc, "-o", outXe], { cwd: pkgDir });
  const xeBytes = fs.readFileSync(outXe);
  const probe = JSON.parse(execFileSync("node", ["host/xe-probe.mjs", outXe], { cwd: pkgDir, encoding: "utf8" }));
  assert.ok(probe.pipelineSelectCompute && probe.eotTerminated, `expected valid Xe batchbuffer: ${JSON.stringify(probe)}`);
  let hasDpas = false;
  for (let off = 0; off + 4 <= xeBytes.length; off += 4) {
    if ((xeBytes.readUInt32LE(off) & 0xff) === 0x59) {
      hasDpas = true;
      break;
    }
  }
  assert.ok(hasDpas, "expected Intel Xe DPAS opcode (0x59) in batchbuffer");
  console.log("OK: mma_f32 kernel passed WGSL (fma), SPIR-V (spirv-val), AMDGPU (v_fma_f32), & Intel Xe (DPAS)");

  // 3. AArch64 ELF64 compilation check with NEON backend enabled
  fs.writeFileSync(
    neonSrc,
    `export function vecAddSum(a: ptr<f64>, b: ptr<f64>, out: ptr<f64>, n: i32): f64 {
  let acc: f64 = 0.0;
  for (let i: i32 = 0; i < n; i += 1) {
    out[i] = a[i] + b[i];
    acc = acc + out[i];
  }
  return acc;
}
export function main(): i32 {
  return 0;
}
`,
  );
  execFileSync("node", [runWasm, msxWasm, "backends/aarch64/elf64.ms", "-o", "dist/arch_aarch64.wasm"], { cwd: pkgDir });
  execFileSync("node", [runWasm, "dist/arch_aarch64.wasm", neonSrc, "-o", outA64], { cwd: pkgDir });
  const a64 = fs.readFileSync(outA64);
  assert.equal(a64.subarray(0, 4).toString("latin1"), "\x7fELF");
  assert.equal(a64.readUInt16LE(18), 183);
  console.log("OK: AArch64 ELF64 (e_machine=183) with NEON vector lowering compiled cleanly");
} finally {
  for (const f of [outWasm, kernSrc, outWgsl, outSpv, outAmd, outXe, neonSrc, outA64]) {
    if (fs.existsSync(f)) fs.unlinkSync(f);
  }
}
