// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  BinOp,
  Causality,
  DAEBuilder,
  EqKind,
  UnaryOp,
  VarType,
  Variability,
  initBltWasm,
  pantelidesIndexReductionArena,
  performBltTransformationArena,
} from "@modelscript/runtime";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ENSEMBLE_3D_COV_WGSL,
  ENSEMBLE_DENSITY_SPLAT_WGSL,
  ENSEMBLE_STATS_REDUCE_WGSL,
  generateWGSL,
  runEnsembleArena,
  serializeArenaForGPU,
  validateEnsembleWgslSource,
} from "../src/core/index.js";

function buildDampedOscillatorArena(): DAEBuilder {
  const dae = new DAEBuilder();
  dae.addVariable("x", VarType.Real, Variability.Continuous, Causality.Local, 1.0);
  dae.addVariable("v", VarType.Real, Variability.Continuous, Causality.Local, 0.0);
  dae.addVariable("z", VarType.Real, Variability.Continuous, Causality.Local, 0.0);
  const kIdx = dae.addVariable("k", VarType.Real, Variability.Parameter, Causality.Local, 4.0);
  const cIdx = dae.addVariable("c", VarType.Real, Variability.Parameter, Causality.Local, 0.25);
  dae.setVarExpression(kIdx, dae.addRealLiteral(4.0));
  dae.setVarExpression(cIdx, dae.addRealLiteral(0.25));

  // der(x) = v
  const xExpr = dae.addNameExpr("x");
  const vExpr = dae.addNameExpr("v");
  const zExpr = dae.addNameExpr("z");
  dae.addEquation(EqKind.Simple, dae.addDerExpr(xExpr), vExpr);

  // der(v) = -k*x - c*v
  const kx = dae.addBinaryExpr(BinOp.Mul, dae.addNameExpr("k"), xExpr);
  const negKx = dae.addUnaryExpr(UnaryOp.Negate, kx);
  const cv = dae.addBinaryExpr(BinOp.Mul, dae.addNameExpr("c"), vExpr);
  dae.addEquation(EqKind.Simple, dae.addDerExpr(vExpr), dae.addBinaryExpr(BinOp.Sub, negKx, cv));

  // der(z) = 0.5 * x
  dae.addEquation(EqKind.Simple, dae.addDerExpr(zExpr), dae.addBinaryExpr(BinOp.Mul, dae.addRealLiteral(0.5), xExpr));

  return dae;
}

