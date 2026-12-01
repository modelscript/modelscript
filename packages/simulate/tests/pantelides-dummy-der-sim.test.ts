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

  it("reduces Index-3 rigid gear + damper + spring rotational drivetrain without flow-poisoning potential vars", () => {
    // Mirrors Modelica.Mechanics.Rotational.Examples.First kinematic + constitutive structure:
    //   inertia1 (J=0.1) -- idealGear (ratio=10, support=fixed) -- inertia2 (J=2, fixed=true)
    //     -- damper (d=10, to fixed) and spring (c=1e4) -- inertia3 (J=2)
    //   spring.tau = c * spring.phi_rel couples flow (spring.tau) to potential (spring.phi_rel).
    const arena = new DAEBuilder();
    const addCont = (name: string, start = 0, fixed = false, flow = false) => {
      const idx = arena.addVariable(name, VarType.Real, Variability.Continuous, Causality.Local, start);
      if (fixed) arena.setVarFixed(idx, true);
      if (flow) arena.setVarFlow(idx, true);
      return idx;
    };
    const addParam = (name: string, val: number) =>
      arena.addVariable(name, VarType.Real, Variability.Parameter, Causality.Local, val);

    addParam("inertia1.J", 0.1);
    addParam("inertia2.J", 2.0);
    addParam("inertia3.J", 2.0);
    addParam("idealGear.ratio", 10.0);
    addParam("spring.c", 1e4);
    addParam("damper.d", 10.0);

    addCont("fixed.flange.phi", 0.0);
    addCont("fixed.flange.tau", 0.0, false, true);
    addCont("inertia1.phi", 0.0);
    addCont("inertia1.w", 0.0);
    addCont("inertia1.a", 0.0);
    addCont("inertia1.flange_a.phi", 0.0);
    addCont("inertia1.flange_b.phi", 0.0);
    addCont("inertia1.flange_a.tau", 0.0, false, true);
    addCont("inertia1.flange_b.tau", 0.0, false, true);
    addCont("idealGear.phi_support", 0.0);
    addCont("idealGear.phi_a", 0.0);
    addCont("idealGear.phi_b", 0.0);
    addCont("idealGear.flange_a.phi", 0.0);
    addCont("idealGear.flange_b.phi", 0.0);
    addCont("idealGear.flange_a.tau", 0.0, false, true);
    addCont("idealGear.flange_b.tau", 0.0, false, true);
    addCont("inertia2.phi", 0.0, true);
    addCont("inertia2.w", 0.0, true);
    addCont("inertia2.a", 0.0);
    addCont("inertia2.flange_a.phi", 0.0);
    addCont("inertia2.flange_b.phi", 0.0);
    addCont("inertia2.flange_a.tau", 0.0, false, true);
    addCont("inertia2.flange_b.tau", 0.0, false, true);
    addCont("spring.phi_rel", 0.0, true);
    addCont("spring.tau", 0.0);
    addCont("spring.flange_a.phi", 0.0);
    addCont("spring.flange_b.phi", 0.0);
    addCont("spring.flange_a.tau", 0.0, false, true);
    addCont("spring.flange_b.tau", 0.0, false, true);
    addCont("inertia3.phi", 0.0);
    addCont("inertia3.w", 0.0, true);
    addCont("inertia3.a", 0.0);
    addCont("inertia3.flange_a.phi", 0.0);
    addCont("inertia3.flange_a.tau", 0.0, false, true);
    const damperPhiRel = addCont("damper.phi_rel", 0.0);
    addCont("damper.w_rel", 0.0);
    addCont("damper.a_rel", 0.0);
    addCont("damper.tau", 0.0);
    addCont("damper.flange_a.phi", 0.0);
    addCont("damper.flange_b.phi", 0.0);
    addCont("damper.flange_a.tau", 0.0, false, true);
    addCont("damper.flange_b.tau", 0.0, false, true);

    const eq = (l: number, r: number) => arena.addEquation(EqKind.Simple, l, r);
    const n = (s: string) => arena.addNameExpr(s);
    const add = (a: number, b: number) => arena.addBinaryExpr(BinOp.Add, a, b);
    const sub = (a: number, b: number) => arena.addBinaryExpr(BinOp.Sub, a, b);
    const mul = (a: number, b: number) => arena.addBinaryExpr(BinOp.Mul, a, b);

    eq(n("fixed.flange.phi"), arena.addRealLiteral(0.0));
    eq(n("idealGear.phi_support"), n("fixed.flange.phi"));
    eq(n("inertia1.flange_a.tau"), arena.addRealLiteral(5.0)); // constant driving torque +5
    eq(n("inertia1.phi"), n("inertia1.flange_a.phi"));
    eq(n("inertia1.phi"), n("inertia1.flange_b.phi"));
    eq(n("inertia1.w"), arena.addDerExpr(n("inertia1.phi")));
    eq(n("inertia1.a"), arena.addDerExpr(n("inertia1.w")));
    eq(mul(n("inertia1.J"), n("inertia1.a")), add(n("inertia1.flange_a.tau"), n("inertia1.flange_b.tau")));
    eq(n("idealGear.phi_a"), sub(n("idealGear.flange_a.phi"), n("idealGear.phi_support")));
    eq(n("idealGear.phi_b"), sub(n("idealGear.flange_b.phi"), n("idealGear.phi_support")));
    eq(n("idealGear.phi_a"), mul(n("idealGear.ratio"), n("idealGear.phi_b")));
    eq(
      arena.addRealLiteral(0.0),
      add(mul(n("idealGear.ratio"), n("idealGear.flange_a.tau")), n("idealGear.flange_b.tau")),
    );
    eq(n("inertia2.phi"), n("inertia2.flange_a.phi"));
    eq(n("inertia2.phi"), n("inertia2.flange_b.phi"));
    eq(n("inertia2.w"), arena.addDerExpr(n("inertia2.phi")));
    eq(n("inertia2.a"), arena.addDerExpr(n("inertia2.w")));
    eq(mul(n("inertia2.J"), n("inertia2.a")), add(n("inertia2.flange_a.tau"), n("inertia2.flange_b.tau")));
    eq(n("spring.tau"), mul(n("spring.c"), n("spring.phi_rel")));
    eq(n("spring.phi_rel"), sub(n("spring.flange_b.phi"), n("spring.flange_a.phi")));
    eq(n("spring.flange_b.tau"), n("spring.tau"));
    eq(n("spring.flange_a.tau"), arena.addNegateExpr(n("spring.tau")));
    eq(n("inertia3.phi"), n("inertia3.flange_a.phi"));
    eq(n("inertia3.w"), arena.addDerExpr(n("inertia3.phi")));
    eq(n("inertia3.a"), arena.addDerExpr(n("inertia3.w")));
    eq(mul(n("inertia3.J"), n("inertia3.a")), n("inertia3.flange_a.tau"));
    eq(n("damper.tau"), mul(n("damper.d"), n("damper.w_rel")));
    eq(n("damper.phi_rel"), sub(n("damper.flange_b.phi"), n("damper.flange_a.phi")));
    eq(n("damper.w_rel"), arena.addDerExpr(n("damper.phi_rel")));
    eq(n("damper.a_rel"), arena.addDerExpr(n("damper.w_rel")));
    eq(n("damper.flange_b.tau"), n("damper.tau"));
    eq(n("damper.flange_a.tau"), arena.addNegateExpr(n("damper.tau")));
    eq(n("inertia1.flange_b.phi"), n("idealGear.flange_a.phi"));
    eq(n("idealGear.flange_b.phi"), n("inertia2.flange_a.phi"));
    eq(n("inertia2.flange_b.phi"), n("spring.flange_a.phi"));
    eq(n("damper.flange_a.phi"), n("inertia2.flange_b.phi"));
    eq(n("damper.flange_b.phi"), n("fixed.flange.phi"));
    eq(n("spring.flange_b.phi"), n("inertia3.flange_a.phi"));
    eq(add(n("inertia1.flange_b.tau"), n("idealGear.flange_a.tau")), arena.addRealLiteral(0.0));
    eq(add(n("idealGear.flange_b.tau"), n("inertia2.flange_a.tau")), arena.addRealLiteral(0.0));
    eq(
      add(add(n("inertia2.flange_b.tau"), n("spring.flange_a.tau")), n("damper.flange_a.tau")),
      arena.addRealLiteral(0.0),
    );
    eq(add(n("spring.flange_b.tau"), n("inertia3.flange_a.tau")), arena.addRealLiteral(0.0));

    const sim = new ArenaSimulator(arena);
    sim.prepare();
    assert.equal(sim.stateVars.size, 4, `Expected 4 true states, got ${sim.stateVars.size}`);
    assert.equal(sim.dummyDerivatives.size, 0);

    const res = simulateArena(arena, {
      startTime: 0,
      stopTime: 0.5,
      step: 0.002,
      solver: "dopri5",
      atol: 1e-7,
      rtol: 1e-7,
      outputStringIds: [
        arena.getVarNameId(damperPhiRel),
        arena.interner.intern("inertia2.phi"),
        arena.interner.intern("inertia2.w"),
        arena.interner.intern("inertia3.w"),
      ],
    });
    const last = res.y[res.y.length - 1]!;
    // With positive driving torque +5 on inertia1, inertia2 accelerates positively and damper.phi_rel = -inertia2.phi < 0
    assert.ok(last[1]! > 0.1, `Expected inertia2.phi(0.5) > 0.1, got ${last[1]}`);
    assert.ok(Math.abs(last[0]! + last[1]!) < 1e-10, `damper.phi_rel + inertia2.phi = ${last[0]! + last[1]!}`);
    assert.ok(last[2]! > 0.5 && last[3]! > 0.5, `Expected positive angular velocities, got ${last[2]}, ${last[3]}`);
  });
});
