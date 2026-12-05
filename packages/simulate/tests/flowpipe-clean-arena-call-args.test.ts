// SPDX-License-Identifier: AGPL-3.0-or-later

import { compileArenaToDae } from "@modelscript/formal";
import {
  BinOp,
  Causality,
  DAEBuilder,
  EqKind,
  ExprKind,
  UnaryOp,
  VarType,
  Variability,
  initBltWasm,
} from "@modelscript/runtime";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { UnifiedVerifier } from "../src/verification/unified-verifier.js";

await initBltWasm();

describe("Flowpipe clean-arena cloning & DAE compiler cycle safety", () => {
  it("clones multi-argument Call nodes inside binary parents without creating cycles or stack overflows", async () => {
    const arena = new DAEBuilder("CleanArenaCallTest");
    arena.addVariable("x", VarType.Real, Variability.Continuous, Causality.Local, 0.25);
    const deadVar = arena.addVariable("dead_alias", VarType.Real, Variability.Continuous, Causality.Local, 0);
    arena.removeVariable(deadVar);

    const xName = arena.addNameExpr("x");
    const derX = arena.addDerExpr(arena.addNameExpr("x"));
    const zero = arena.addRealLiteral(0.0);
    const one = arena.addRealLiteral(1.0);
    // Multi-argument call nested inside Unary/Binary parent expressions
    const maxCall = arena.addCallExpr("max", [xName, zero]);
    const negMax = arena.addUnaryExpr(UnaryOp.Negate, maxCall);
    const rhs = arena.addBinaryExpr(BinOp.Add, negMax, one);
    arena.addEquation(EqKind.Simple, derX, rhs);

    const report = await UnifiedVerifier.verify(
      {
        uri: "file:///sandbox/CleanArenaCallTest.mo",
        sourceText:
          "model CleanArenaCallTest Real x(start=0.25); equation der(x) = -max(x, 0.0) + 1.0; end CleanArenaCallTest;",
        arena,
      },
      { all: false, flowpipes: true },
    );

    const fp = report.stages["flowpipes"];
    assert.ok(fp, "Expected flowpipes stage in report");
    assert.ok(
      !String(fp.summary || "").includes("Maximum call stack size exceeded"),
      `Unexpected stack overflow in flowpipes stage: ${fp.summary}`,
    );
  });

  it("handles cyclic or out-of-bounds ExprKind.Call nodes iteratively in compileArenaToDae", () => {
    const arena = new DAEBuilder("CyclicExprSafetyTest");
    arena.addVariable("x", VarType.Real, Variability.Continuous, Causality.Local, 0);
    const xName = arena.addNameExpr("x");
    const derX = arena.addDerExpr(xName);

    // Intentionally construct a self-referential Call expression and parent pointing back to it
    const fnId = arena.interner.intern("atan2");
    const badCallId = arena.exprCount;
    arena.addExpression(ExprKind.Call, fnId, badCallId, 3);
    arena.addEquation(EqKind.Simple, derX, badCallId);

    const compiled = compileArenaToDae(arena, { isolateImplicitDer: true, enablePantelides: true });
    assert.equal(typeof compiled.ok, "boolean");
  });
});
