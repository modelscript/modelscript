#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { decodeGfxCmdBuf } from "../host/wgpu-bridge.mjs";

const pkgDir = path.resolve(import.meta.dirname, "..");
const runWasm = path.join(pkgDir, "host/run-wasm.mjs");

function run(cmd, args) {
  return execFileSync(cmd, args, { cwd: pkgDir, encoding: "utf8" });
}

function approxEqual(a, b, eps = 1e-4) {
  assert.ok(Math.abs(a - b) <= eps, `expected ${a} ~= ${b} (eps=${eps})`);
}

async function main() {
  // 1. Compile std/platform/gfx/scene_lower.ms directly to WASM and verify export
  run("node", [runWasm, "dist/msx.wasm", "std/platform/gfx/scene_lower.ms", "-o", "dist/tmp_scene_lower.wasm"]);
  const lowerWasm = fs.readFileSync(path.join(pkgDir, "dist/tmp_scene_lower.wasm"));
  const lowerMod = await WebAssembly.compile(lowerWasm);
  const lowerExports = WebAssembly.Module.exports(lowerMod).map((e) => e.name);
  assert.ok(lowerExports.includes("sceneLowerFrame"), "expected sceneLowerFrame export in std/platform/gfx/scene_lower.ms");

  // 2. Compile & execute tests/gfx-scene-lower-test.ms
  run("node", [runWasm, "dist/msx.wasm", "tests/gfx-scene-lower-test.ms", "-o", "dist/tmp_scene_lower_test.wasm"]);
  const testWasm = fs.readFileSync(path.join(pkgDir, "dist/tmp_scene_lower_test.wasm"));
  const testMod = await WebAssembly.compile(testWasm);
  const testInst = await WebAssembly.instantiate(testMod, {
    env: {
      host_print() {},
      host_eprint() {},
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

  const rc = testInst.exports.runSceneLowerTest();
  assert.equal(rc, 0, `runSceneLowerTest failed with code ${rc}`);
  assert.equal(testInst.exports.getDrawCount(), 3);

  const cmdPtr = testInst.exports.getCmdBufPtr() >>> 0;
  const cmdLen = testInst.exports.getCmdBufLen() | 0;
  assert.ok(cmdPtr > 0 && cmdLen > 16, `unexpected cmd buf ptr=${cmdPtr} len=${cmdLen}`);

  const rawBytes = new Uint8Array(testInst.exports.memory.buffer, cmdPtr, cmdLen);
  const decoded = decodeGfxCmdBuf(rawBytes);

  // 3. Verify GFX1 + TEX1 + SHD1 decoding
  assert.equal(decoded.width, 256);
  assert.equal(decoded.height, 256);
  assert.equal(decoded.textures.length, 1);
  assert.equal(decoded.shaders.length, 1);
  assert.equal(Buffer.from(decoded.shaders[0].vert).toString("ascii"), "VERT_PBR");
  assert.equal(Buffer.from(decoded.shaders[0].frag).toString("ascii"), "FRAG_PBR");

  // 4. Verify opcodes 13 (SET_TEXTURE_SLOT), 14 (SET_VIEWPORT), 15 (SET_SHADER) + pass/draw commands
  assert.ok(decoded.commands.some((c) => c.op === 1), "expected BEGIN_PASS (op 1)");
  assert.ok(decoded.commands.some((c) => c.op === 2), "expected SET_PIPELINE (op 2)");
  assert.ok(
    decoded.commands.some((c) => c.op === 13 && c.arg0 === 0 && c.arg1 === 1),
    "expected SET_TEXTURE_SLOT (op 13) for albedo slot 0 -> texId 1",
  );
  assert.ok(
    decoded.commands.some((c) => c.op === 14 && c.arg0 === 0 && c.arg1 === 0 && c.arg2 === 256 && c.arg3 === 256),
    "expected SET_VIEWPORT (op 14) 256x256",
  );
  assert.ok(
    decoded.commands.some((c) => c.op === 15 && c.arg0 === 1),
    "expected SET_SHADER (op 15) for shaderId 1",
  );
  const uniformCmds = decoded.commands.filter((c) => c.op === 5);
  assert.equal(uniformCmds.length, 3, "expected 3 SET_UNIFORM commands (2 entities + 1 route)");
  assert.ok(uniformCmds.every((c) => c.arg2 === 256), "expected 256-byte PBR UBO stride");
  assert.equal(decoded.commands.filter((c) => c.op === 7).length, 3, "expected 3 DRAW_INDEXED commands");
  assert.ok(decoded.commands.some((c) => c.op === 8), "expected END_PASS (op 8)");

  // 5. Verify UBO layout & entityId at float index 60
  const ubuf = decoded.buffers.find((b) => (b.usage & 4) !== 0);
  assert.ok(ubuf, "expected GFX_BUF_UNIFORM buffer");
  assert.equal(ubuf.data.byteLength, 3 * 256);

  const readUboFloats = (slotIdx) => {
    const dv = new DataView(ubuf.data.buffer, ubuf.data.byteOffset + slotIdx * 256, 256);
    const out = [];
    for (let i = 0; i < 64; i++) out.push(dv.getFloat32(i * 4, true));
    return out;
  };

  // Slot 0: Entity 1
  const u0 = readUboFloats(0);
  assert.ok(u0.slice(0, 16).some((v) => Math.abs(v) > 1e-4), "expected non-zero MVP in slot 0");
  approxEqual(u0[28], 2.0); // Model col3.x
  approxEqual(u0[29], 1.0); // Model col3.y
  approxEqual(u0[30], 0.0); // Model col3.z
  approxEqual(u0[48], 6.0); // camPos.x
  approxEqual(u0[49], 4.0); // camPos.y
  approxEqual(u0[50], 8.0); // camPos.z
  approxEqual(u0[51], 1.25); // timeSec
  approxEqual(u0[55], 0.25); // ambient
  approxEqual(u0[56], 0.7); // metallic
  approxEqual(u0[57], 0.35); // roughness
  approxEqual(u0[58], 0.35); // xrayFactor (MAT_FLAG_XRAY)
  approxEqual(u0[60], 1.0); // entityId

  // Slot 1: Entity 2
  const u1 = readUboFloats(1);
  approxEqual(u1[28], -2.0);
  approxEqual(u1[29], 0.0);
  approxEqual(u1[30], 1.0);
  approxEqual(u1[56], 0.2);
  approxEqual(u1[57], 0.8);
  approxEqual(u1[58], 0.0);
  approxEqual(u1[60], 2.0);

  // Slot 2: Route 1 (midpoint between (2,1,0) and (-2,0,1) = (0, 0.5, 0.5))
  const u2 = readUboFloats(2);
  approxEqual(u2[28], 0.0);
  approxEqual(u2[29], 0.5);
  approxEqual(u2[30], 0.5);
  approxEqual(u2[60], 0.0);

  console.log("OK: std/platform/gfx/scene_lower.ms compiled, lowered 2 entities + 1 route, verified GFX1/TEX1/SHD1, opcodes 13/14/15, & PBR UBO entityId");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
