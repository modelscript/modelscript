// SPDX-License-Identifier: AGPL-3.0-or-later
// Track F Verification Runner: Walkthrough Controller, VR Stereo Rig, & Hydraulic Animation.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const pkgDir = path.resolve(import.meta.dirname, "..");
const runWasm = path.join(pkgDir, "host/run-wasm.mjs");
const srcPath = "tests/test-walkthrough-vr.ms";
const outWasm = "dist/tmp_walkthrough_vr.wasm";

try {
  console.log("1. Compiling tests/test-walkthrough-vr.ms to WASM...");
  execFileSync(
    "node",
    [runWasm, "dist/msx.wasm", srcPath, "-o", outWasm],
    { cwd: pkgDir, stdio: "inherit" }
  );

  const wasmBytes = fs.readFileSync(path.join(pkgDir, outWasm));
  const mod = await WebAssembly.compile(wasmBytes);
  let mem = null;
  const inst = await WebAssembly.instantiate(mod, {
    env: {
      host_print(ptr, len) {
        if (!mem) return;
        const txt = Buffer.from(new Uint8Array(mem.buffer, ptr >>> 0, len >>> 0)).toString("utf8");
        process.stdout.write(txt);
      },
      host_eprint(ptr, len) {
        if (!mem) return;
        const txt = Buffer.from(new Uint8Array(mem.buffer, ptr >>> 0, len >>> 0)).toString("utf8");
        process.stderr.write(txt);
      },
      host_read_file() { return -1; },
      host_write_file() { return -1; },
      host_list_dir() { return -1; },
      host_exec() { return -1; },
      host_arg_count() { return 0; },
      host_arg_get() { return -1; },
      host_exit() {},
      host_thread_id() { return 0; },
      host_thread_spawn() { return -1; },
      host_http_post() { return -1; },
    },
  });
  mem = inst.exports.memory;

  console.log("2. Executing Walkthrough, VR Stereo, & Hydraulic Animation tests...");
  const ex = inst.exports;
  const rcWalk = ex.runWalkthroughTest();
  assert.equal(rcWalk, 0, `runWalkthroughTest failed with code ${rcWalk}`);
  console.log("   OK: WalkController (Walk/Fly/Jump/PitchClamp/CameraTour/ViewMatrix) passed");

  const rcVr = ex.runVrStereoTest();
  assert.equal(rcVr, 0, `runVrStereoTest failed with code ${rcVr}`);
  console.log("   OK: VrStereoRig (IPD stereo viewProj, side-by-side viewports, VrGrab clamp) passed");

  const rcAnim = ex.runHydraulicAnimTest();
  assert.equal(rcAnim, 0, `runHydraulicAnimTest failed with code ${rcAnim}`);
  console.log("   OK: animUpdateHydraulics (WaterNetworkSolver -> SceneRoute.flowSpeed & Tank level) passed");

  const rcAll = ex.runAllTests();
  assert.equal(rcAll, 0, `runAllTests failed with code ${rcAll}`);
  console.log("ALL TRACK F TESTS PASSED!");
} finally {
  const fullTmp = path.join(pkgDir, outWasm);
  if (fs.existsSync(fullTmp)) fs.unlinkSync(fullTmp);
}
