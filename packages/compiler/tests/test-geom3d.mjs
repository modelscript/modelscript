// SPDX-License-Identifier: AGPL-3.0-or-later
// Track C Verification: Parametric Plant Meshes (geom3d), GLB Loader (gltf), & HDR/Sky (hdr).

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const pkgDir = path.resolve(import.meta.dirname, "..");
const runWasm = path.join(pkgDir, "host/run-wasm.mjs");
const wasmOutRel = "dist/tmp_geom3d.wasm";
const wasmOutAbs = path.join(pkgDir, wasmOutRel);

function buildSyntheticQuadGlb() {
  // 4 vertices * (12 bytes pos + 12 bytes normal + 8 bytes uv) = 128 bytes + 6 * 2 bytes indices = 140 bytes
  const positions = new Float32Array([
    -1, -1, 0,
     1, -1, 0,
     1,  1, 0,
    -1,  1, 0,
  ]);
  const normals = new Float32Array([
    0, 0, 1,
    0, 0, 1,
    0, 0, 1,
    0, 0, 1,
  ]);
  const uvs = new Float32Array([
    0, 0,
    1, 0,
    1, 1,
    0, 1,
  ]);
  const indices = new Uint16Array([0, 1, 2, 0, 2, 3]);

  const binBuf = Buffer.concat([
    Buffer.from(positions.buffer),
    Buffer.from(normals.buffer),
    Buffer.from(uvs.buffer),
    Buffer.from(indices.buffer),
  ]);
  const binPadLen = (binBuf.length + 3) & ~3;
  const binPadded = Buffer.alloc(binPadLen, 0);
  binBuf.copy(binPadded);

  const gltfJson = JSON.stringify({
    asset: { version: "2.0" },
    meshes: [
      {
        primitives: [
          {
            attributes: { POSITION: 0, NORMAL: 1, TEXCOORD_0: 2 },
            indices: 3,
          },
        ],
      },
    ],
    buffers: [{ byteLength: binPadLen }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: positions.byteLength },
      { buffer: 0, byteOffset: positions.byteLength, byteLength: normals.byteLength },
      {
        buffer: 0,
        byteOffset: positions.byteLength + normals.byteLength,
        byteLength: uvs.byteLength,
      },
      {
        buffer: 0,
        byteOffset: positions.byteLength + normals.byteLength + uvs.byteLength,
        byteLength: indices.byteLength,
      },
    ],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 4, type: "VEC3" },
      { bufferView: 1, componentType: 5126, count: 4, type: "VEC3" },
      { bufferView: 2, componentType: 5126, count: 4, type: "VEC2" },
      { bufferView: 3, componentType: 5123, count: 6, type: "SCALAR" },
    ],
  });

  const jsonRaw = Buffer.from(gltfJson, "utf8");
  const jsonPadLen = (jsonRaw.length + 3) & ~3;
  const jsonPadded = Buffer.alloc(jsonPadLen, 0x20);
  jsonRaw.copy(jsonPadded);

  const totalLen = 12 + 8 + jsonPadLen + 8 + binPadLen;
  const glb = Buffer.alloc(totalLen);
  glb.writeUInt32LE(0x46546c67, 0);
  glb.writeUInt32LE(2, 4);
  glb.writeUInt32LE(totalLen, 8);
  glb.writeUInt32LE(jsonPadLen, 12);
  glb.writeUInt32LE(0x4e4f534a, 16);
  jsonPadded.copy(glb, 20);
  const binHdrOff = 20 + jsonPadLen;
  glb.writeUInt32LE(binPadLen, binHdrOff);
  glb.writeUInt32LE(0x004e4942, binHdrOff + 4);
  binPadded.copy(glb, binHdrOff + 8);
  return glb;
}

try {
  console.log("1. Compiling tests/test-geom3d.ms to WASM...");
  execFileSync("node", [runWasm, "dist/msx.wasm", "tests/test-geom3d.ms", "-o", wasmOutRel], {
    cwd: pkgDir,
    stdio: "inherit",
  });

  const wasmBytes = fs.readFileSync(wasmOutAbs);
  const mod = await WebAssembly.compile(wasmBytes);
  let mem = null;
  const inst = await WebAssembly.instantiate(mod, {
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
  mem = inst.exports.memory;

  console.log("2. Testing host-generated synthetic quad GLB binary via testExternalGlb()...");
  const quadGlb = buildSyntheticQuadGlb();
  const ptr = inst.exports.allocTestBuf(quadGlb.length);
  assert.ok(ptr > 0, "allocTestBuf returned 0");
  new Uint8Array(mem.buffer, ptr >>> 0, quadGlb.length).set(quadGlb);
  const glbRc = inst.exports.testExternalGlb(ptr, quadGlb.length);
  console.log("   testExternalGlb rc =", glbRc);

  console.log("3. Running runGeom3dTest() (all 7 procedural meshes + HDR + sky + synthetic GLB)...");
  const rc = inst.exports.runGeom3dTest();
  assert.equal(rc, 0, `runGeom3dTest failed with code ${rc}`);
  assert.equal(glbRc, 0, `testExternalGlb failed with code ${glbRc}`);

  console.log("4. Executing compiled WASM directly via host/run-wasm.mjs...");
  execFileSync("node", [runWasm, wasmOutRel], {
    cwd: pkgDir,
    stdio: "inherit",
  });

  console.log("Track C geom3d / gltf / hdr tests passed!");
} finally {
  if (fs.existsSync(wasmOutAbs)) {
    fs.unlinkSync(wasmOutAbs);
  }
}