describe("WebGPU & Unified Ensemble Runner", () => {
  it("generates valid batched WGSL and reduction shaders", async () => {
    await initBltWasm();
    const dae = buildDampedOscillatorArena();
    const stateVars = new Set<number>();
    const derivVars = new Set<number>();
    const paramVars = new Set<number>();
    for (let i = 0; i < dae.varCount; i++) {
      if (!dae.isVarRemoved(i)) {
        const v = dae.getVarVariability(i);
        if (v === Variability.Parameter || v === Variability.Constant) paramVars.add(i);
      }
    }
    const pRes = pantelidesIndexReductionArena(dae, stateVars, derivVars, paramVars);
    const blt = performBltTransformationArena(dae, stateVars, pRes.dummyDerivatives, paramVars);
    const buffers = serializeArenaForGPU(dae, blt, stateVars);

    const batchedWgsl = generateWGSL(dae, buffers, { workgroupSize: 64, batched: true });
    assert.ok(batchedWgsl.includes("fn init_batch_params"));
    assert.ok(batchedWgsl.includes("fn evaluate_blocks_batched"));
    assert.ok(batchedWgsl.includes("fn rk4_batch_step"));
    assert.ok(batchedWgsl.includes("batch_param_values"));
    assert.equal(validateEnsembleWgslSource(batchedWgsl).valid, true);

    assert.equal(validateEnsembleWgslSource(ENSEMBLE_STATS_REDUCE_WGSL).valid, true);
    assert.equal(validateEnsembleWgslSource(ENSEMBLE_DENSITY_SPLAT_WGSL).valid, true);
    assert.equal(validateEnsembleWgslSource(ENSEMBLE_3D_COV_WGSL).valid, true);
  });

  it("runs deterministic sweep with shaded min-max hull and 1D 3D ribbon", async () => {
    await initBltWasm();
    const dae = buildDampedOscillatorArena();
    const res = await runEnsembleArena(
      dae,
      {
        mode: "deterministic",
        parameters: [{ name: "k", start: 2.0, end: 8.0, steps: 5 }],
        preferGpu: false,
        trackedFrames3D: [{ id: "bob", bodyName: "Bob", xVar: "x", yVar: "v", zVar: "z" }],
      },
      { startTime: 0, stopTime: 1.0, step: 0.05 },
    );

    assert.equal(res.mode, "deterministic");
    assert.equal(res.numSamples, 5);
    assert.ok(res.t.length >= 20);
    assert.ok(res.bands["x"] && res.bands["x"].length === 1);
    const hull = res.bands["x"][0]!;
    assert.equal(hull.semantics, "envelope");
    for (let i = 0; i < res.t.length; i++) {
      assert.ok(hull.lo[i]! <= res.nominal["x"]![i]! + 1e-9);
      assert.ok(res.nominal["x"]![i]! <= hull.hi[i]! + 1e-9);
    }
    assert.ok(res.sweepResults && res.sweepResults.length === 5);
    assert.ok(res.tubes3D && res.tubes3D.length === 1);
    assert.equal(res.tubes3D[0]!.mode, "ribbon");
    assert.ok(res.tubes3D[0]!.ribbonGrid);
    assert.equal(res.tubes3D[0]!.ribbonGrid!.paramValues.length, 5);
  });

  it("runs Monte Carlo ensemble with quantile bands, density grid, breach detection, and 3D ellipsoid tube", async () => {
    await initBltWasm();
    const dae = buildDampedOscillatorArena();
    const res = await runEnsembleArena(
      dae,
      {
        mode: "monte-carlo",
        sampler: "lhs",
        numSamples: 72,
        seed: 123,
        preferGpu: false,
        parameters: [
          { name: "k", distribution: "uniform", min: 2.0, max: 10.0 },
          { name: "c", distribution: "normal", min: 0.05, max: 0.4, nominal: 0.2, stddev: 0.05 },
        ],
        requirements: [{ variable: "v", direction: "min", limit: -1.5, label: "Min Velocity" }],
        trackedFrames3D: [{ id: "bob", bodyName: "Bob", xVar: "x", yVar: "v", zVar: "z" }],
      },
      { startTime: 0, stopTime: 1.0, step: 0.05 },
    );

    assert.equal(res.mode, "monte-carlo");
    assert.equal(res.numSamples, 72);
    const xBands = res.bands["x"];
    assert.ok(xBands && xBands.length === 2);
    const p5_95 = xBands[0]!;
    const p25_75 = xBands[1]!;
    assert.equal(p5_95.semantics, "quantile");
    assert.equal(p25_75.semantics, "quantile");
    for (let i = 0; i < res.t.length; i++) {
      assert.ok(p5_95.lo[i]! <= p25_75.lo[i]! + 1e-9);
      assert.ok(p25_75.lo[i]! <= res.nominal["x"]![i]! + 1e-9);
      assert.ok(res.nominal["x"]![i]! <= p25_75.hi[i]! + 1e-9);
      assert.ok(p25_75.hi[i]! <= p5_95.hi[i]! + 1e-9);
    }

    assert.ok(res.densityGrids?.["x"]);
    const gridSum = Array.from(res.densityGrids["x"].counts).reduce((a, b) => a + b, 0);
    assert.ok(gridSum > 0);

    assert.ok(res.breaches && res.breaches.length >= 1);
    assert.ok(typeof res.breaches[0]!.worstParams["k"] === "number");

    assert.ok(res.tubes3D && res.tubes3D.length === 1);
    const tube = res.tubes3D[0]!;
    assert.equal(tube.mode, "ellipsoid-tube");
    assert.ok(tube.principalAxes && tube.principalAxes.length === res.t.length * 9);
    assert.ok(tube.innerRadii && tube.innerRadii.length === res.t.length * 3);
    assert.ok(res.ghostPoseSamples && res.ghostPoseSamples.length >= 1);
  });

  it("runs set-based reachability verification with guaranteed flowpipe bands", async () => {
    await initBltWasm();
    const dae = buildDampedOscillatorArena();
    const res = await runEnsembleArena(
      dae,
      {
        mode: "reachability",
        setMethod: "zonotope",
        parameters: [{ name: "k", center: 4.0, radius: 1.0 }],
        requirements: [{ variable: "x", direction: "max", limit: 1.2 }],
        trackedFrames3D: [{ id: "bob", bodyName: "Bob", xVar: "x", yVar: "v", zVar: "z" }],
      },
      { startTime: 0, stopTime: 1.0, step: 0.05 },
    );

    assert.equal(res.mode, "reachability");
    assert.equal(res.numSamples, 1);
    const xBands = res.bands["x"];
    assert.ok(xBands && xBands.length === 2);
    assert.equal(xBands[0]!.semantics, "guaranteed");
    assert.equal(xBands[0]!.hatch, true);
    assert.equal(res.tubes3D?.[0]?.mode, "zonotope-tube");
  });
});
