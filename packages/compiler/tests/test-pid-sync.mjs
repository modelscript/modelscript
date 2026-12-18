// SPDX-License-Identifier: AGPL-3.0-or-later
// End-to-end verification of 2D P&ID Renderer (pid2d.ms) & Bidirectional Sync Engine (sync.ms).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const pkgDir = path.resolve(import.meta.dirname, "..");
const runWasm = path.join(pkgDir, "host/run-wasm.mjs");

function run(cmd, args) {
  return execFileSync(cmd, args, { cwd: pkgDir, encoding: "utf8" });
}

const tmpFiles = [
  "dist/tmp_pid2d.wasm",
  "dist/tmp_sync.wasm",
  "dist/tmp_pid_sync.wasm",
];

try {
  console.log("1. Compiling std/platform/gfx/pid2d.ms and verifying exports...");
  run("node", [runWasm, "dist/msx.wasm", "std/platform/gfx/pid2d.ms", "-o", "dist/tmp_pid2d.wasm"]);
  const pidMod = await WebAssembly.compile(fs.readFileSync(path.join(pkgDir, "dist/tmp_pid2d.wasm")));
  const pidExports = WebAssembly.Module.exports(pidMod).map((e) => e.name);
  assert.ok(pidExports.includes("pid2dCreateView"), "expected pid2dCreateView export");
  assert.ok(pidExports.includes("pid2dRenderSheet"), "expected pid2dRenderSheet export");
  assert.ok(pidExports.includes("pid2dHitTest"), "expected pid2dHitTest export");
  console.log("   OK: pid2d.ms exports verified");

  console.log("2. Compiling std/platform/gfx/sync.ms and verifying exports...");
  run("node", [runWasm, "dist/msx.wasm", "std/platform/gfx/sync.ms", "-o", "dist/tmp_sync.wasm"]);
  const syncMod = await WebAssembly.compile(fs.readFileSync(path.join(pkgDir, "dist/tmp_sync.wasm")));
  const syncExports = WebAssembly.Module.exports(syncMod).map((e) => e.name);
  assert.ok(syncExports.includes("syncCreate"), "expected syncCreate export");
  assert.ok(syncExports.includes("syncUpdateFromPickBuffer"), "expected syncUpdateFromPickBuffer export");
  assert.ok(syncExports.includes("syncOnClick2dEntity"), "expected syncOnClick2dEntity export");
  assert.ok(syncExports.includes("syncStepCameraFlight"), "expected syncStepCameraFlight export");
  console.log("   OK: sync.ms exports verified");

  console.log("3. Compiling & running tests/test-pid-sync.ms in WASM...");
  run("node", [runWasm, "dist/msx.wasm", "tests/test-pid-sync.ms", "-o", "dist/tmp_pid_sync.wasm"]);
  const wasmBytes = fs.readFileSync(path.join(pkgDir, "dist/tmp_pid_sync.wasm"));
  let mem = null;
  const mod = await WebAssembly.compile(wasmBytes);
  const inst = await WebAssembly.instantiate(mod, {
    env: {
      host_print(ptr, len) {
        const dec = new TextDecoder();
        process.stdout.write(dec.decode(new Uint8Array(mem.buffer, ptr >>> 0, len >>> 0)));
      },
      host_eprint(ptr, len) {
        const dec = new TextDecoder();
        process.stderr.write(dec.decode(new Uint8Array(mem.buffer, ptr >>> 0, len >>> 0)));
      },
      host_read_file() { return -1; },
      host_write_file() { return 0; },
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
  const rc = inst.exports.runPidSyncTest();
  assert.equal(rc, 0, `runPidSyncTest failed with code ${rc}`);
  const nonBg = inst.exports.getLastNonBgPixels();
  assert.ok(nonBg > 500, `expected > 500 non-background pixels, got ${nonBg}`);
  console.log(`   OK: P&ID render (${nonBg} non-bg pixels), hit-test, pick-buffer sheet switch, and cubic camera flight verified`);
} finally {
  for (const rel of tmpFiles) {
    const abs = path.join(pkgDir, rel);
    if (fs.existsSync(abs)) {
      fs.unlinkSync(abs);
    }
  }
}
