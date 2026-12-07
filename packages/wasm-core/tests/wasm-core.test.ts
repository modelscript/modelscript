// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

interface AscModule {
  main(
    argv: string[],
    options: {
      readFile(filename: string): string | null;
      writeFile(filename: string, contents: Uint8Array | string): void;
      listFiles(dirname: string): string[];
    },
  ): Promise<{ error: Error | null; stderr?: { toString(): string } }>;
}

interface WasmCoreExports {
  memory: WebAssembly.Memory;
  allocBytes(size: number): number;
  freeBytes(ptr: number): void;
  align8(v: number): number;
  ensureMemoryEnd(neededBytes: number): void;
  ensureScratchSlot(slotPtr: number, bytes: number): number;
  solveDenseLinearInPlace(aPtr: number, bPtr: number, n: number, outXPtr: number): number;
  luFactorize(matPtr: number, luPtr: number, pivPtr: number, n: number): number;
  luSolve(luPtr: number, pivPtr: number, n: number, bPtr: number, outXPtr: number): void;
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const pkgRoot = path.resolve(__dirname, "..");

const HARNESS_ENTRY = path.join(pkgRoot, "tests", "__wasm_core_harness__.ts");

const HARNESS_SOURCE = `
export { align8, ensureMemoryEnd } from "../assembly/memory/allocator";
export { ensureScratchSlot } from "../assembly/memory/buffer";
export { solveDenseLinearInPlace, luFactorize, luSolve } from "../assembly/linalg/dense";

export function allocBytes(size: usize): usize {
  return heap.alloc(size);
}

export function freeBytes(ptr: usize): void {
  if (ptr != 0) heap.free(ptr);
}
`;

async function compileAndInstantiateHarness(): Promise<WasmCoreExports> {
  const ascSpec = "assemblyscript/asc";
  const asc = (await import(ascSpec)) as AscModule;

  let wasmBytes: Uint8Array | undefined;
  const entryRel = path.relative(pkgRoot, HARNESS_ENTRY).replace(/\\/g, "/");

  const { error, stderr } = await asc.main(
    [entryRel, "--baseDir", pkgRoot, "--outFile", "harness.wasm", "--initialMemory", "1", "--maximumMemory", "4"],
    {
      readFile: (filename: string): string | null => {
        const resolved = path.isAbsolute(filename) ? filename : path.resolve(pkgRoot, filename);
        if (resolved === path.resolve(HARNESS_ENTRY)) {
          return HARNESS_SOURCE;
        }
        if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
          return fs.readFileSync(resolved, "utf8");
        }
        return null;
      },
      writeFile: (filename: string, contents: Uint8Array | string): void => {
        if (filename === "harness.wasm") {
          wasmBytes = typeof contents === "string" ? new TextEncoder().encode(contents) : contents;
        }
      },
      listFiles: (dirname: string): string[] => {
        const resolved = path.isAbsolute(dirname) ? dirname : path.resolve(pkgRoot, dirname);
        if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
          return fs.readdirSync(resolved);
        }
        return [];
      },
    },
  );

  const errText = stderr?.toString?.() ?? "";
  assert.equal(error, null, `asc compilation failed: ${errText}`);
  assert.ok(wasmBytes && wasmBytes.byteLength > 0, "compiled wasm binary must be non-empty");

  const { instance } = await WebAssembly.instantiate(wasmBytes, {
    env: {
      abort: (_msgPtr: number, _filePtr: number, line: number, col: number) => {
        throw new Error(`AssemblyScript abort at ${line}:${col}`);
      },
    },
  });

  return instance.exports as unknown as WasmCoreExports;
}

