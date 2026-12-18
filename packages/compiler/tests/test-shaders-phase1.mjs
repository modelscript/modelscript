// SPDX-License-Identifier: AGPL-3.0-or-later
// Phase 1 shader verification: compile all portable gfx shaders to SPIR-V (spirv-val) and WGSL.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const pkgDir = path.resolve(import.meta.dirname, "..");

function run(cmd, args) {
  return execFileSync(cmd, args, { cwd: pkgDir, encoding: "utf8" });
}

const hasSpirvVal = spawnSync("which", ["spirv-val"], { encoding: "utf8" }).status === 0;

const SHADERS = [
  {
    name: "common_vert",
    src: "std/platform/gfx/shaders/common_vert.ms",
    stage: "vertex",
    wgslChecks: ["@vertex", "_ms_ubo", "@location(2) normal", "@location(3) uv"],
  },
  {
    name: "pbr_frag",
    src: "std/platform/gfx/shaders/pbr_frag.ms",
    stage: "fragment",
    wgslChecks: ["@fragment", "_ms_ubo", "_ms_tex", "_ms_samp", "textureSample("],
  },
  {
    name: "water_frag",
    src: "std/platform/gfx/shaders/water_frag.ms",
    stage: "fragment",
    wgslChecks: ["@fragment", "_ms_ubo", "_in_normal", "_in_uv"],
  },
  {
    name: "xray_frag",
    src: "std/platform/gfx/shaders/xray_frag.ms",
    stage: "fragment",
    wgslChecks: ["@fragment", "_ms_ubo", "_in_normal", "_in_uv"],
  },
  {
    name: "particles_frag",
    src: "std/platform/gfx/shaders/particles_frag.ms",
    stage: "fragment",
    wgslChecks: ["@fragment", "_ms_ubo", "_in_uv"],
  },
  {
    name: "pick_frag",
    src: "std/platform/gfx/shaders/pick_frag.ms",
    stage: "fragment",
    wgslChecks: ["@fragment", "_ms_ubo"],
  },
  {
    name: "shadow_vert",
    src: "std/platform/gfx/shaders/shadow_vert.ms",
    stage: "vertex",
    wgslChecks: ["@vertex", "_ms_ubo"],
  },
  {
    name: "shadow_frag",
    src: "std/platform/gfx/shaders/shadow_frag.ms",
    stage: "fragment",
    wgslChecks: ["@fragment"],
  },
];

const tmpFiles = [];

try {
  console.log(`Phase 1 Shader Verification (spirv-val=${hasSpirvVal ? "available" : "missing"})...`);
  for (const sh of SHADERS) {
    const spvRel = `dist/tmp_phase1_${sh.name}.spv`;
    const wgslRel = `dist/tmp_phase1_${sh.name}.wgsl`;
    tmpFiles.push(spvRel, wgslRel);

    run("node", ["host/ms.mjs", sh.src, "--target=spirv", "-o", spvRel]);
    const spvPath = path.join(pkgDir, spvRel);
    const spvBytes = fs.readFileSync(spvPath);
    assert.ok(spvBytes.length >= 20, `${sh.name}: expected valid SPIR-V binary size`);
    assert.equal(spvBytes.readUInt32LE(0), 0x07230203, `${sh.name}: expected SPIR-V magic`);

    if (hasSpirvVal) {
      run("spirv-val", [spvRel]);
    }

    run("node", ["host/ms.mjs", sh.src, "--target=wgsl", "-o", wgslRel]);
    const wgslPath = path.join(pkgDir, wgslRel);
    const wgsl = fs.readFileSync(wgslPath, "utf8");
    for (const token of sh.wgslChecks) {
      assert.ok(wgsl.includes(token), `${sh.name}: expected '${token}' in WGSL output`);
    }
    const openBraces = (wgsl.match(/\{/g) || []).length;
    const closeBraces = (wgsl.match(/\}/g) || []).length;
    assert.equal(openBraces, closeBraces, `${sh.name}: balanced braces in WGSL`);
    assert.ok(!wgsl.includes("NaN") && !wgsl.includes("undefined"), `${sh.name}: no NaN/undefined in WGSL`);

    console.log(`  PASS ${sh.name} (${sh.stage}): SPIR-V=${spvBytes.length}B${hasSpirvVal ? " [spirv-val OK]" : ""}, WGSL=${wgsl.length}B`);
  }
  console.log(`All ${SHADERS.length} Phase 1 shaders compiled & verified.`);
} finally {
  for (const rel of tmpFiles) {
    const p = path.join(pkgDir, rel);
    if (fs.existsSync(p)) {
      fs.unlinkSync(p);
    }
  }
}
