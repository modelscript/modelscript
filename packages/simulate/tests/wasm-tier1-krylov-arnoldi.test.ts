// SPDX-License-Identifier: AGPL-3.0-or-later

import { getDefaultWasmExports, SparseTripletBuilder } from "@modelscript/runtime";
import assert from "node:assert/strict";
import test from "node:test";
import { bicgstab, gmres, ilu0Factor, ilu0Preconditioner, ilu0Solve } from "../src/solvers/krylov.js";
import { arnoldiIteration, type LinearOperator } from "../src/solvers/sparse_arnoldi.js";

function ensureWasmReady(): void {
  const wasm = getDefaultWasmExports();
  assert.ok(wasm, "Expected release.wasm exports to be loaded");
}

test("WASM Tier 1: ilu0Factor, ilu0Solve, gmres, bicgstab for n >= 16", async () => {
  ensureWasmReady();
  const n = 24;
  const builder = new SparseTripletBuilder(n, n);
  for (let i = 0; i < n; i++) {
    builder.add(i, i, 4.5);
    if (i > 0) builder.add(i, i - 1, -1.2);
    if (i < n - 1) builder.add(i, i + 1, -0.7);
  }
  const A = builder.toCCS();
  const xTrue = new Float64Array(n);
  for (let i = 0; i < n; i++) xTrue[i] = (i + 1) * 0.25;

  const b = new Float64Array(n);
  for (let j = 0; j < n; j++) {
    for (let p = A.colPtr[j]!; p < A.colPtr[j + 1]!; p++) {
      b[A.rowIndices[p]!]! += A.values[p]! * xTrue[j]!;
    }
  }

  const ilu = ilu0Factor(A);
  const preconditioner = ilu0Preconditioner(A);
  const testOut = new Float64Array(n);
  ilu0Solve(ilu, b, testOut);
  assert.ok(
    Math.abs(testOut[0]! - xTrue[0]!) < 1e-10,
    `ilu0Solve mismatch at 0: ${testOut[0]} vs ${xTrue[0]} (b[0]=${b[0]})`,
  );

  const gmresRes = gmres(A, b, { preconditioner, tol: 1e-10, restart: 15, maxIter: 50 });
  assert.ok(gmresRes.converged, `GMRES failed to converge: norm=${gmresRes.residualNorm}`);
  for (let i = 0; i < n; i++) {
    assert.ok(
      Math.abs(gmresRes.x[i]! - xTrue[i]!) < 1e-8,
      `gmres mismatch at ${i}: ${gmresRes.x[i]} vs ${xTrue[i]} (iters=${gmresRes.iterations}, norm=${gmresRes.residualNorm})`,
    );
  }

  const bicgRes = bicgstab(A, b, { preconditioner, tol: 1e-10, maxIter: 50 });
  assert.ok(bicgRes.converged, `BiCGStab failed to converge: norm=${bicgRes.residualNorm}`);
  for (let i = 0; i < n; i++) {
    assert.ok(
      Math.abs(bicgRes.x[i]! - xTrue[i]!) < 1e-8,
      `bicgstab mismatch at ${i}: ${bicgRes.x[i]} vs ${xTrue[i]} (iters=${bicgRes.iterations}, norm=${bicgRes.residualNorm})`,
    );
  }
});

test("WASM Tier 1: arnoldiIteration with mgsOrthogonalizeWasm for n >= 16", async () => {
  ensureWasmReady();
  const n = 20;
  const m = 8;
  const op: LinearOperator = {
    dim: n,
    apply: (v, out) => {
      for (let i = 0; i < n; i++) {
        let sum = 4.0 * v[i]!;
        if (i > 0) sum -= v[i - 1]!;
        if (i < n - 1) sum -= v[i + 1]!;
        out[i] = sum;
      }
    },
  };
  const { V, H, actualSteps } = arnoldiIteration(op, m);
  assert.strictEqual(actualSteps, m);
  for (let i = 0; i < m; i++) {
    for (let j = 0; j < m; j++) {
      let dot = 0;
      for (let k = 0; k < n; k++) dot += V[i * n + k]! * V[j * n + k]!;
      const expected = i === j ? 1.0 : 0.0;
      assert.ok(Math.abs(dot - expected) < 1e-10, `Orthonormality failed at (${i},${j}): ${dot}`);
    }
  }
  assert.ok(Number.isFinite(H[0]!));
});
