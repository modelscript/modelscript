// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  BinOp,
  Causality,
  DAEBuilder,
  eliminateArenaAliases,
  EqKind,
  initBltWasm,
  Variability,
  VarType,
} from "@modelscript/runtime";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ArenaSimulator, simulateArena } from "../src/core/simulate-arena.js";

await initBltWasm();

describe("Pantelides Dummy-Derivative & Alias Simulation Hardening", () => {
  it("simulates Index-2 constrained state system with active constraint and zero drift", () => {
    // Nonlinear Index-2 DAE:
    //   der(v1) = -v1,  der(v2) = u,  v1 * v2 = 4.0
    // Both v1 and v2 are differential states constrained by v1 * v2 = 4.0 (Index-2)!
    // Exact solution: v1(t) = 2 * exp(-t), v2(t) = 2 * exp(t), v1(t) * v2(t) = 4.0
    const arena = new DAEBuilder();
    const v1 = arena.addVariable("v1", VarType.Real, Variability.Continuous, Causality.Local, 2.0);
    const v2 = arena.addVariable("v2", VarType.Real, Variability.Continuous, Causality.Local, 2.0);
    const u = arena.addVariable("u", VarType.Real, Variability.Continuous, Causality.Local, 2.0);
    arena.setVarFixed(v1, true);

    arena.addEquation(
      EqKind.Simple,
      arena.addDerExpr(arena.addNameExpr("v1")),
      arena.addNegateExpr(arena.addNameExpr("v1")),
    );
    arena.addEquation(EqKind.Simple, arena.addDerExpr(arena.addNameExpr("v2")), arena.addNameExpr("u"));
    arena.addEquation(
      EqKind.Simple,
      arena.addBinaryExpr(BinOp.Mul, arena.addNameExpr("v1"), arena.addNameExpr("v2")),
      arena.addRealLiteral(4.0),
    );

    const sim = new ArenaSimulator(arena);
    sim.prepare();
    assert.equal(sim.dummyDerivatives.size, 1);
    assert.equal(sim.stateVars.size, 1);
    for (const dd of sim.dummyDerivatives) {
      assert.equal(sim.stateVars.has(dd), false);
    }

    const v1Id = arena.getVarNameId(v1);
    const v2Id = arena.getVarNameId(v2);

    for (const solver of ["rk4", "dopri5"] as const) {
      const res = simulateArena(arena, {
        startTime: 0,
        stopTime: 1.0,
        step: 0.02,
        solver,
        outputStringIds: [v1Id, v2Id],
      });

      assert.ok(res.t.length > 10);
      const lastIdx = res.t.length - 1;
      for (let k = 0; k < res.t.length; k++) {
        const val1 = res.y[k]![0]!;
        const val2 = res.y[k]![1]!;
        assert.ok(
          Math.abs(val1 * val2 - 4.0) < 1e-7,
          `[${solver}] Constraint drift at t=${res.t[k]}: |v1*v2 - 4|=${Math.abs(val1 * val2 - 4.0)}`,
        );
      }
      const expectedEnd = 2.0 * Math.exp(-1.0);
      assert.ok(Math.abs(res.y[lastIdx]![0]! - expectedEnd) < 1e-4, `[${solver}] v1(1) mismatch`);
    }
  });

  it("simulates Index-3 Cartesian Pendulum across singular axes using DynamicDummyDerivativeSelector", () => {
    // Horizontal release at (x=1, y=0, vx=0, vy=0), L=1, m=1, g=9.81
    // Note: y=0 at t=0 is singular for y; pendulum swings down through x=0, y=-1 (singular for x) and up to x=-1, y=0!
    const buildPendulum = () => {
      const arena = new DAEBuilder();
      const x = arena.addVariable("x", VarType.Real, Variability.Continuous, Causality.Local, 1.0);
      const y = arena.addVariable("y", VarType.Real, Variability.Continuous, Causality.Local, 0.0);
      const vx = arena.addVariable("vx", VarType.Real, Variability.Continuous, Causality.Local, 0.0);
      const vy = arena.addVariable("vy", VarType.Real, Variability.Continuous, Causality.Local, 0.0);
      const T = arena.addVariable("T", VarType.Real, Variability.Continuous, Causality.Local, 0.0);
      arena.addVariable("m", VarType.Real, Variability.Parameter, Causality.Local, 1.0);
      arena.addVariable("g", VarType.Real, Variability.Parameter, Causality.Local, 9.81);
      arena.addVariable("L", VarType.Real, Variability.Parameter, Causality.Local, 1.0);

      // Eq 0: der(x) = vx
      arena.addEquation(EqKind.Simple, arena.addDerExpr(arena.addNameExpr("x")), arena.addNameExpr("vx"));
      // Eq 1: der(y) = vy
      arena.addEquation(EqKind.Simple, arena.addDerExpr(arena.addNameExpr("y")), arena.addNameExpr("vy"));
      // Eq 2: m * der(vx) = -x * T
      arena.addEquation(
        EqKind.Simple,
        arena.addBinaryExpr(BinOp.Mul, arena.addNameExpr("m"), arena.addDerExpr(arena.addNameExpr("vx"))),
        arena.addBinaryExpr(BinOp.Mul, arena.addNegateExpr(arena.addNameExpr("x")), arena.addNameExpr("T")),
      );
      // Eq 3: m * der(vy) = -y * T - m * g
      arena.addEquation(
        EqKind.Simple,
        arena.addBinaryExpr(BinOp.Mul, arena.addNameExpr("m"), arena.addDerExpr(arena.addNameExpr("vy"))),
        arena.addBinaryExpr(
          BinOp.Sub,
          arena.addBinaryExpr(BinOp.Mul, arena.addNegateExpr(arena.addNameExpr("y")), arena.addNameExpr("T")),
          arena.addBinaryExpr(BinOp.Mul, arena.addNameExpr("m"), arena.addNameExpr("g")),
        ),
      );
      // Eq 4: x^2 + y^2 = L^2
      arena.addEquation(
        EqKind.Simple,
        arena.addBinaryExpr(
          BinOp.Add,
          arena.addBinaryExpr(BinOp.Pow, arena.addNameExpr("x"), arena.addRealLiteral(2.0)),
          arena.addBinaryExpr(BinOp.Pow, arena.addNameExpr("y"), arena.addRealLiteral(2.0)),
        ),
        arena.addBinaryExpr(BinOp.Pow, arena.addNameExpr("L"), arena.addRealLiteral(2.0)),
      );

      return {
        arena,
        ids: [arena.getVarNameId(x), arena.getVarNameId(y), arena.getVarNameId(vx), arena.getVarNameId(vy)],
      };
    };

    for (const solver of ["rk4", "dopri5"] as const) {
      const { arena, ids } = buildPendulum();
      const res = simulateArena(arena, {
        startTime: 0,
        stopTime: 2.0,
        step: 0.005,
        solver,
        atol: 1e-7,
        rtol: 1e-7,
        outputStringIds: ids,
      });

      assert.ok(res.t.length > 50);
      let maxPosDrift = 0;
      let maxVelDrift = 0;
      let minY = Infinity;
      let minX = Infinity;

      for (let k = 0; k < res.t.length; k++) {
        const xVal = res.y[k]![0]!;
        const yVal = res.y[k]![1]!;
        const vxVal = res.y[k]![2]!;
        const vyVal = res.y[k]![3]!;
        assert.ok(Number.isFinite(xVal) && Number.isFinite(yVal) && Number.isFinite(vxVal) && Number.isFinite(vyVal));
        const posDrift = Math.abs(xVal * xVal + yVal * yVal - 1.0);
        const velDrift = Math.abs(2.0 * xVal * vxVal + 2.0 * yVal * vyVal);
        if (posDrift > maxPosDrift) maxPosDrift = posDrift;
        if (velDrift > maxVelDrift) maxVelDrift = velDrift;
        if (yVal < minY) minY = yVal;
        if (xVal < minX) minX = xVal;
      }

      // Pendulum must swing down near y = -1 and cross x = 0 into x < 0
      assert.ok(minY < -0.95, `[${solver}] Pendulum did not swing down: minY=${minY}`);
      assert.ok(minX < -0.5, `[${solver}] Pendulum did not cross x=0: minX=${minX}`);
      assert.ok(maxPosDrift < 1e-4, `[${solver}] Position constraint drift too high: ${maxPosDrift}`);
      assert.ok(maxVelDrift < 1e-3, `[${solver}] Velocity constraint drift too high: ${maxVelDrift}`);
    }
  });

  it("simulates a DAE with negated alias elimination (a.i + b.i = 0) end-to-end", () => {
    const arena = new DAEBuilder();
    const aI = arena.addVariable("a.i", VarType.Real, Variability.Continuous, Causality.Local, 0.0);
    const bI = arena.addVariable("b.i", VarType.Real, Variability.Continuous, Causality.Local, 0.0);
    const q = arena.addVariable("q", VarType.Real, Variability.Continuous, Causality.Local, 1.0);
    arena.setVarFlow(aI, true);
    arena.setVarFlow(bI, true);

    // a.i + b.i = 0
    arena.addEquation(
      EqKind.Simple,
      arena.addBinaryExpr(BinOp.Add, arena.addNameExpr("a.i"), arena.addNameExpr("b.i")),
      arena.addRealLiteral(0.0),
    );
    // b.i = -2.0  => a.i = +2.0
    arena.addEquation(EqKind.Simple, arena.addNameExpr("b.i"), arena.addRealLiteral(-2.0));
    // der(q) = a.i
    arena.addEquation(EqKind.Simple, arena.addDerExpr(arena.addNameExpr("q")), arena.addNameExpr("a.i"));

    eliminateArenaAliases(arena);

    const res = simulateArena(arena, {
      startTime: 0,
      stopTime: 1.0,
      step: 0.05,
      solver: "rk4",
      outputStringIds: [arena.getVarNameId(q)],
    });

    const lastQ = res.y[res.y.length - 1]![0]!;
    assert.ok(Math.abs(lastQ - 3.0) < 1e-9, `Expected q(1.0) = 3.0, got ${lastQ}`);
  });
});
