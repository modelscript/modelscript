#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Verification harness for `web-worker-shim.mjs`:
// tests both zero-copy SharedArrayBuffer mode and O(1) Transferable ArrayBuffer mode
// (including verifying source ArrayBuffer detachment after postMessage transfer).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  createBrowserHostImports,
  createWorkerPool,
  extractFrozenRegionSlice,
  injectFrozenRegionSlice,
  isBrowserMainThread,
  isSharedArrayBufferAvailable,
  safeAtomicWait32,
  waitAsync32,
  wrapAsyncFuture,
} from "./web-worker-shim.mjs";

const nativeRoot = path.resolve(import.meta.dirname, "..", "..");
const tmpDir = path.join(nativeRoot, "dist", `.ww-shim-tmp-${process.pid}`);
fs.mkdirSync(tmpDir, { recursive: true });

try {
  const srcFile = path.join(tmpDir, "ww_echo.ms");
  const wasmFile = path.join(tmpDir, "ww_echo.wasm");
  fs.writeFileSync(
    srcFile,
    `import { arenaInit } from "@modelscript/std/mem/arena";
export function sumBytes(ptr: usize, len: i32): i32 {
  arenaInit(4);
  let total: i32 = 0;
  let i: i32 = 0;
  unsafe {
    let p = ptr as u8*;
    while (i < len) {
      total += p[i] as i32;
      i += 1;
    }
  }
  return total;
}
`,
  );

  const compShared = spawnSync(
    process.execPath,
    [
      path.join(nativeRoot, "tools", "host", "run-wasm.mjs"),
      path.join(nativeRoot, "dist", "msc.wasm"),
      "--shared-memory",
      srcFile,
      "-o",
      wasmFile,
    ],
    { cwd: nativeRoot, encoding: "utf8" },
  );
  assert.equal(compShared.status, 0, `shared compile failed: ${compShared.stderr}`);
  const wasmBytes = fs.readFileSync(wasmFile);

  const localWasmFile = path.join(tmpDir, "ww_echo_local.wasm");
  const compLocal = spawnSync(
    process.execPath,
    [
      path.join(nativeRoot, "tools", "host", "run-wasm.mjs"),
      path.join(nativeRoot, "dist", "msc.wasm"),
      srcFile,
      "-o",
      localWasmFile,
    ],
    { cwd: nativeRoot, encoding: "utf8" },
  );
  assert.equal(compLocal.status, 0, `local compile failed: ${compLocal.stderr}`);
  const localWasmBytes = fs.readFileSync(localWasmFile);

  // Prepare payload bytes [1, 2, 3, ..., 16] => sum = 136
  const payload = new Uint8Array(16);
  for (let i = 0; i < 16; i++) payload[i] = i + 1;
  const expectedSum = 136;

  // 1. Test SharedArrayBuffer mode
  assert.equal(isSharedArrayBufferAvailable(), true);
  const sharedMem = new WebAssembly.Memory({ initial: 64, maximum: 256, shared: true });
  new Uint8Array(sharedMem.buffer, 2048, payload.length).set(payload);
  const sharedSlice = extractFrozenRegionSlice(sharedMem, 2048, payload.length);
  assert.equal(sharedSlice.mode, "shared");
  const sharedPool = await createWorkerPool({ wasmBytes, sharedMemory: sharedMem, concurrency: 2 });
  assert.equal(sharedPool.mode, "shared");
  const sharedRes = await sharedPool.callFrozen("sumBytes", 2048, payload.length, sharedMem);
  assert.equal(sharedRes.response.rc, expectedSum);
  assert.equal(sharedRes.sourceBufferDetached, false);
  const sharedEcho = await sharedPool.callFrozen("__echo_bytes__", 2048, payload.length, sharedMem);
  assert.equal(sharedEcho.response.checksum, expectedSum);
  await sharedPool.close();
  console.log("PASS [1/4] web-worker-shim SharedArrayBuffer zero-copy mode verified");

  // 2. Test Transferable ArrayBuffer mode (forced fallback)
  const localMem = new WebAssembly.Memory({ initial: 64, maximum: 256, shared: false });
  new Uint8Array(localMem.buffer, 2048, payload.length).set(payload);
  const xferSlice = extractFrozenRegionSlice(localMem, 2048, payload.length, { forceTransferable: true });
  assert.equal(xferSlice.mode, "transferable");
  const injected = injectFrozenRegionSlice(localMem, (n) => 4096, xferSlice.buffer);
  assert.deepEqual([...new Uint8Array(localMem.buffer, injected.bytePtr, injected.byteLen)], [...payload]);

  const xferPool = await createWorkerPool({
    wasmBytes: localWasmBytes,
    sharedMemory: null,
    concurrency: 2,
    forceTransferable: true,
  });
  assert.equal(xferPool.mode, "transferable");
  const xferRes = await xferPool.callFrozen("sumBytes", 2048, payload.length, localMem);
  assert.equal(xferRes.response.rc, expectedSum);
  assert.equal(xferRes.sourceBufferDetached, true, "expected transferred ArrayBuffer to be detached");
  const xferEcho = await xferPool.callFrozen("__echo_bytes__", 2048, payload.length, localMem);
  assert.equal(xferEcho.response.checksum, expectedSum);
  assert.equal(xferEcho.sourceBufferDetached, true);
  assert.deepEqual([...new Uint8Array(xferEcho.response.buffer)], [...payload]);
  await xferPool.close();
  console.log("PASS [2/4] web-worker-shim Transferable ArrayBuffer mode & detachment verified");

  // 3. Test browser main-thread wait guard & waitAsync32
  assert.equal(isBrowserMainThread(), false);
  const sab = new SharedArrayBuffer(16);
  const i32 = new Int32Array(sab);
  Atomics.store(i32, 0, 0);
  assert.throws(
    () => safeAtomicWait32(i32, 0, 0, 10, { simulateBrowserMainThread: true }),
    /cannot block main UI thread; use await AsyncMutex\.lock\(\) or wrapAsyncFuture\(\)/,
  );
  const waitPromise = waitAsync32(i32, 0, 0, 2000);
  const timer = setTimeout(() => {
    Atomics.store(i32, 0, 1);
    Atomics.notify(i32, 0, 1);
  }, 15);
  const waitStatus = await waitPromise;
  clearTimeout(timer);
  assert.equal(waitStatus, "ok");
  assert.equal(Atomics.load(i32, 0), 1);
  console.log("PASS [3/4] safeAtomicWait32 main-thread guard & waitAsync32 verified");

  // 4. Test wrapAsyncFuture driving a compiled ModelScript async function future
  const futSrcFile = path.join(tmpDir, "ww_async_fut.ms");
  const futWasmFile = path.join(tmpDir, "ww_async_fut.wasm");
  fs.writeFileSync(
    futSrcFile,
    `import { arenaInit } from "@modelscript/std/mem/arena";

struct DelayI32 {
  remaining: i32;
  __result: i32;

  poll(): bool {
    if (this.remaining > 0) {
      this.remaining -= 1;
      return false;
    }
    return true;
  }
}

async function computeAsync(x: i32): i32 {
  let a = await DelayI32 { remaining: 2, __result: x + 10 };
  let b = await DelayI32 { remaining: 1, __result: a * 2 };
  return b;
}

let gFut = computeAsync(0);
let gPolls: i32 = 0;

export function startFut(x: i32): usize {
  arenaInit(4);
  gFut = computeAsync(x);
  gPolls = 0;
  return 1 as usize;
}

export function pollFut(ptr: usize): i32 {
  if (ptr == (0 as usize)) return 0;
  gPolls += 1;
  if (gFut.poll()) return 1;
  return 0;
}

export function resultFut(ptr: usize): i32 {
  if (ptr == (0 as usize)) return -1;
  return gFut.__result;
}

export function getPollCount(): i32 {
  return gPolls;
}
`,
  );

  const compFut = spawnSync(
    process.execPath,
    [
      path.join(nativeRoot, "tools", "host", "run-wasm.mjs"),
      path.join(nativeRoot, "dist", "msc.wasm"),
      futSrcFile,
      "-o",
      futWasmFile,
    ],
    { cwd: nativeRoot, encoding: "utf8" },
  );
  assert.equal(compFut.status, 0, `async future compile failed: ${compFut.stderr}`);
  const futWasmBytes = fs.readFileSync(futWasmFile);
  const futMod = await WebAssembly.compile(futWasmBytes);
  let futMem = null;
  const hostImports = createBrowserHostImports(() => futMem);
  const importsMem = WebAssembly.Module.imports(futMod).some(
    (imp) => imp.module === "env" && imp.name === "memory" && imp.kind === "memory",
  );
  if (!importsMem) delete hostImports.env.memory;
  const futInstance = await WebAssembly.instantiate(futMod, hostImports);
  futMem = futInstance.exports.memory || null;

  const futPtr = futInstance.exports.startFut(11);
  // (11 + 10) * 2 = 42, across 2 + 1 = 3 pending polls + 1 completion poll = 4 polls
  const futResult = await wrapAsyncFuture(futInstance, futPtr, "pollFut", "resultFut", { maxPolls: 50 });
  assert.equal(futResult, 42);
  assert.ok(futInstance.exports.getPollCount() > 1, "expected multi-poll async progression");
  console.log("PASS [4/4] wrapAsyncFuture ModelScript async future verified");
  console.log("ALL WEB-WORKER-SHIM TESTS PASSED (4/4)");
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