describe("@modelscript/wasm-core — memory & dense linalg primitives", () => {
  it("align8 rounds up to 8-byte boundaries", async () => {
    const wasm = await compileAndInstantiateHarness();
    assert.equal(wasm.align8(0), 0);
    assert.equal(wasm.align8(1), 8);
    assert.equal(wasm.align8(7), 8);
    assert.equal(wasm.align8(8), 8);
    assert.equal(wasm.align8(9), 16);
    assert.equal(wasm.align8(15), 16);
  });

  it("ensureMemoryEnd grows within limits and traps when memory.grow fails", async () => {
    const wasm = await compileAndInstantiateHarness();
    // Grow to 2 pages (131072 bytes) — within maximumMemory=4
    wasm.ensureMemoryEnd(100_000);
    assert.ok(wasm.memory.buffer.byteLength >= 100_000);

    // Exceed maximumMemory=4 (262144 bytes) -> memory.grow returns -1 -> unreachable() trap
    assert.throws(
      () => {
        wasm.ensureMemoryEnd(512 * 1024);
      },
      WebAssembly.RuntimeError,
      "ensureMemoryEnd must trap via unreachable() when memory.grow fails",
    );
  });

  it("ensureScratchSlot allocates, reuses when sufficient, and grows when needed", async () => {
    const wasm = await compileAndInstantiateHarness();
    const slotPtr = wasm.allocBytes(16);
    assert.ok(slotPtr > 0);
    new Uint32Array(wasm.memory.buffer, slotPtr, 4).fill(0);

    const ptr1 = wasm.ensureScratchSlot(slotPtr, 32);
    assert.ok(ptr1 > 0);
    let slotView = new Uint32Array(wasm.memory.buffer, slotPtr, 2);
    assert.equal(slotView[0], ptr1);
    assert.equal(slotView[1], 32);

    // Requesting <= current capacity must reuse existing pointer and capacity
    const ptr1Reuse = wasm.ensureScratchSlot(slotPtr, 16);
    assert.equal(ptr1Reuse, ptr1);
    slotView = new Uint32Array(wasm.memory.buffer, slotPtr, 2);
    assert.equal(slotView[1], 32);

    // Requesting > current capacity must allocate a larger buffer and update slot
    const ptr2 = wasm.ensureScratchSlot(slotPtr, 128);
    assert.ok(ptr2 > 0);
    slotView = new Uint32Array(wasm.memory.buffer, slotPtr, 2);
    assert.equal(slotView[0], ptr2);
    assert.equal(slotView[1], 128);

    wasm.freeBytes(ptr2);
    wasm.freeBytes(slotPtr);
  });

  it("solveDenseLinearInPlace solves well-conditioned systems and rejects singular & NaN matrices", async () => {
    const wasm = await compileAndInstantiateHarness();

    // 3x3 system:
    // [2, 1, -1; -3, -1, 2; -2, 1, 2] * [2, 3, -1]^T = [8, -11, -3]^T
    const aPtr = wasm.allocBytes(9 * 8);
    const bPtr = wasm.allocBytes(3 * 8);
    const xPtr = wasm.allocBytes(3 * 8);

    new Float64Array(wasm.memory.buffer, aPtr, 9).set([2, 1, -1, -3, -1, 2, -2, 1, 2]);
    new Float64Array(wasm.memory.buffer, bPtr, 3).set([8, -11, -3]);

    const ok = wasm.solveDenseLinearInPlace(aPtr, bPtr, 3, xPtr);
    assert.equal(ok, 1);
    const x = Array.from(new Float64Array(wasm.memory.buffer, xPtr, 3));
    assert.ok(Math.abs(x[0]! - 2) < 1e-12);
    assert.ok(Math.abs(x[1]! - 3) < 1e-12);
    assert.ok(Math.abs(x[2]! - -1) < 1e-12);

    // Singular 2x2 matrix
    new Float64Array(wasm.memory.buffer, aPtr, 4).set([1, 2, 2, 4]);
    new Float64Array(wasm.memory.buffer, bPtr, 2).set([3, 6]);
    assert.equal(wasm.solveDenseLinearInPlace(aPtr, bPtr, 2, xPtr), 0);

    // NaN matrix
    new Float64Array(wasm.memory.buffer, aPtr, 4).set([Number.NaN, 1, 1, 1]);
    new Float64Array(wasm.memory.buffer, bPtr, 2).set([1, 2]);
    assert.equal(wasm.solveDenseLinearInPlace(aPtr, bPtr, 2, xPtr), 0);

    wasm.freeBytes(aPtr);
    wasm.freeBytes(bPtr);
    wasm.freeBytes(xPtr);
  });

  it("luFactorize and luSolve handle pivoting, singular/NaN rejection, and zero/NaN diagonals in luSolve", async () => {
    const wasm = await compileAndInstantiateHarness();
    const n = 3;
    const matPtr = wasm.allocBytes(n * n * 8);
    const luPtr = wasm.allocBytes(n * n * 8);
    const pivPtr = wasm.allocBytes(n * 4);
    const bPtr = wasm.allocBytes(n * 8);
    const xPtr = wasm.allocBytes(n * 8);

    // Matrix requiring row pivoting (A[0,0] = 0):
    // [0, 2, 1; 1, -2, -3; -1, 1, 2] * [1, 2, -1]^T = [3, 0, -1]^T
    const originalMat = [0, 2, 1, 1, -2, -3, -1, 1, 2];
    new Float64Array(wasm.memory.buffer, matPtr, 9).set(originalMat);
    new Float64Array(wasm.memory.buffer, bPtr, 3).set([3, 0, -1]);

    assert.equal(wasm.luFactorize(matPtr, luPtr, pivPtr, n), 1);
    // Original matrix must be preserved
    assert.deepEqual(Array.from(new Float64Array(wasm.memory.buffer, matPtr, 9)), originalMat);

    wasm.luSolve(luPtr, pivPtr, n, bPtr, xPtr);
    const x = Array.from(new Float64Array(wasm.memory.buffer, xPtr, 3));
    assert.ok(Math.abs(x[0]! - 1) < 1e-12);
    assert.ok(Math.abs(x[1]! - 2) < 1e-12);
    assert.ok(Math.abs(x[2]! - -1) < 1e-12);

    // Singular matrix -> luFactorize returns false (0)
    new Float64Array(wasm.memory.buffer, matPtr, 4).set([1, 2, 2, 4]);
    assert.equal(wasm.luFactorize(matPtr, luPtr, pivPtr, 2), 0);

    // NaN pivot -> luFactorize returns false (0)
    new Float64Array(wasm.memory.buffer, matPtr, 4).set([Number.NaN, 2, 1, 3]);
    assert.equal(wasm.luFactorize(matPtr, luPtr, pivPtr, 2), 0);

    // luSolve with zero and NaN diagonal in U writes NaN instead of dividing by zero
    new Float64Array(wasm.memory.buffer, luPtr, 4).set([Number.NaN, 1, 0, 0]);
    new Int32Array(wasm.memory.buffer, pivPtr, 2).set([0, 1]);
    new Float64Array(wasm.memory.buffer, bPtr, 2).set([5, 7]);
    wasm.luSolve(luPtr, pivPtr, 2, bPtr, xPtr);
    const badX = Array.from(new Float64Array(wasm.memory.buffer, xPtr, 2));
    assert.ok(Number.isNaN(badX[0]!), "NaN diagonal in luSolve must store NaN");
    assert.ok(Number.isNaN(badX[1]!), "near-zero diagonal in luSolve must store NaN");

    wasm.freeBytes(matPtr);
    wasm.freeBytes(luPtr);
    wasm.freeBytes(pivPtr);
    wasm.freeBytes(bPtr);
    wasm.freeBytes(xPtr);
  });
});
