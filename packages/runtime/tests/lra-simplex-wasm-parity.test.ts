// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { getDefaultWasmExports, setCachedWasmExports } from "../src/dae/wasm_loader.js";
import { type LraConstraint, LraSimplexSolver } from "../src/formal/lra_simplex.js";

function verifyModel(constraints: LraConstraint[], model: Map<string, number>, tol = 1e-8): void {
  for (const c of constraints) {
    let lhs = 0;
    for (const [v, coeff] of Object.entries(c.coeffs)) {
      lhs += coeff * (model.get(v) ?? 0);
    }
    if (c.op === "<=") assert.ok(lhs <= c.rhs + tol, `Expected ${lhs} <= ${c.rhs}`);
    else if (c.op === "<") assert.ok(lhs < c.rhs + tol, `Expected ${lhs} < ${c.rhs}`);
    else if (c.op === ">=") assert.ok(lhs >= c.rhs - tol, `Expected ${lhs} >= ${c.rhs}`);
    else if (c.op === ">") assert.ok(lhs > c.rhs + tol, `Expected ${lhs} > ${c.rhs}`);
    else assert.ok(Math.abs(lhs - c.rhs) <= tol, `Expected ${lhs} == ${c.rhs}`);
  }
}

describe("LraSimplexSolver WASM vs TS Parity", () => {
  it("matches TS fallback across eligible SAT/UNSAT systems and bypasses WASM when ineligible", () => {
    const wasm = getDefaultWasmExports() as Record<string, unknown> | null;
    assert.ok(wasm && typeof wasm.simplex_solveDutertreDeMoura === "function", "Expected default WASM simplex exports");

    let wasmSolveCalls = 0;
    const origSolve = wasm.simplex_solveDutertreDeMoura as (...args: unknown[]) => number;
    const wrapped = {
      ...wasm,
      simplex_solveDutertreDeMoura: (...args: unknown[]) => {
        wasmSolveCalls++;
        return origSolve(...args);
      },
    };
    setCachedWasmExports(wrapped as never);

    try {
      // 1. Eligible non-strict float-safe SAT system
      const satConstraints: LraConstraint[] = [
        { coeffs: { x: 2, y: 1, z: -1 }, op: "<=", rhs: 10, litId: 1 },
        { coeffs: { x: 1, y: 1 }, op: ">=", rhs: 4, litId: 2 },
        { coeffs: { y: 1, z: 2 }, op: "==", rhs: 6, litId: 3 },
        { coeffs: { x: 1, z: 1 }, op: ">=", rhs: 3, litId: 4 },
      ];
      const sWasm = new LraSimplexSolver();
      const sTs = new LraSimplexSolver();
      for (const c of satConstraints) {
        sWasm.assertConstraint(c);
        sTs.assertConstraint(c);
      }
      sWasm.assertVarBound("x", 0, 8, false, false, 5);
      sTs.assertVarBound("x", 0, 8, false, false, 5);
      sWasm.assertVarBound("y", 0, 8, false, false, 6);
      sTs.assertVarBound("y", 0, 8, false, false, 6);

      const resWasm = sWasm.checkSat();
      const resTs = sTs.checkSatTs();
      assert.ok(wasmSolveCalls >= 1, "Eligible SAT system must dispatch to WASM");
      assert.equal(resWasm.isSat, true);
      assert.equal(resTs.isSat, true);
      verifyModel(satConstraints, resWasm.model!);
      verifyModel(satConstraints, resTs.model!);

      // 2. Subsequent constraint after WASM SAT keeps synced values valid
      const extra: LraConstraint = { coeffs: { x: 1, y: -1 }, op: "==", rhs: 1, litId: 7 };
      sWasm.assertConstraint(extra);
      sTs.assertConstraint(extra);
      const resWasm2 = sWasm.checkSat();
      const resTs2 = sTs.checkSatTs();
      assert.equal(resWasm2.isSat, resTs2.isSat);
      assert.equal(resWasm2.isSat, true);
      verifyModel([...satConstraints, extra], resWasm2.model!);

      // 3. UNSAT with justifications preserves conflictLitIds via TS fallback
      const unsatConstraints: LraConstraint[] = [
        { coeffs: { a: 1, b: 1 }, op: "<=", rhs: 3, litId: 11 },
        { coeffs: { a: 1, b: 1 }, op: ">=", rhs: 5, litId: 12 },
      ];
      const uWasm = new LraSimplexSolver();
      const uTs = new LraSimplexSolver();
      for (const c of unsatConstraints) {
        uWasm.assertConstraint(c);
        uTs.assertConstraint(c);
      }
      const uResWasm = uWasm.checkSat();
      const uResTs = uTs.checkSatTs();
      assert.equal(uResWasm.isSat, false);
      assert.equal(uResTs.isSat, false);
      assert.deepEqual(uResWasm.conflictLitIds?.sort(), uResTs.conflictLitIds?.sort());
      assert.ok((uResWasm.conflictLitIds?.length ?? 0) > 0);

      // 4. Ineligible cases bypass WASM cleanly
      const callsBeforeIneligible = wasmSolveCalls;

      // 4a. Strict inequality (<)
      const strictSolver = new LraSimplexSolver();
      strictSolver.assertConstraint({ coeffs: { x: 1, y: 1 }, op: "<", rhs: 5, litId: 1 });
      strictSolver.assertConstraint({ coeffs: { x: 1, y: 1 }, op: ">=", rhs: 5, litId: 2 });
      assert.equal(strictSolver.checkSat().isSat, false);
      assert.equal(wasmSolveCalls, callsBeforeIneligible);

      // 4b. Unsafe float magnitude (> 1e9)
      const bigSolver = new LraSimplexSolver();
      bigSolver.assertConstraint({ coeffs: { x: 1e12, y: 1 }, op: "==", rhs: 1e12, litId: 1 });
      assert.equal(bigSolver.checkSat().isSat, true);
      assert.equal(wasmSolveCalls, callsBeforeIneligible);

      // 4c. Active pushLevel()
      const incSolver = new LraSimplexSolver();
      incSolver.pushLevel();
      incSolver.assertConstraint({ coeffs: { x: 1, y: 1 }, op: "<=", rhs: 4, litId: 1 });
      assert.equal(incSolver.checkSat().isSat, true);
      assert.equal(wasmSolveCalls, callsBeforeIneligible);
      incSolver.popLevel();
    } finally {
      setCachedWasmExports(wasm as never);
    }
  });
});
