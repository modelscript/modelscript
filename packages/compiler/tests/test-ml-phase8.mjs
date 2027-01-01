// SPDX-License-Identifier: AGPL-3.0-or-later
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { openSafetensorsIndexed } from "../host/mmap-weights.mjs";

const pkgDir = path.resolve(import.meta.dirname, "..");
const runWasm = path.join(pkgDir, "host/run-wasm.mjs");
const msxWasm = path.join(pkgDir, "dist/msx.wasm");
const src = path.join(pkgDir, "tests/ml-phase8-autograd-ring.ms");
const outWasm = path.join(pkgDir, "dist/tmp_ml_phase8.wasm");
const stPath = path.join(pkgDir, "dist/tmp_ml_phase8.safetensors");

try {
  // 1. CPU/WASM runtime test: finite-diff autograd, 2-layer MLP training, ring-allreduce parity
  execFileSync("node", [runWasm, msxWasm, src, "-o", outWasm], { cwd: pkgDir, stdio: "inherit" });
  const res = execFileSync("node", [runWasm, outWasm], { cwd: pkgDir, encoding: "utf8" });
  assert.equal(res.trim(), "", "unexpected stdout");
  console.log("OK: ml-phase8-autograd-ring.ms passed (autograd finite-diff, 2-layer MLP AdamW, ring-allreduce parity, rc=0)");

  // 2. On-demand Safetensors weight streamer (header-only open + pread slice)
  const wData = Buffer.alloc(16);
  wData.writeFloatLE(1.25, 0);
  wData.writeFloatLE(-2.5, 4);
  wData.writeFloatLE(3.75, 8);
  wData.writeFloatLE(4.0, 12);
  const bData = Buffer.alloc(8);
  bData.writeFloatLE(0.5, 0);
  bData.writeFloatLE(-0.5, 4);
  const headerJson = JSON.stringify({
    w: { dtype: "F32", shape: [2, 2], data_offsets: [0, 16] },
    b: { dtype: "F32", shape: [2], data_offsets: [16, 24] },
  });
  const hBuf = Buffer.from(headerJson, "utf8");
  const lenBuf = Buffer.alloc(8);
  lenBuf.writeBigUInt64LE(BigInt(hBuf.length), 0);
  fs.writeFileSync(stPath, Buffer.concat([lenBuf, hBuf, wData, bData]));

  const reader = openSafetensorsIndexed(stPath);
  try {
    assert.equal(reader.tensors.size, 2);
    const wSlice = reader.readTensorSlice("w");
    assert.equal(wSlice.length, 16);
    assert.equal(wSlice.readFloatLE(4), -2.5);
    const bSlice = reader.readTensorSlice("b");
    assert.equal(bSlice.length, 8);
    assert.equal(bSlice.readFloatLE(0), 0.5);
  } finally {
    reader.close();
  }
  console.log("OK: host/mmap-weights.mjs on-demand Safetensors header-only reader & slice pread verified");
} finally {
  for (const f of [outWasm, stPath]) {
    if (fs.existsSync(f)) fs.unlinkSync(f);
  }
}
