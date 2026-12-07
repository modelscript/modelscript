// SPDX-License-Identifier: AGPL-3.0-or-later
import assert from "node:assert/strict";
import test from "node:test";
import { BinOp, DAEBuilder, EqKind, Variability, VarType } from "../src/dae/wasm_dae.js";
import { buildInitBLT, solveInitialEquationsArena } from "../src/dae/wasm_init.js";

test("buildInitBLT preserves der(x) dependency and solves steady-state input u without mutating caller buffer", () => {
  const arena = new DAEBuilder();

  const tBaseIdx = arena.addVariable("T_base", VarType.Real, Variability.Parameter);
  arena.setVarFixed(tBaseIdx, true);
  arena.setVarStartValue(tBaseIdx, 0.02);
  arena.setVarExpression(tBaseIdx, arena.addRealLiteral(0.02));

  const tIdx = arena.addVariable("T", VarType.Real, Variability.Parameter);
  arena.setVarFixed(tIdx, true);
  arena.setVarStartValue(tIdx, 0.02);
  arena.setVarExpression(tIdx, arena.addName(arena.interner.intern("T_base")));

  const kIdx = arena.addVariable("K", VarType.Real, Variability.Parameter);
  arena.setVarFixed(kIdx, true);
  arena.setVarStartValue(kIdx, 1.0);
  arena.setVarExpression(kIdx, arena.addRealLiteral(1.0));

  const xStartIdx = arena.addVariable("x_start", VarType.Real, Variability.Parameter);
  arena.setVarFixed(xStartIdx, true);
  arena.setVarStartValue(xStartIdx, 1.25);
  arena.setVarExpression(xStartIdx, arena.addRealLiteral(1.25));

  const xIdx = arena.addVariable("x", VarType.Real, Variability.Continuous);
  arena.setVarFixed(xIdx, false);
  const uIdx = arena.addVariable("u", VarType.Real, Variability.Continuous);
  arena.setVarFixed(uIdx, false);

  const eT = arena.addName(arena.interner.intern("T"));
  const eK = arena.addName(arena.interner.intern("K"));
  const eXStart = arena.addName(arena.interner.intern("x_start"));
  const eX = arena.addName(arena.interner.intern("x"));
  const eU = arena.addName(arena.interner.intern("u"));
  const eDerX = arena.addDerExpr(eX);

  // Continuous ODE: T * der(x) = K * u - x
  arena.addEquation(
    EqKind.Simple,
    arena.addBinaryExpr(BinOp.Mul, eT, eDerX),
    arena.addBinaryExpr(BinOp.Sub, arena.addBinaryExpr(BinOp.Mul, eK, eU), eX),
  );
  // Initial equations: x = x_start, der(x) = 0
  arena.addEquation(EqKind.InitialSimple, eX, eXStart);
  arena.addEquation(EqKind.InitialSimple, eDerX, arena.addRealLiteral(0.0));

  const callerInit = new Float64Array(arena.interner.size + 16);
  callerInit[arena.interner.intern("T_base")] = 0.02;
  callerInit[arena.interner.intern("K")] = 1.0;
  callerInit[arena.interner.intern("x_start")] = 1.25;
  const callerSnapshot = new Float64Array(callerInit);

  const blt = buildInitBLT(arena, callerInit);

  // Caller buffer must not be mutated by buildInitBLT
  assert.deepStrictEqual(callerInit, callerSnapshot);

  // der(x) must be matched and solved to 0, while u is solved from T * der(x) = K * u - x
  assert.ok(blt.unknowns.has("der(x)"), "der(x) must remain in InitBLT unknowns");
  const derBlock = blt.blocks.find((b) => b.type === "explicit" && b.target === "der(x)");
  assert.ok(derBlock, "der(x) must be matched to an explicit init block");

  const initVals = new Float64Array(callerInit);
  const res = solveInitialEquationsArena(arena, initVals);
  assert.ok(res.converged, `Expected initialization to converge, got residualNorm=${res.residualNorm}`);
  assert.ok(Math.abs((res.valuesByStringId[arena.interner.intern("x")] ?? 0) - 1.25) < 1e-9);
  assert.ok(Math.abs(res.valuesByStringId[arena.interner.intern("der(x)")] ?? 1) < 1e-9);
  assert.ok(Math.abs((res.valuesByStringId[arena.interner.intern("u")] ?? 0) - 1.25) < 1e-9);
});

