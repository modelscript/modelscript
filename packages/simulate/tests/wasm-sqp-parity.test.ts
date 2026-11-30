// SPDX-License-Identifier: AGPL-3.0-or-later

import { initBltWasm } from "@modelscript/runtime/wasm_blt.js";
import { BinOp, DAEBuilder, ExprKind, VarType } from "@modelscript/runtime/wasm_dae.js";
import { luFactorFlat, luSolveFlat } from "@modelscript/runtime/wasm_gaussian.js";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ModelicaOptimizer } from "../src/optimizer/core/optimizer.js";
import {
  getSimulateWasmSync,
  setSimulateWasmExports,
  wasmSqpBfgsUpdate,
  wasmSqpKktStep,
} from "../src/wasm/simulate-wasm.js";

function tsSqpKktStepRef(
  n: number,
  nEq: number,
  H: Float64Array,
  J: Float64Array,
  grad: Float64Array,
  c: Float64Array,
  z: Float64Array,
  lb: Float64Array,
  ub: Float64Array,
): { d: Float64Array; lambda: Float64Array } {
  const kktSize = n + nEq;
  const KKT = new Float64Array(kktSize * kktSize);

  for (let i = 0; i < n; i++) {
    KKT.set(H.subarray(i * n, (i + 1) * n), i * kktSize);
  }
  for (let i = 0; i < nEq; i++) {
    for (let j = 0; j < n; j++) {
      const val = J[i * n + j]!;
      KKT[(n + i) * kktSize + j] = val;
      KKT[j * kktSize + (n + i)] = val;
    }
  }

  const rhs = new Float64Array(kktSize);
  for (let i = 0; i < n; i++) rhs[i] = -grad[i]!;
  for (let i = 0; i < nEq; i++) rhs[n + i] = -c[i]!;

  const lu = luFactorFlat(KKT, kktSize);
  luSolveFlat(lu, rhs);

  const d = new Float64Array(rhs.subarray(0, n));
  const lambda = new Float64Array(rhs.subarray(n, n + nEq));

  for (let i = 0; i < n; i++) {
    const newZ = z[i]! + d[i]!;
    if (newZ < lb[i]!) d[i] = lb[i]! - z[i]!;
    if (newZ > ub[i]!) d[i] = ub[i]! - z[i]!;
  }

  return { d, lambda };
}

function tsSqpBfgsUpdateRef(n: number, H: Float64Array, s: Float64Array, yInput: Float64Array): boolean {
  const y = new Float64Array(yInput);
  const Hs = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    let sum = 0;
    const rowOff = i * n;
    for (let j = 0; j < n; j++) sum += H[rowOff + j]! * s[j]!;
    Hs[i] = sum;
  }

  let sHs = 0;
  let sy = 0;
  for (let i = 0; i < n; i++) {
    sHs += s[i]! * Hs[i]!;
    sy += s[i]! * y[i]!;
  }
  if (sHs <= 1e-12) return false;

  if (sy < 0.2 * sHs) {
    const theta = (0.8 * sHs) / (sHs - sy);
    sy = 0;
    for (let i = 0; i < n; i++) {
      y[i] = theta * y[i]! + (1 - theta) * Hs[i]!;
      sy += s[i]! * y[i]!;
    }
  }
  if (sy <= 1e-12) return false;

  for (let i = 0; i < n; i++) {
    const rowOff = i * n;
    for (let j = 0; j < n; j++) {
      H[rowOff + j] = H[rowOff + j]! + (y[i]! * y[j]!) / sy - (Hs[i]! * Hs[j]!) / sHs;
    }
  }
  return true;
}

