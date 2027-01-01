// SPDX-License-Identifier: AGPL-3.0-or-later
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const pkgDir = path.resolve(import.meta.dirname, "..");
const runWasm = path.join(pkgDir, "host/run-wasm.mjs");
const msxWasm = path.join(pkgDir, "dist/msx.wasm");
const src = path.join(pkgDir, "tests/ml-phase5-ext.ms");
const outWasm = path.join(pkgDir, "dist/tmp_ml_phase5.wasm");
const kernSrc = path.join(pkgDir, "dist/tmp_ml_phase5_kern.ms");
const outWgsl = path.join(pkgDir, "dist/tmp_ml_phase5_kern.wgsl");
const outSpv = path.join(pkgDir, "dist/tmp_ml_phase5_kern.spv");

try {
  // 1. CPU/WASM runtime test covering M5.1-M5.3
  execFileSync("node", [runWasm, msxWasm, src, "-o", outWasm], { cwd: pkgDir, stdio: "inherit" });
  const res = execFileSync("node", [runWasm, outWasm], { cwd: pkgDir, encoding: "utf8" });
  assert.equal(res.trim(), "", "unexpected stdout");
  console.log("OK: ml-phase5-ext.ms passed (@shared CPU, @fuse, AutotuneCache I/O, Q4_K/INT8/FP8, Lion/Muon, collectives, rc=0)");

  // 2. Named typed @shared(16, 16) buffers compiled to WGSL & SPIR-V
  fs.writeFileSync(
    kernSrc,
    `@kernel(16, 16, 1)
export function tiled_shared_kern(out: ptr<f32>, a: ptr<f32>, b: ptr<f32>): void {
  @shared(16, 16) let tileA: ptr<f32>;
  @shared(16, 16) let tileB: ptr<f32>;
  let tx: i32 = local_id_x();
  let ty: i32 = local_id_y();
  let idx: i32 = ty * 16 + tx;
  tileA[idx] = a[idx];
  tileB[idx] = b[idx];
  workgroup_barrier();
  out[idx] = tileA[idx] + tileB[idx];
}
`,
  );

  execFileSync("node", [runWasm, msxWasm, "backends/wgsl/wgsl.ms", "-o", "dist/arch_wgsl.wasm"], { cwd: pkgDir });
  execFileSync("node", [runWasm, "dist/arch_wgsl.wasm", kernSrc, "-o", outWgsl], { cwd: pkgDir });
  const wgsl = fs.readFileSync(outWgsl, "utf8");
  assert.ok(wgsl.includes("var<workgroup> tileA: array<f32, 256>;"), `missing tileA workgroup decl in WGSL:\n${wgsl}`);
  assert.ok(wgsl.includes("var<workgroup> tileB: array<f32, 256>;"), `missing tileB workgroup decl in WGSL:\n${wgsl}`);
  assert.ok(!wgsl.includes("var tileA:"), `tileA should not be re-declared as local var in WGSL:\n${wgsl}`);
  assert.ok(!wgsl.includes("var tileB:"), `tileB should not be re-declared as local var in WGSL:\n${wgsl}`);

  execFileSync("node", [runWasm, msxWasm, "backends/spirv/spirv.ms", "-o", "dist/arch_spirv.wasm"], { cwd: pkgDir });
  execFileSync("node", [runWasm, "dist/arch_spirv.wasm", kernSrc, "-o", outSpv], { cwd: pkgDir });
  const spvBytes = fs.readFileSync(outSpv);
  assert.equal(spvBytes.readUInt32LE(0), 0x07230203);
  execFileSync("spirv-val", [outSpv], { stdio: "inherit" });

  console.log("OK: named @shared(16, 16) tileA/tileB passed WGSL & SPIR-V (spirv-val)");
} finally {
  for (const f of [outWasm, kernSrc, outWgsl, outSpv]) {
    if (fs.existsSync(f)) fs.unlinkSync(f);
  }
}
