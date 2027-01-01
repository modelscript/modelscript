// SPDX-License-Identifier: AGPL-3.0-or-later
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const pkgDir = path.resolve(import.meta.dirname, "..");
const runWasm = path.join(pkgDir, "host/run-wasm.mjs");
const msxWasm = path.join(pkgDir, "dist/msx.wasm");
const src = path.join(pkgDir, "tests/ml-phase1-tensor-nn.ms");
const outWasm = path.join(pkgDir, "dist/tmp_ml_phase1.wasm");
const outWgsl = path.join(pkgDir, "dist/tmp_ml_phase1_f16.wgsl");
const outSpv = path.join(pkgDir, "dist/tmp_ml_phase1_f16.spv");
const f16KernSrc = path.join(pkgDir, "dist/tmp_ml_phase1_f16.ms");

try {
  // 1. Compile & run end-to-end Phase 1 WASM test (M1.1–M1.4)
  execFileSync("node", [runWasm, msxWasm, src, "-o", outWasm], { cwd: pkgDir, stdio: "inherit" });
  const res = execFileSync("node", [runWasm, outWasm], { cwd: pkgDir, encoding: "utf8" });
  assert.equal(res.trim(), "", "unexpected stdout");
  console.log("OK: ml-phase1-tensor-nn.ms passed all M1.1-M1.4 assertions (rc=0)");

  // 2. Verify WGSL f16 & SPIR-V f16 shader generation
  fs.writeFileSync(
    f16KernSrc,
    `@kernel(32)\nexport function f16_kern(): void {\n  let x: f16 = 1.5f16;\n  let y: f16 = 2.0f16;\n  let z: f16 = x + y;\n}\n`,
  );
  execFileSync("node", [runWasm, msxWasm, "backends/wgsl/wgsl.ms", "-o", "dist/arch_wgsl.wasm"], { cwd: pkgDir });
  execFileSync("node", [runWasm, "dist/arch_wgsl.wasm", f16KernSrc, "-o", outWgsl], { cwd: pkgDir });
  const wgsl = fs.readFileSync(outWgsl, "utf8");
  assert.ok(wgsl.includes("enable f16;"), `missing 'enable f16;' in WGSL:\n${wgsl}`);
  assert.ok(wgsl.includes("var x: f16"), `missing 'f16' local in WGSL:\n${wgsl}`);

  execFileSync("node", [runWasm, msxWasm, "backends/spirv/spirv.ms", "-o", "dist/arch_spirv.wasm"], { cwd: pkgDir });
  execFileSync("node", [runWasm, "dist/arch_spirv.wasm", f16KernSrc, "-o", outSpv], { cwd: pkgDir });
  const spvBytes = fs.readFileSync(outSpv);
  assert.equal(spvBytes.readUInt32LE(0), 0x07230203);
  execFileSync("spirv-val", [outSpv], { stdio: "inherit" });
  console.log("OK: WGSL enable f16 & SPIR-V OpCapability Float16 (spirv-val) passed");
} finally {
  for (const f of [outWasm, outWgsl, outSpv, f16KernSrc]) {
    if (fs.existsSync(f)) fs.unlinkSync(f);
  }
}
