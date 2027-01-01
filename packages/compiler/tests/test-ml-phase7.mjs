// SPDX-License-Identifier: AGPL-3.0-or-later
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { buildFatBinary, inspectFatBinary, runFatBinaryWgsl, TARGET_SPIRV, TARGET_WASM, TARGET_WGSL } from "../host/gpu-fatbin.mjs";

const pkgDir = path.resolve(import.meta.dirname, "..");
const runWasm = path.join(pkgDir, "host/run-wasm.mjs");
const msxWasm = path.join(pkgDir, "dist/msx.wasm");
const src = path.join(pkgDir, "tests/ml-phase7-fatbin-depfuse.ms");
const outWasm = path.join(pkgDir, "dist/tmp_ml_phase7.wasm");
const atnPath = path.join(pkgDir, "dist/tmp_ml_phase7_autotune.atn");
const kernSrc = path.join(pkgDir, "dist/tmp_ml_phase7_kern.ms");
const fatPath = path.join(pkgDir, "dist/tmp_ml_phase7.msf");
const coopSrc = path.join(pkgDir, "dist/tmp_ml_phase7_coop.ms");
const coopSpv = path.join(pkgDir, "dist/tmp_ml_phase7_coop.spv");

try {
  // 1. CPU/WASM runtime test: dependence-safe @fuse, ATN1 disk I/O, MSF1 parser, deviceProbeHost
  execFileSync("node", [runWasm, msxWasm, src, "-o", outWasm], { cwd: pkgDir, stdio: "inherit" });
  const res = execFileSync("node", [runWasm, outWasm], { cwd: pkgDir, encoding: "utf8" });
  assert.equal(res.trim(), "", "unexpected stdout");
  assert.ok(fs.existsSync(atnPath), "expected ATN1 cache file to be written");
  console.log("OK: ml-phase7-fatbin-depfuse.ms passed (dep-safe @fuse, ATN1 disk I/O, MSF1 parse, deviceProbeHost, rc=0)");

  // 2. Build real MSF1 fat binary (WASM + WGSL + SPIR-V) and run live WGSL dispatch
  fs.writeFileSync(
    kernSrc,
    `@kernel(4, 1, 1)
export function double_it(out: ptr<f32>, x: ptr<f32>): void {
  let i: i32 = local_id_x();
  out[i] = x[i] * 2.0f32 + 1.0f32;
}
`,
  );
  buildFatBinary(kernSrc, fatPath);
  const info = inspectFatBinary(fatPath);
  assert.equal(info.count, 3);
  assert.ok(info.sections.some((s) => s.target === TARGET_WASM));
  assert.ok(info.sections.some((s) => s.target === TARGET_WGSL));
  assert.ok(info.sections.some((s) => s.target === TARGET_SPIRV));
  const gpuRes = runFatBinaryWgsl(fatPath, { workgroups: 1, wgSize: 4, buffers: { out: [0, 0, 0, 0], x: [1, 2, 3, 4] } });
  assert.deepEqual(gpuRes.buffers.out, [3, 5, 7, 9], `unexpected live WGSL output: ${JSON.stringify(gpuRes)}`);
  console.log(`OK: MSF1 fat binary built & dispatched live via ${gpuRes.backend} (out=[3,5,7,9])`);

  // 3. Verify @coop_matrix SPIR-V emits CooperativeMatrixKHR + SPV_KHR_cooperative_matrix
  fs.writeFileSync(
    coopSrc,
    `@coop_matrix
@kernel(16, 16, 1)
export function coop_kern(out: ptr<f32>, a: ptr<f32>, b: ptr<f32>): void {
  let i: i32 = local_id_x();
  out[i] = mma_f32(a[i], b[i], out[i]);
}
`,
  );
  execFileSync("node", [runWasm, msxWasm, "backends/spirv/spirv.ms", "-o", "dist/arch_spirv.wasm"], { cwd: pkgDir });
  execFileSync("node", [runWasm, "dist/arch_spirv.wasm", coopSrc, "-o", coopSpv], { cwd: pkgDir });
  const spvBuf = fs.readFileSync(coopSpv);
  assert.equal(spvBuf.readUInt32LE(0), 0x07230203);
  assert.ok(spvBuf.includes(Buffer.from("SPV_KHR_cooperative_matrix")), "missing SPV_KHR_cooperative_matrix extension");
  execFileSync("spirv-val", ["--target-env", "vulkan1.3", coopSpv], { stdio: "inherit" });
  console.log("OK: @coop_matrix SPIR-V passed spirv-val --target-env vulkan1.3");

  // 4. Verify x86_64 (VF_VEC8) & AArch64 (OP_VEC_SHUFFLE) backends compile cleanly & validate
  const x86Wasm = path.join(pkgDir, "dist/arch_x86_64.wasm");
  const x86Src = path.join(pkgDir, "backends/x86_64/ssa-emit.ms");
  if (!fs.existsSync(x86Wasm) || fs.statSync(x86Wasm).mtimeMs < fs.statSync(x86Src).mtimeMs) {
    execFileSync("node", [runWasm, msxWasm, "backends/x86_64/elf64.ms", "-o", x86Wasm], { cwd: pkgDir });
  }
  assert.equal(WebAssembly.validate(fs.readFileSync(x86Wasm)), true, "invalid arch_x86_64.wasm");

  const a64Wasm = path.join(pkgDir, "dist/arch_aarch64.wasm");
  const a64Src = path.join(pkgDir, "backends/aarch64/ssa-emit.ms");
  if (!fs.existsSync(a64Wasm) || fs.statSync(a64Wasm).mtimeMs < fs.statSync(a64Src).mtimeMs) {
    execFileSync("node", [runWasm, msxWasm, "backends/aarch64/elf64.ms", "-o", a64Wasm], { cwd: pkgDir });
  }
  assert.equal(WebAssembly.validate(fs.readFileSync(a64Wasm)), true, "invalid arch_aarch64.wasm");
  console.log("OK: x86_64 (VF_VEC8) & AArch64 (OP_VEC_SHUFFLE) backends valid WASM");
} finally {
  for (const f of [outWasm, atnPath, kernSrc, fatPath, coopSrc, coopSpv]) {
    if (fs.existsSync(f)) fs.unlinkSync(f);
  }
}
