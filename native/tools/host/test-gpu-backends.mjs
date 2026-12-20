#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Phase 4 Round 2 GPU backend verification runner:
// - Compiles positive kernels with `--emit=wgsl-mir` and validates WGSL structure & builtins
// - Compiles positive kernels with `--emit=spirv-mir` and validates binary via `spirv-val`
//   and `spirv-val --target-env vulkan1.2`
// - Confirms negative divergent-barrier kernel fails uniformity verification (exit 2)
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createHostImports, nativeRoot } from "./run-wasm.mjs";

const compilerWasmPath = path.join(nativeRoot, "dist", "msc.wasm");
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

const hasSpirvVal = spawnSync("which", ["spirv-val"], { encoding: "utf8" }).status === 0;
if (!hasSpirvVal) {
  console.error("spirv-val not found in PATH");
  cleanup();
  process.exit(1);
}

const positives = [
  {
    file: "testsuite/modelscript/gpu/saxpy-kernel.ms",
    wgslNeed: ["@compute", "@workgroup_size(64, 1, 1)", "@group(0) @binding(0)", "global_invocation_id"],
  },
  {
    file: "testsuite/modelscript/gpu/matmul-kernel.ms",
    wgslNeed: ["@compute", "@workgroup_size(8, 8, 1)", "@group(0) @binding(0)", "global_invocation_id"],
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
    ],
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
  if (wgslErr) {
    console.error(`FAIL [wgsl] ${k.file}: ${wgslErr}`);
    failed++;
    continue;
  }
  passed++;

  // 2. SPIR-V 1.3 + live spirv-val + vulkan1.2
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
  console.log(`  PASS ${k.file} (wgsl=${wgslText.length}B, spv=${spvBytes.length}B, spirv-val + vulkan1.2 ok)`);
  passed++;
}

// 3. Negative uniformity check
const negFile = "testsuite/modelscript/gpu/err-divergent-barrier.ms";
const negOut = path.join(tmpDir, "err-divergent-barrier.spv");
const rn = await runMsc(["--emit=spirv-mir", negFile, "-o", negOut]);
if (rn.exitCode === 0 || !rn.stderr.toLowerCase().includes("uniformity")) {
  console.error(
    `FAIL [uniformity] ${negFile}: expected exit!=0 with uniformity error, got exit=${rn.exitCode} stderr=${rn.stderr.trim()}`,
  );
  failed++;
} else {
  console.log(`  PASS ${negFile} (rejected with uniformity error)`);
  passed++;
}

cleanup();
console.log(`GPU backends: ${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
