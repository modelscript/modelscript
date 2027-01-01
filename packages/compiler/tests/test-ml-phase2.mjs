// SPDX-License-Identifier: AGPL-3.0-or-later
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const pkgDir = path.resolve(import.meta.dirname, "..");
const runWasm = path.join(pkgDir, "host/run-wasm.mjs");
const msxWasm = path.join(pkgDir, "dist/msx.wasm");
const src = path.join(pkgDir, "tests/ml-phase2-portable-gemm.ms");
const outWasm = path.join(pkgDir, "dist/tmp_ml_phase2.wasm");
const kernSrc = path.join(pkgDir, "dist/tmp_ml_phase2_kern.ms");
const outWgsl = path.join(pkgDir, "dist/tmp_ml_phase2_kern.wgsl");
const outSpv = path.join(pkgDir, "dist/tmp_ml_phase2_kern.spv");
const outAmd = path.join(pkgDir, "dist/tmp_ml_phase2_kern.hsaco");
const outXe = path.join(pkgDir, "dist/tmp_ml_phase2_kern.xe");

try {
  // 1. CPU/WASM runtime test: SIMD, DevicePool, Device HAL, tiled GEMM parity
  execFileSync("node", [runWasm, msxWasm, src, "-o", outWasm], { cwd: pkgDir, stdio: "inherit" });
  const res = execFileSync("node", [runWasm, outWasm], { cwd: pkgDir, encoding: "utf8" });
  assert.equal(res.trim(), "", "unexpected stdout");
  console.log("OK: ml-phase2-portable-gemm.ms passed (SIMD, DevicePool, std/gpu HAL, GEMM parity, rc=0)");

  // 2. 2D @kernel(16, 16) + @shared_mem(512) compiled to WGSL & SPIR-V
  fs.writeFileSync(
    kernSrc,
    `@shared_mem(512)
@kernel(16, 16, 1)
export function tiled_gemm_2d(out: ptr<f32>, a: ptr<f32>, b: ptr<f32>): void {
  let tx: i32 = local_id_x();
  let ty: i32 = local_id_y();
  let bx: i32 = workgroup_id_x();
  let by: i32 = workgroup_id_y();
  let idx: i32 = ty * 16 + tx;
  workgroupStoreF32(idx, a[bx * 16 + tx] + b[by * 16 + ty]);
  workgroup_barrier();
  let v: f32 = workgroupLoadF32(idx);
  out[by * 16 + bx] = v;
}
`,
  );

  execFileSync("node", [runWasm, msxWasm, "backends/wgsl/wgsl.ms", "-o", "dist/arch_wgsl.wasm"], { cwd: pkgDir });
  execFileSync("node", [runWasm, "dist/arch_wgsl.wasm", kernSrc, "-o", outWgsl], { cwd: pkgDir });
  const wgsl = fs.readFileSync(outWgsl, "utf8");
  assert.ok(wgsl.includes("@workgroup_size(16, 16, 1)"), `missing 2D workgroup_size in WGSL:\n${wgsl}`);
  assert.ok(wgsl.includes("array<f32, 512>"), `missing @shared_mem(512) in WGSL:\n${wgsl}`);
  assert.ok(wgsl.includes("wid.y") && wgsl.includes("lid.y"), `missing 2D builtins in WGSL:\n${wgsl}`);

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

  execFileSync("node", [runWasm, msxWasm, "backends/intel_xe/intel_xe.ms", "-o", "dist/arch_intel_xe.wasm"], { cwd: pkgDir });
  execFileSync("node", [runWasm, "dist/arch_intel_xe.wasm", kernSrc, "-o", outXe], { cwd: pkgDir });
  const probe = JSON.parse(execFileSync("node", ["host/xe-probe.mjs", outXe], { cwd: pkgDir, encoding: "utf8" }));
  assert.ok(probe.pipelineSelectCompute && probe.eotTerminated, `expected valid Xe batchbuffer: ${JSON.stringify(probe)}`);

  console.log("OK: 2D @kernel(16, 16, 1) + @shared_mem(512) passed WGSL, SPIR-V (spirv-val), AMDGPU ELF64, & Intel Xe");
} finally {
  for (const f of [outWasm, kernSrc, outWgsl, outSpv, outAmd, outXe]) {
    if (fs.existsSync(f)) fs.unlinkSync(f);
  }
}