describe("Dense SQP Outer Loop WASM Kernels Parity", () => {
  it("exposes opt_sqp_kkt_step and opt_sqp_bfgs_update in simulate.wasm", () => {
    const w = getSimulateWasmSync();
    assert.ok(w, "simulate.wasm must load synchronously");
    assert.equal(typeof w.opt_sqp_kkt_step, "function");
    assert.equal(typeof w.opt_sqp_bfgs_update, "function");
  });

  it("matches TS reference for KKT solve + box-bound projection (n=5, nEq=3)", () => {
    const n = 5;
    const nEq = 3;

    // Symmetric positive definite Hessian H (5x5)
    const H = new Float64Array([
      4.0, 0.5, 0.2, 0.0, -0.1, 0.5, 3.0, -0.3, 0.4, 0.0, 0.2, -0.3, 2.5, 0.1, 0.2, 0.0, 0.4, 0.1, 3.5, -0.2, -0.1, 0.0,
      0.2, -0.2, 2.0,
    ]);
    // Full row-rank constraint Jacobian J (3x5)
    const J = new Float64Array([1.0, -1.0, 0.5, 0.0, 0.2, 0.0, 1.0, 1.0, -0.5, 0.0, 0.3, 0.0, -1.0, 1.0, 0.8]);
    const grad = new Float64Array([1.5, -2.0, 0.8, 3.1, -0.7]);
    const c = new Float64Array([0.4, -0.25, 0.1]);
    const z = new Float64Array([0.1, 0.9, -0.2, 0.0, 0.5]);
    // Tight bounds on indices 1 and 3 to exercise upper and lower clamping
    const lb = new Float64Array([-5.0, 0.0, -5.0, -0.05, -5.0]);
    const ub = new Float64Array([5.0, 1.0, 5.0, 5.0, 5.0]);

    const ref = tsSqpKktStepRef(n, nEq, H, J, grad, c, z, lb, ub);
    const wasmRes = wasmSqpKktStep(n, nEq, H, J, grad, c, z, lb, ub);
    assert.ok(wasmRes, "wasmSqpKktStep must succeed");

    for (let i = 0; i < n; i++) {
      assert.ok(Math.abs(wasmRes.d[i]! - ref.d[i]!) < 1e-11, `d[${i}] mismatch: wasm=${wasmRes.d[i]} ref=${ref.d[i]}`);
      assert.ok(z[i]! + wasmRes.d[i]! >= lb[i]! - 1e-15);
      assert.ok(z[i]! + wasmRes.d[i]! <= ub[i]! + 1e-15);
    }
    for (let i = 0; i < nEq; i++) {
      assert.ok(
        Math.abs(wasmRes.lambda[i]! - ref.lambda[i]!) < 1e-11,
        `lambda[${i}] mismatch: wasm=${wasmRes.lambda[i]} ref=${ref.lambda[i]}`,
      );
    }
  });

  it("handles nEq=0, large KKT systems (scratch growth), and singular KKT rejection", () => {
    // 1. nEq = 0 case
    const n0 = 3;
    const H0 = new Float64Array([2, 0, 0, 0, 4, 0, 0, 0, 5]);
    const g0 = new Float64Array([2, -8, 10]);
    const z0 = new Float64Array([0, 0, 0]);
    const lb0 = new Float64Array([-10, -10, -1]);
    const ub0 = new Float64Array([10, 1.5, 10]);
    const res0 = wasmSqpKktStep(n0, 0, H0, new Float64Array(0), g0, new Float64Array(0), z0, lb0, ub0);
    assert.ok(res0);
    assert.ok(Math.abs(res0.d[0]! - -1.0) < 1e-12);
    assert.ok(Math.abs(res0.d[1]! - 1.5) < 1e-12); // clamped to ub=1.5
    assert.ok(Math.abs(res0.d[2]! - -1.0) < 1e-12); // clamped to lb=-1

    // 2. Large system (n=32, nEq=16 -> kktSize=48) to exercise ensureOptScratch growth
    const n = 32;
    const nEq = 16;
    const H = new Float64Array(n * n);
    for (let i = 0; i < n; i++) H[i * n + i] = 2.0 + 0.1 * i;
    const J = new Float64Array(nEq * n);
    for (let i = 0; i < nEq; i++) {
      J[i * n + i] = 1.0;
      J[i * n + nEq + i] = -0.5;
    }
    const grad = new Float64Array(n);
    const c = new Float64Array(nEq);
    const z = new Float64Array(n);
    const lb = new Float64Array(n).fill(-100);
    const ub = new Float64Array(n).fill(100);
    for (let i = 0; i < n; i++) grad[i] = Math.sin(i + 1);
    for (let i = 0; i < nEq; i++) c[i] = Math.cos(i + 0.5);

    const ref = tsSqpKktStepRef(n, nEq, H, J, grad, c, z, lb, ub);
    const wasmRes = wasmSqpKktStep(n, nEq, H, J, grad, c, z, lb, ub);
    assert.ok(wasmRes);
    for (let i = 0; i < n; i++) {
      assert.ok(Math.abs(wasmRes.d[i]! - ref.d[i]!) < 1e-11);
    }
    for (let i = 0; i < nEq; i++) {
      assert.ok(Math.abs(wasmRes.lambda[i]! - ref.lambda[i]!) < 1e-11);
    }

    // 3. Near-singular KKT matrix returns null
    const singH = new Float64Array([1e-18, 0, 0, 1.0]);
    const singJ = new Float64Array([0, 0]);
    const singRes = wasmSqpKktStep(
      2,
      1,
      singH,
      singJ,
      new Float64Array([1, 1]),
      new Float64Array([0]),
      new Float64Array([0, 0]),
      new Float64Array([-10, -10]),
      new Float64Array([10, 10]),
    );
    assert.equal(singRes, null, "Near-singular KKT matrix must return null");
  });

  it("matches TS reference for damped Powell BFGS update (undamped, Powell-damped, and degenerate)", () => {
    // 1. Standard undamped update with odd dimension n=7
    const n = 7;
    const HInit = new Float64Array(n * n);
    for (let i = 0; i < n; i++) {
      HInit[i * n + i] = 2.0 + 0.25 * i;
      if (i + 1 < n) {
        HInit[i * n + (i + 1)] = 0.1;
        HInit[(i + 1) * n + i] = 0.1;
      }
    }
    const s = new Float64Array([0.2, -0.1, 0.3, 0.05, -0.15, 0.4, -0.25]);
    const yGood = new Float64Array([0.9, -0.4, 1.1, 0.3, -0.6, 1.4, -0.8]);

    const hTsGood = new Float64Array(HInit);
    const hWasmGood = new Float64Array(HInit);
    assert.equal(tsSqpBfgsUpdateRef(n, hTsGood, s, yGood), true);
    assert.equal(wasmSqpBfgsUpdate(n, hWasmGood, s, yGood), true);
    for (let i = 0; i < n * n; i++) {
      assert.ok(Math.abs(hWasmGood[i]! - hTsGood[i]!) < 1e-12, `Good BFGS mismatch at ${i}`);
    }

    // 2. Powell damping trigger: sy < 0.2 * sHs (including negative curvature sy < 0)
    const yNeg = new Float64Array([-1.2, 0.5, -0.9, -0.2, 0.4, -1.1, 0.6]);
    const hTsDamped = new Float64Array(HInit);
    const hWasmDamped = new Float64Array(HInit);
    assert.equal(tsSqpBfgsUpdateRef(n, hTsDamped, s, yNeg), true);
    assert.equal(wasmSqpBfgsUpdate(n, hWasmDamped, s, yNeg), true);
    for (let i = 0; i < n * n; i++) {
      assert.ok(Math.abs(hWasmDamped[i]! - hTsDamped[i]!) < 1e-12, `Damped BFGS mismatch at ${i}`);
    }

    // 3. Degenerate s = 0 -> returns false and leaves H unchanged
    const hZero = new Float64Array(HInit);
    const sZero = new Float64Array(n);
    assert.equal(wasmSqpBfgsUpdate(n, hZero, sZero, yGood), false);
    for (let i = 0; i < n * n; i++) {
      assert.equal(hZero[i], HInit[i]);
    }
  });

  it("produces identical ModelicaOptimizer.solve() results with WASM kernels vs TS fallback", async () => {
    await initBltWasm();
    const dae = new DAEBuilder();
    dae.addVariable("x", VarType.Real);
    dae.setVarStartValue(0, 1.0);
    dae.addVariable("der(x)", VarType.Real);
    dae.addVariable("u", VarType.Real);

    const xExpr = dae.addNameExpr("x");
    const uExpr = dae.addNameExpr("u");
    const twoExpr = dae.addRealLiteral(2.0);
    // Objective integrand: x^2 + u^2
    const x2 = dae.addExpression(ExprKind.Binary, BinOp.Pow, xExpr, twoExpr);
    const u2 = dae.addExpression(ExprKind.Binary, BinOp.Pow, uExpr, twoExpr);
    const objExpr = dae.addExpression(ExprKind.Binary, BinOp.Add, x2, u2);

    // dx/dt = -x + u
    const negOne = dae.addRealLiteral(-1.0);
    const negX = dae.addExpression(ExprKind.Binary, BinOp.Mul, negOne, xExpr);
    const rhsExpr = dae.addExpression(ExprKind.Binary, BinOp.Add, negX, uExpr);
    dae.addEquation(dae.addNameExpr("der(x)"), rhsExpr);

    const problem = {
      objective: objExpr,
      controls: ["u"],
      controlBounds: new Map([["u", { min: -2.0, max: 2.0 }]]),
      startTime: 0,
      stopTime: 1.0,
      numIntervals: 6,
      tolerance: 1e-6,
      maxIterations: 40,
    };

    const wasmOpt = new ModelicaOptimizer(dae, problem);
    const wasmRes = wasmOpt.solve();
    assert.equal(wasmRes.success, true, `WASM SQP should converge: ${wasmRes.messages}`);

    const saved = getSimulateWasmSync();
    let tsRes;
    try {
      setSimulateWasmExports({} as unknown as NonNullable<typeof saved>);
      const tsOpt = new ModelicaOptimizer(dae, problem);
      tsRes = tsOpt.solve();
    } finally {
      setSimulateWasmExports(saved);
    }

    assert.equal(tsRes.success, true, `TS SQP should converge: ${tsRes.messages}`);
    assert.ok(Math.abs(wasmRes.cost - tsRes.cost) < 1e-8, `Cost mismatch: wasm=${wasmRes.cost} ts=${tsRes.cost}`);
    const uWasm = wasmRes.controls.get("u")!;
    const uTs = tsRes.controls.get("u")!;
    for (let k = 0; k < uWasm.length; k++) {
      assert.ok(Math.abs(uWasm[k]! - uTs[k]!) < 1e-6, `Control u[${k}] mismatch: wasm=${uWasm[k]} ts=${uTs[k]}`);
    }
  });
});