test("buildInitBLT lowers initial EqKind.If equations with InitialSimple branches and solves them", () => {
  const arena = new DAEBuilder();

  const ve0Idx = arena.addVariable("VE0", VarType.Real, Variability.Continuous);
  arena.setVarFixed(ve0Idx, false);
  const in0Idx = arena.addVariable("IN0", VarType.Real, Variability.Continuous);
  arena.setVarFixed(in0Idx, false);
  const vb0Idx = arena.addVariable("VB0", VarType.Real, Variability.Continuous);
  arena.setVarFixed(vb0Idx, false);
  const va0Idx = arena.addVariable("VA0", VarType.Real, Variability.Continuous);
  arena.setVarFixed(va0Idx, false);

  const eVE0 = arena.addName(arena.interner.intern("VE0"));
  const eIN0 = arena.addName(arena.interner.intern("IN0"));
  const eVB0 = arena.addName(arena.interner.intern("VB0"));
  const eVA0 = arena.addName(arena.interner.intern("VA0"));

  arena.addEquation(EqKind.InitialSimple, eVE0, arena.addRealLiteral(2.0));
  arena.addEquation(EqKind.InitialSimple, eIN0, arena.addRealLiteral(0.25));

  // Initial if-equation (flags = 1):
  // if IN0 <= 0 then VB0 = VE0 * 1.0; elseif IN0 <= 0.5 then VB0 = VE0 * (1 - 0.5 * IN0); else VB0 = 0.0; end if;
  const condThen = arena.addBinaryExpr(BinOp.Lte, eIN0, arena.addRealLiteral(0.0));
  const condElseIf = arena.addBinaryExpr(BinOp.Lte, eIN0, arena.addRealLiteral(0.5));
  const vb0ElseIfRhs = arena.addBinaryExpr(
    BinOp.Mul,
    eVE0,
    arena.addBinaryExpr(
      BinOp.Sub,
      arena.addRealLiteral(1.0),
      arena.addBinaryExpr(BinOp.Mul, arena.addRealLiteral(0.5), eIN0),
    ),
  );
  const ifEqIdx = arena.addIfEquation(condThen, 1);
  arena.setIfEquationMeta(ifEqIdx, {
    conditionExprId: condThen,
    thenEquations: [{ kind: EqKind.InitialSimple, lhsExprId: eVB0, rhsExprId: eVE0 }],
    elseIfClauses: [
      {
        conditionExprId: condElseIf,
        bodyEquations: [{ kind: EqKind.InitialSimple, lhsExprId: eVB0, rhsExprId: vb0ElseIfRhs }],
      },
    ],
    elseEquations: [{ kind: EqKind.InitialSimple, lhsExprId: eVB0, rhsExprId: arena.addRealLiteral(0.0) }],
  });

  // Division depending on VB0 (mirrors VA0 = Efd0 / VB0)
  arena.addEquation(EqKind.InitialSimple, eVA0, arena.addBinaryExpr(BinOp.Div, arena.addRealLiteral(1.75), eVB0));

  const blt = buildInitBLT(arena);
  assert.equal(blt.equationCount, 4);
  assert.equal(blt.matchedEquationCount, 4);

  const initVals = new Float64Array(arena.interner.size + 16);
  const res = solveInitialEquationsArena(arena, initVals);
  assert.ok(res.converged, `Expected convergence, got residualNorm=${res.residualNorm}`);
  const vb0 = res.valuesByStringId[arena.interner.intern("VB0")] ?? 0;
  const va0 = res.valuesByStringId[arena.interner.intern("VA0")] ?? 0;
  assert.ok(Math.abs(vb0 - 1.75) < 1e-9, `Expected VB0=1.75, got ${vb0}`);
  assert.ok(Math.abs(va0 - 1.0) < 1e-9, `Expected VA0=1.0, got ${va0}`);
});
