// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { pantelidesIndexReductionArena } from "../src/analysis/wasm_pantelides.js";
import {
  BinOp,
  Causality,
  DAEBuilder,
  eliminateArenaAliases,
  EqKind,
  ExprKind,
  Variability,
  VarType,
} from "../src/dae/wasm_dae.js";
import { evaluateArenaRuntime } from "../src/dae/wasm_evaluator.js";

describe("Alias Elimination & Pantelides Hardening", () => {
  it("eliminates negated flow conservation alias (a.i + b.i = 0) and collapses double negations without touching 3-term KCL", () => {
    const dae = new DAEBuilder();
    const vA = dae.addVariable("a.i", VarType.Real, Variability.Continuous, Causality.Local, 0.0);
    const vB = dae.addVariable("b.i", VarType.Real, Variability.Continuous, Causality.Local, 0.0);
    const vC = dae.addVariable("c", VarType.Real, Variability.Continuous, Causality.Local, 0.0);
    const vZ = dae.addVariable("z", VarType.Real, Variability.Continuous, Causality.Local, 0.0);
    // 3-term KCL variables (must NOT be aliased)
    const p1 = dae.addVariable("p1.i", VarType.Real, Variability.Continuous, Causality.Local, 0.0);
    const p2 = dae.addVariable("p2.i", VarType.Real, Variability.Continuous, Causality.Local, 0.0);
    const p3 = dae.addVariable("p3.i", VarType.Real, Variability.Continuous, Causality.Local, 0.0);
    dae.setVarFlow(vA, true);
    dae.setVarFlow(vB, true);
    dae.setVarFlow(p1, true);
    dae.setVarFlow(p2, true);
    dae.setVarFlow(p3, true);

    // Eq 0: a.i + b.i = 0  (2-port flow conservation)
    const eqAlias = dae.addEquation(
      EqKind.Simple,
      dae.addBinaryExpr(BinOp.Add, dae.addNameExpr("a.i"), dae.addNameExpr("b.i")),
      dae.addRealLiteral(0.0),
    );
    // Eq 1: c = 2 * b.i  -> c = 2 * (-a.i)
    const eqDouble = dae.addEquation(
      EqKind.Simple,
      dae.addNameExpr("c"),
      dae.addBinaryExpr(BinOp.Mul, dae.addRealLiteral(2.0), dae.addNameExpr("b.i")),
    );
    // Eq 2: z = -b.i + 1.0 -> z = a.i + 1.0 (double negation collapsed!)
    const eqNeg = dae.addEquation(
      EqKind.Simple,
      dae.addNameExpr("z"),
      dae.addBinaryExpr(BinOp.Add, dae.addNegateExpr(dae.addNameExpr("b.i")), dae.addRealLiteral(1.0)),
    );
    // Eq 3: p1.i + p2.i + p3.i = 0 (3-term KCL, MUST NOT be eliminated)
    const eqKcl3 = dae.addEquation(
      EqKind.Simple,
      dae.addBinaryExpr(
        BinOp.Add,
        dae.addBinaryExpr(BinOp.Add, dae.addNameExpr("p1.i"), dae.addNameExpr("p2.i")),
        dae.addNameExpr("p3.i"),
      ),
      dae.addRealLiteral(0.0),
    );

    eliminateArenaAliases(dae);

    // Exactly one of {a.i, b.i} is eliminated; spanning-tree eq 0 is removed
    const removedCount = (dae.isVarRemoved(vA) ? 1 : 0) + (dae.isVarRemoved(vB) ? 1 : 0);
    assert.equal(removedCount, 1);
    const vElim = dae.isVarRemoved(vB) ? vB : vA;
    const vRoot = vElim === vB ? vA : vB;
    assert.equal(dae.getAlias(vElim), dae.getVarNameId(vRoot));
    assert.equal(dae.isEqRemoved(eqAlias), true);

    // 3-term KCL variables and equation must remain untouched
    assert.equal(dae.isVarRemoved(p1), false);
    assert.equal(dae.isVarRemoved(p2), false);
    assert.equal(dae.isVarRemoved(p3), false);
    assert.equal(dae.isEqRemoved(eqKcl3), false);

    // Evaluate rewritten equations numerically when root = 4.0 (so elim = -4.0)
    const env = new Float64Array(dae.interner.size + 16);
    env[dae.getVarNameId(vRoot)] = 4.0;
    const cVal = evaluateArenaRuntime(dae, dae.getEqRhs(eqDouble), env);
    const zVal = evaluateArenaRuntime(dae, dae.getEqRhs(eqNeg), env);
    if (vElim === vB) {
      assert.equal(cVal, -8.0);
      assert.equal(zVal, 5.0);
      // Double negation `-b.i` inside `(-b.i) + 1` collapsed cleanly to ExprKind.Name(a.i)
      const rhsNeg = dae.getEqRhs(eqNeg);
      assert.equal(dae.getExprKind(rhsNeg), ExprKind.Binary);
      assert.equal(dae.getExprKind(dae.getExprLeft(rhsNeg)), ExprKind.Name);
    } else {
      assert.equal(cVal, 8.0);
      assert.equal(zVal, -3.0);
    }
  });

  it("supports 0 = x + y, x = -y, -x = y across Simple and Connect equations", () => {
    const dae = new DAEBuilder();
    const x = dae.addVariable("x", VarType.Real, Variability.Continuous, Causality.Local, 0.0);
    const y = dae.addVariable("comp.y", VarType.Real, Variability.Continuous, Causality.Local, 0.0);
    const w = dae.addVariable("comp.sub.w", VarType.Real, Variability.Continuous, Causality.Local, 0.0);
    const p = dae.addVariable("p", VarType.Real, Variability.Continuous, Causality.Local, 0.0);

    // Eq 0: 0 = x + comp.y  (Connect)
    const eq0 = dae.addEquation(
      EqKind.Connect,
      dae.addRealLiteral(0.0),
      dae.addBinaryExpr(BinOp.Add, dae.addNameExpr("x"), dae.addNameExpr("comp.y")),
    );
    // Eq 1: -comp.y = comp.sub.w (Simple) -> comp.sub.w = -comp.y = +x!
    const eq1 = dae.addEquation(
      EqKind.Simple,
      dae.addNegateExpr(dae.addNameExpr("comp.y")),
      dae.addNameExpr("comp.sub.w"),
    );
    // Eq 2: p = comp.sub.w (keep p separate? Wait: p = comp.sub.w also aliases p -> x)
    const eq2 = dae.addEquation(
      EqKind.Simple,
      dae.addNameExpr("p"),
      dae.addBinaryExpr(BinOp.Add, dae.addNameExpr("comp.sub.w"), dae.addRealLiteral(1.0)),
    );

    eliminateArenaAliases(dae);

    // x has highest score (0 dots, len 1) -> root; comp.y and comp.sub.w eliminated
    assert.equal(dae.isVarRemoved(x), false);
    assert.equal(dae.isVarRemoved(y), true);
    assert.equal(dae.isVarRemoved(w), true);
    assert.equal(dae.isVarRemoved(p), false);
    assert.equal(dae.isEqRemoved(eq0), true);
    assert.equal(dae.isEqRemoved(eq1), true);
    assert.equal(dae.isEqRemoved(eq2), false);

    // p = comp.sub.w + 1 = x + 1 (since comp.y = -x and comp.sub.w = -comp.y = x)
    const env = new Float64Array(dae.interner.size + 16);
    env[dae.getVarNameId(x)] = 5.0;
    assert.equal(evaluateArenaRuntime(dae, dae.getEqRhs(eq2), env), 6.0);
  });

  it("preserves min, max, nominal, stateSelect, and explicit start attributes across positive and negated merges", () => {
    // Case A: positive merge (long.b -> shortA)
    const daePos = new DAEBuilder();
    const shortA = daePos.addVariable("a", VarType.Real, Variability.Continuous, Causality.Local, 0.0);
    const longB = daePos.addVariable("sub.b", VarType.Real, Variability.Continuous, Causality.Local, 0.0);
    const minExpr = daePos.addRealLiteral(-5.0);
    const maxExpr = daePos.addRealLiteral(15.0);
    const nomExpr = daePos.addRealLiteral(10.0);
    const startExpr = daePos.addRealLiteral(3.25);
    const ssExpr = daePos.addEnumLiteral(4, "StateSelect.prefer");

    daePos.setVarAttr(longB, "min", minExpr);
    daePos.setVarAttr(longB, "max", maxExpr);
    daePos.setVarAttr(longB, "nominal", nomExpr);
    daePos.setVarAttr(longB, "start", startExpr);
    daePos.setVarAttr(longB, "stateSelect", ssExpr);
    daePos.setVarFixed(longB, true);

    daePos.addEquation(EqKind.Simple, daePos.addNameExpr("a"), daePos.addNameExpr("sub.b"));
    eliminateArenaAliases(daePos);

    assert.equal(daePos.isVarRemoved(shortA), false);
    assert.equal(daePos.isVarRemoved(longB), true);
    assert.equal(daePos.getVarStartValue(shortA), 3.25);
    assert.equal(daePos.isVarFixed(shortA), true);
    assert.equal(daePos.getExprRealValue(daePos.getVarAttrExprId(shortA, "min")!), -5.0);
    assert.equal(daePos.getExprRealValue(daePos.getVarAttrExprId(shortA, "max")!), 15.0);
    assert.equal(daePos.getExprRealValue(daePos.getVarAttrExprId(shortA, "nominal")!), 10.0);
    assert.equal(daePos.getExprRealValue(daePos.getVarAttrExprId(shortA, "start")!), 3.25);
    assert.equal(daePos.getVarAttrExprId(shortA, "stateSelect"), ssExpr);

    // Case B: negated merge (u + sub.v = 0 => sub.v = -u) flips & negates min/max and negates start
    const daeNeg = new DAEBuilder();
    const u = daeNeg.addVariable("u", VarType.Real, Variability.Continuous, Causality.Local, 0.0);
    const v = daeNeg.addVariable("sub.v", VarType.Real, Variability.Continuous, Causality.Local, 0.0);
    daeNeg.setVarAttr(v, "min", daeNeg.addRealLiteral(-2.0));
    daeNeg.setVarAttr(v, "max", daeNeg.addRealLiteral(8.0));
    daeNeg.setVarAttr(v, "nominal", daeNeg.addRealLiteral(4.0));
    daeNeg.setVarAttr(v, "start", daeNeg.addRealLiteral(3.0));
    const ssAlways = daeNeg.addEnumLiteral(5, "StateSelect.always");
    daeNeg.setVarAttr(v, "stateSelect", ssAlways);

    daeNeg.addEquation(
      EqKind.Simple,
      daeNeg.addBinaryExpr(BinOp.Add, daeNeg.addNameExpr("u"), daeNeg.addNameExpr("sub.v")),
      daeNeg.addRealLiteral(0.0),
    );
    eliminateArenaAliases(daeNeg);

    assert.equal(daeNeg.isVarRemoved(u), false);
    assert.equal(daeNeg.isVarRemoved(v), true);
    assert.equal(daeNeg.getVarStartValue(u), -3.0);
    assert.equal(daeNeg.getExprRealValue(daeNeg.getVarAttrExprId(u, "start")!), -3.0);
    // v in [-2, 8] => u = -v in [-8, 2]
    assert.equal(daeNeg.getExprRealValue(daeNeg.getVarAttrExprId(u, "min")!), -8.0);
    assert.equal(daeNeg.getExprRealValue(daeNeg.getVarAttrExprId(u, "max")!), 2.0);
    assert.equal(daeNeg.getExprRealValue(daeNeg.getVarAttrExprId(u, "nominal")!), 4.0);
    assert.equal(daeNeg.getVarAttrExprId(u, "stateSelect"), ssAlways);
  });

  it("does not collapse duplicate or over-constraining equations (x = y; x = y;)", () => {
    const dae = new DAEBuilder();
    const x = dae.addVariable("x", VarType.Real, Variability.Continuous, Causality.Local, 0.0);
    const y = dae.addVariable("sub.y", VarType.Real, Variability.Continuous, Causality.Local, 0.0);

    const eq0 = dae.addEquation(EqKind.Simple, dae.addNameExpr("x"), dae.addNameExpr("sub.y"));
    const eq1 = dae.addEquation(EqKind.Simple, dae.addNameExpr("x"), dae.addNameExpr("sub.y"));

    eliminateArenaAliases(dae);

    assert.equal(dae.isVarRemoved(x), false);
    assert.equal(dae.isVarRemoved(y), true);
    // Only the spanning-tree equation eq0 is removed; duplicate over-constraining eq1 stays active
    assert.equal(dae.isEqRemoved(eq0), true);
    assert.equal(dae.isEqRemoved(eq1), false);
  });

  it("keeps differentiated algebraic constraints as EqKind.Simple in Pantelides index reduction", () => {
    const arena = new DAEBuilder();
    const x = arena.addVariable("x", VarType.Real, Variability.Continuous);
    const y = arena.addVariable("y", VarType.Real, Variability.Continuous);
    const derX = arena.addVariable("der(x)", VarType.Real, Variability.Continuous);
    const derY = arena.addVariable("der(y)", VarType.Real, Variability.Continuous);

    const eqConstraint = arena.addEquation(
      EqKind.Simple,
      arena.addBinaryExpr(BinOp.Sub, arena.addNameExpr("x"), arena.addNameExpr("y")),
      arena.addRealLiteral(0.0),
    );
    arena.addEquation(
      EqKind.Simple,
      arena.addDerExpr(arena.addNameExpr("x")),
      arena.addNegateExpr(arena.addNameExpr("x")),
    );

    const res = pantelidesIndexReductionArena(arena, new Set([x, y]), new Set([derX, derY]), new Set());

    assert.equal(res.structuralIndex, 2);
    assert.equal(res.dummyDerivatives.size, 1);
    assert.equal(res.generatedEquations.length, 1);
    // Original algebraic constraint MUST remain EqKind.Simple (active during simulation)
    assert.equal(arena.getEqKind(eqConstraint), EqKind.Simple);
  });

  it("preserves non-parameter explicit binding expressions when eliminating alias into a root that already has an equation", () => {
    const dae = new DAEBuilder();
    const qFlow = dae.addVariable("cond.Q_flow", VarType.Real, Variability.Continuous, Causality.Local, 0.0);
    const portA = dae.addVariable("cond.port_a.Q_flow", VarType.Real, Variability.Continuous, Causality.Local, 0.0);
    const heatQ = dae.addVariable("res.heatPort.Q_flow", VarType.Real, Variability.Continuous, Causality.Local, 0.0);
    const loss = dae.addVariable("res.LossPower", VarType.Real, Variability.Continuous, Causality.Local, 0.0);
    const dT = dae.addVariable("cond.dT", VarType.Real, Variability.Continuous, Causality.Local, 0.0);
    dae.setVarFlow(portA, true);
    dae.setVarFlow(heatQ, true);

    // Explicit continuous binding on connector: res.heatPort.Q_flow = -res.LossPower
    dae.setVarExpression(heatQ, dae.addNegateExpr(dae.addNameExpr("res.LossPower")));

    // cond.Q_flow = 50 * cond.dT
    dae.addEquation(
      EqKind.Simple,
      dae.addNameExpr("cond.Q_flow"),
      dae.addBinaryExpr(BinOp.Mul, dae.addRealLiteral(50.0), dae.addNameExpr("cond.dT")),
    );
    // cond.port_a.Q_flow = cond.Q_flow
    dae.addEquation(EqKind.Simple, dae.addNameExpr("cond.port_a.Q_flow"), dae.addNameExpr("cond.Q_flow"));
    // cond.port_a.Q_flow + res.heatPort.Q_flow = 0
    dae.addEquation(
      EqKind.Simple,
      dae.addBinaryExpr(BinOp.Add, dae.addNameExpr("cond.port_a.Q_flow"), dae.addNameExpr("res.heatPort.Q_flow")),
      dae.addRealLiteral(0.0),
    );

    eliminateArenaAliases(dae);

    assert.equal(dae.isVarRemoved(qFlow), false);
    assert.equal(dae.isVarRemoved(portA), true);
    assert.equal(dae.isVarRemoved(heatQ), true);
    assert.equal(dae.isVarRemoved(loss), false);

    // Both cond.Q_flow = 50 * cond.dT and cond.Q_flow = res.LossPower must be active
    let activeSimpleCount = 0;
    let hasLossEq = false;
    const lossNameId = dae.getVarNameId(loss);
    const qFlowNameId = dae.getVarNameId(qFlow);
    for (let i = 0; i < dae.eqCount; i++) {
      if (dae.isEqRemoved(i) || dae.getEqKind(i) !== EqKind.Simple) continue;
      activeSimpleCount++;
      const lhs = dae.getEqLhs(i);
      const rhs = dae.getEqRhs(i);
      if (
        dae.getExprKind(lhs) === ExprKind.Name &&
        dae.getExprData1(lhs) === qFlowNameId &&
        dae.getExprKind(rhs) === ExprKind.Name &&
        dae.getExprData1(rhs) === lossNameId
      ) {
        hasLossEq = true;
      }
    }
    assert.equal(activeSimpleCount, 2);
    assert.equal(hasLossEq, true);
  });
});
