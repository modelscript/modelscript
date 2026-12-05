// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test from "node:test";
import { StaticTapeBuilder, TapeOpKind } from "../src/autodiff/wasm_tape.js";
import { getDefaultWasmExports } from "../src/dae/wasm_dae.js";
import { SparseTripletBuilder, sparseLuFactor, sparseLuRefactorize, sparseLuSolve } from "../src/solvers/sparse_lu.js";
import { luFactorFlat, luSolveFlat } from "../src/solvers/wasm_gaussian.js";

function ensureWasmReady(): void {
  const wasm = getDefaultWasmExports();
  assert.ok(wasm, "Expected release.wasm exports to be loaded");
}

test("WASM Tier 1: luFactorFlat & luSolveFlat for n >= 16", async () => {
  ensureWasmReady();
  const n = 20;
  const A = new Float64Array(n * n);
  const xTrue = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    xTrue[i] = (i + 1) * 0.5;
    A[i * n + i] = 4.0 + i * 0.1;
    if (i > 0) A[i * n + (i - 1)] = -1.0;
    if (i < n - 1) A[i * n + (i + 1)] = -0.8;
  }
  const b = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    let sum = 0;
    for (let j = 0; j < n; j++) sum += A[i * n + j]! * xTrue[j]!;
    b[i] = sum;
  }

  const fact = luFactorFlat(new Float64Array(A), n);
  const x = new Float64Array(b);
  luSolveFlat(fact, x);
  for (let i = 0; i < n; i++) {
    assert.ok(Math.abs(x[i]! - xTrue[i]!) < 1e-11, `luSolveFlat mismatch at ${i}: ${x[i]} vs ${xTrue[i]}`);
  }
});

test("WASM Tier 1: sparseLuFactor, sparseLuRefactorize, sparseLuSolve for n >= 16", async () => {
  ensureWasmReady();
  const n = 24;
  const builder = new SparseTripletBuilder(n, n);
  for (let i = 0; i < n; i++) {
    builder.add(i, i, 5.0 + i * 0.05);
    if (i > 0) builder.add(i, i - 1, -1.2);
    if (i < n - 1) builder.add(i, i + 1, -0.9);
  }
  const A = builder.toCCS();
  const xTrue = new Float64Array(n);
  for (let i = 0; i < n; i++) xTrue[i] = Math.sin(i + 1);

  const b = new Float64Array(n);
  for (let j = 0; j < n; j++) {
    for (let p = A.colPtr[j]!; p < A.colPtr[j + 1]!; p++) {
      b[A.rowIndices[p]!]! += A.values[p]! * xTrue[j]!;
    }
  }

  const factors = sparseLuFactor(A, { keepStructuralPattern: true })!;
  assert.ok(factors, "Expected sparseLuFactor to succeed");
  const x = sparseLuSolve(factors, b);
  for (let i = 0; i < n; i++) {
    assert.ok(Math.abs(x[i]! - xTrue[i]!) < 1e-11, `sparseLuSolve mismatch at ${i}: ${x[i]} vs ${xTrue[i]}`);
  }

  // Refactorize with perturbed values on the same sparsity pattern
  const builder2 = new SparseTripletBuilder(n, n);
  for (let i = 0; i < n; i++) {
    builder2.add(i, i, 8.0 + i * 0.1);
    if (i > 0) builder2.add(i, i - 1, -1.5);
    if (i < n - 1) builder2.add(i, i + 1, -1.1);
  }
  const A2 = builder2.toCCS();
  const b2 = new Float64Array(n);
  for (let j = 0; j < n; j++) {
    for (let p = A2.colPtr[j]!; p < A2.colPtr[j + 1]!; p++) {
      b2[A2.rowIndices[p]!]! += A2.values[p]! * xTrue[j]!;
    }
  }

  const refactOk = sparseLuRefactorize(A2, factors);
  assert.strictEqual(refactOk, true, "Expected sparseLuRefactorize to succeed");
  const x2 = sparseLuSolve(factors, b2);
  for (let i = 0; i < n; i++) {
    assert.ok(Math.abs(x2[i]! - xTrue[i]!) < 1e-11, `sparseLuRefactorize mismatch at ${i}: ${x2[i]} vs ${xTrue[i]}`);
  }
});

test("WASM Tier 2: StaticTapeBuilder forward & reverse sweep for length >= 32", async () => {
  ensureWasmReady();
  const tape = new StaticTapeBuilder();
  const xIdx = tape.pushScalarOp(TapeOpKind.Var, tape.interner.intern("x"));
  const yIdx = tape.pushScalarOp(TapeOpKind.Var, tape.interner.intern("y"));
  const c2 = tape.pushScalarOp(TapeOpKind.Const, 0, 0, 0, 2.0);
  // Build >= 32 ops (avoid CSE deduplication with distinct constants)
  let acc = tape.pushScalarOp(TapeOpKind.Mul, xIdx, c2);
  acc = tape.pushScalarOp(TapeOpKind.Sin, acc);
  const expY = tape.pushScalarOp(TapeOpKind.Exp, yIdx);
  let sum = tape.pushScalarOp(TapeOpKind.Add, acc, expY);
  let expectedSumCoeff = 0;
  for (let k = 1; k <= 12; k++) {
    const ck = tape.pushScalarOp(TapeOpKind.Const, 0, 0, 0, k * 0.1);
    const xk = tape.pushScalarOp(TapeOpKind.Mul, xIdx, ck);
    const s = tape.pushScalarOp(TapeOpKind.Sin, xk);
    const p = tape.pushScalarOp(TapeOpKind.Mul, s, yIdx);
    sum = tape.pushScalarOp(TapeOpKind.Add, sum, p);
    expectedSumCoeff += k * 0.1;
  }
  assert.ok(tape.length >= 32, `Expected tape length >= 32, got ${tape.length}`);

  const xVal = 0.7;
  const yVal = 0.3;
  const vals = tape.evaluateForward(
    new Map([
      ["x", xVal],
      ["y", yVal],
    ]),
  );
  let expectedVal = Math.sin(2 * xVal) + Math.exp(yVal);
  let expectedDx = 2 * Math.cos(2 * xVal);
  let expectedDy = Math.exp(yVal);
  for (let k = 1; k <= 12; k++) {
    const c = k * 0.1;
    expectedVal += Math.sin(c * xVal) * yVal;
    expectedDx += c * Math.cos(c * xVal) * yVal;
    expectedDy += Math.sin(c * xVal);
  }
  assert.ok(Math.abs(vals[sum]! - expectedVal) < 1e-11, `Forward mismatch: ${vals[sum]} vs ${expectedVal}`);

  const grads = tape.evaluateReverse(vals, sum);
  assert.ok(Math.abs((grads.get("x") ?? 0) - expectedDx) < 1e-11, `dx mismatch: ${grads.get("x")} vs ${expectedDx}`);
  assert.ok(Math.abs((grads.get("y") ?? 0) - expectedDy) < 1e-11, `dy mismatch: ${grads.get("y")} vs ${expectedDy}`);
});
