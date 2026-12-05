// SPDX-License-Identifier: AGPL-3.0-or-later

import { compileArenaToDae } from "@modelscript/formal";
import {
  BinOp,
  Causality,
  DAEBuilder,
  EqKind,
  Interval,
  UnaryOp,
  VarType,
  Variability,
  initBltWasm,
} from "@modelscript/runtime";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { runEnsembleArena } from "../src/core/webgpu-ensemble-runner.js";

await initBltWasm();

describe("Sound Set-Based Reachability Ensemble (Verify Set)", () => {
  it("proves safety on a continuous ODE with uncertain parameter in a single set-valued pass", async () => {
    // Linear decay: der(x) = -k * x, x(0) = 1.0, k ∈ [1.8, 2.2], safety x <= 1.05
    const arena = new DAEBuilder("ReachabilityDecay");
    arena.experiment = { startTime: 0, stopTime: 0.4, interval: 0.05 };
    arena.addVariable("x", VarType.Real, Variability.Continuous, Causality.Local, 1.0);
    const kIdx = arena.addVariable("k", VarType.Real, Variability.Parameter, Causality.Local, 2.0);
    arena.setVarExpression(kIdx, arena.addRealLiteral(2.0));

    const xName = arena.addNameExpr("x");
    const derX = arena.addDerExpr(arena.addNameExpr("x"));
    const rhs = arena.addBinaryExpr(BinOp.Mul, arena.addUnaryExpr(UnaryOp.Negate, arena.addNameExpr("k")), xName);
    arena.addEquation(EqKind.Simple, derX, rhs);

    const res = await runEnsembleArena(
      arena,
      {
        mode: "reachability",
        setMethod: "zonotope",
        preferGpu: false,
        parameters: [{ name: "k", center: 2.0, radius: 0.2 }],
        requirements: [{ variable: "x", direction: "max", limit: 1.05 }],
      },
      { startTime: 0, stopTime: 0.4, step: 0.05 },
    );

    assert.equal(res.mode, "reachability");
    assert.equal(res.numSamples, 1, "Sound set-based reachability runs in a single set-valued pass");
    assert.ok(res.verificationStatus, "Expected verificationStatus metadata");
    assert.equal(res.verificationStatus.verdict, "proven");
    assert.equal(res.verificationStatus.certified, true);
    assert.equal(res.verificationStatus.method, "zonotope-dae");
    assert.equal(res.bands["x"]?.[0]?.semantics, "guaranteed");
    assert.ok(res.bands["x"]![0]!.hi.every((v) => v <= 1.05));
  });

  it("relaxes non-smooth EqKind.If equations via Filippov convex hull in compileArenaToDae", async () => {
    // Switching saturation right-hand side inside EqKind.If
    const arena = new DAEBuilder("FilippovSatModel");
    arena.experiment = { startTime: 0, stopTime: 0.25, interval: 0.05 };
    arena.addVariable("x", VarType.Real, Variability.Continuous, Causality.Local, 0.5);
    arena.addVariable("u", VarType.Real, Variability.Continuous, Causality.Local, 0.0);
    const pIdx = arena.addVariable("p", VarType.Real, Variability.Parameter, Causality.Local, 1.0);
    arena.setVarExpression(pIdx, arena.addRealLiteral(1.0));

    // der(x) = -x + u
    arena.addEquation(
      EqKind.Simple,
      arena.addDerExpr(arena.addNameExpr("x")),
      arena.addBinaryExpr(BinOp.Sub, arena.addNameExpr("u"), arena.addNameExpr("x")),
    );

    // if p * x > 0.2 then u = 0.2 else u = p * x
    const px = arena.addBinaryExpr(BinOp.Mul, arena.addNameExpr("p"), arena.addNameExpr("x"));
    const cond = arena.addBinaryExpr(BinOp.Gt, px, arena.addRealLiteral(0.2));
    const ifIdx = arena.addIfEquation(cond);
    arena.setIfEquationMeta(ifIdx, {
      conditionExprId: cond,
      thenEquations: [{ kind: EqKind.Simple, lhsExprId: arena.addNameExpr("u"), rhsExprId: arena.addRealLiteral(0.2) }],
      elseIfClauses: [],
      elseEquations: [
        {
          kind: EqKind.Simple,
          lhsExprId: arena.addNameExpr("u"),
          rhsExprId: arena.addBinaryExpr(BinOp.Mul, arena.addNameExpr("p"), arena.addNameExpr("x")),
        },
      ],
    });

    const compiled = compileArenaToDae(arena, {
      isolateImplicitDer: true,
      enablePantelides: true,
      parameterBounds: new Map([["p", new Interval(0.9, 1.1)]]),
      hybridRelaxation: "filippov",
    });
    assert.equal(compiled.ok, true);
    if (!compiled.ok) return;
    assert.equal(compiled.compiled.hybridRelaxationUsed, true);

    const res = await runEnsembleArena(
      arena,
      {
        mode: "reachability",
        setMethod: "zonotope",
        parameters: [{ name: "p", center: 1.0, radius: 0.1 }],
        requirements: [{ variable: "x", direction: "max", limit: 1.2 }],
      },
      { startTime: 0, stopTime: 0.25, step: 0.05 },
    );

    assert.equal(res.verificationStatus?.verdict, "proven");
    assert.equal(res.verificationStatus?.certified, true);
    assert.equal(res.verificationStatus?.method, "filippov-dae");
  });

  it("propagates externalCall contracts soundly and stays inconclusive (never falsely certified) without a contract", async () => {
    const buildExternalArena = () => {
      const arena = new DAEBuilder("ExternalGainModel");
      arena.experiment = { startTime: 0, stopTime: 0.2, interval: 0.05 };
      arena.addVariable("x", VarType.Real, Variability.Continuous, Causality.Local, 1.0);
      const extCall = arena.addCallExpr("c_damping_gain", [arena.addNameExpr("x")]);
      arena.addEquation(
        EqKind.Simple,
        arena.addDerExpr(arena.addNameExpr("x")),
        arena.addUnaryExpr(UnaryOp.Negate, extCall),
      );
      return arena;
    };

    // 1. Without contract: sound evaluation yields TOP -> cannot certify safety (fail-closed inconclusive)
    const noContract = await runEnsembleArena(
      buildExternalArena(),
      {
        mode: "reachability",
        parameters: [{ name: "x", center: 1.0, radius: 0.05 }],
        requirements: [{ variable: "x", direction: "max", limit: 1.2 }],
      },
      { startTime: 0, stopTime: 0.2, step: 0.05 },
    );
    assert.equal(noContract.verificationStatus?.certified, false);
    assert.equal(noContract.verificationStatus?.verdict, "inconclusive");

    // 2. With sound external FFI interval summary (e.g. from C/Fortran analyzer): proves safety
    const withContract = await runEnsembleArena(
      buildExternalArena(),
      {
        mode: "reachability",
        parameters: [{ name: "x", center: 1.0, radius: 0.05 }],
        requirements: [{ variable: "x", direction: "max", limit: 1.2 }],
      },
      {
        startTime: 0,
        stopTime: 0.2,
        step: 0.05,
        externalCall: (name, args) => {
          if (name === "c_damping_gain" && args[0]) {
            return new Interval(args[0].lo * 0.5, args[0].hi * 0.6);
          }
          return null;
        },
      },
    );
    assert.equal(withContract.verificationStatus?.verdict, "proven");
    assert.equal(withContract.verificationStatus?.certified, true);
  });
});
