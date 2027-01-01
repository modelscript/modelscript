// SPDX-License-Identifier: AGPL-3.0-or-later
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const pkgDir = path.resolve(import.meta.dirname, "..");
const runWasm = path.join(pkgDir, "host/run-wasm.mjs");
const msxWasm = path.join(pkgDir, "dist/msx.wasm");
const src = path.join(pkgDir, "tests/ml-phase3-fused-transformer.ms");
const outWasm = path.join(pkgDir, "dist/tmp_ml_phase3.wasm");
const kernSrc = path.join(pkgDir, "dist/tmp_ml_phase3_kern.ms");
const outWgsl = path.join(pkgDir, "dist/tmp_ml_phase3_kern.wgsl");
const outSpv = path.join(pkgDir, "dist/tmp_ml_phase3_kern.spv");

try {
  // 1. CPU/WASM runtime test covering M3.1-M3.4
  execFileSync("node", [runWasm, msxWasm, src, "-o", outWasm], { cwd: pkgDir, stdio: "inherit" });
  const res = execFileSync("node", [runWasm, outWasm], { cwd: pkgDir, encoding: "utf8" });
  assert.equal(res.trim(), "", "unexpected stdout");
  console.log("OK: ml-phase3-fused-transformer.ms passed (launch_cpu, value_and_grad, custom_vjp, TileF32, fuse, autotune, rc=0)");

  // 2. Verify same single-source @kernel(16, 16) compiles cleanly to WGSL & SPIR-V
  fs.writeFileSync(
    kernSrc,
    `@kernel(16, 16)
export function bump_grid(out: ptr<i32>): void {
  out[0] = out[0] + 1;
}
`,
  );
  execFileSync("node", [runWasm, msxWasm, "backends/wgsl/wgsl.ms", "-o", "dist/arch_wgsl.wasm"], { cwd: pkgDir });
  execFileSync("node", [runWasm, "dist/arch_wgsl.wasm", kernSrc, "-o", outWgsl], { cwd: pkgDir });
  const wgsl = fs.readFileSync(outWgsl, "utf8");
  assert.ok(wgsl.includes("@workgroup_size(16, 16, 1)"), `missing 2D workgroup_size in WGSL:\n${wgsl}`);

  execFileSync("node", [runWasm, msxWasm, "backends/spirv/spirv.ms", "-o", "dist/arch_spirv.wasm"], { cwd: pkgDir });
  execFileSync("node", [runWasm, "dist/arch_spirv.wasm", kernSrc, "-o", outSpv], { cwd: pkgDir });
  const spvBytes = fs.readFileSync(outSpv);
  assert.equal(spvBytes.readUInt32LE(0), 0x07230203);
  execFileSync("spirv-val", [outSpv], { stdio: "inherit" });
  console.log("OK: single-source @kernel(16, 16) passed WGSL & SPIR-V (spirv-val)");
} finally {
  for (const f of [outWasm, kernSrc, outWgsl, outSpv]) {
    if (fs.existsSync(f)) fs.unlinkSync(f);
  }
}
