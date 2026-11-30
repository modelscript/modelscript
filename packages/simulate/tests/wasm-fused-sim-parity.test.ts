// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  BinOp,
  Causality,
  DAEBuilder,
  EqKind,
  getDefaultWasmExports,
  initBltWasm,
  StringInterner,
  UnaryOp,
  Variability,
  VarType,
} from "@modelscript/runtime";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { StlMonitor, type StlFormula } from "../../runtime/src/formal/stl_monitor.js";
import { BC_OP_SOLVE_SYSTEM } from "../src/core/arena-block-compiler.js";
import { ArenaSimulator, simulateArena } from "../src/core/simulate-arena.js";
import { B2BEquivalenceVerifier } from "../src/verification/b2b-verifier.js";

function buildAlgebraicCoupledPlant(): {
  dae: DAEBuilder;
  sim: ArenaSimulator;
  stateStringIds: number[];
  derivStringIds: number[];
  timeId: number;
  valuesByStringId: Float64Array;
} {
  const interner = new StringInterner();
  const dae = new DAEBuilder(interner, "AlgebraicCoupledPlant");

  const xIdx = dae.addVariable("x", VarType.Real, Variability.Continuous, Causality.Output, 1.0);
  const derXIdx = dae.addVariable("der(x)", VarType.Real, Variability.Continuous, Causality.Local, 0.0);
  const aIdx = dae.addVariable("a", VarType.Real, Variability.Continuous, Causality.Local, 1.5);
  const bIdx = dae.addVariable("b", VarType.Real, Variability.Continuous, Causality.Local, 0.5);

  const x = dae.addNameExpr("x");
  const a = dae.addNameExpr("a");
  const b = dae.addNameExpr("b");

  // Coupled nonlinear algebraic system:
  //   a + b = 2 + x
  //   a * a - b = 1 + 0.5 * x
  // At x = 1: a + b = 3, a^2 - b = 1.5 => a^2 + a - 4.5 = 0 => a = (-1 + sqrt(19))/2 ≈ 1.67944947
  const eq0 = dae.addEquation(
    EqKind.Simple,
    dae.addBinaryExpr(BinOp.Add, a, b),
    dae.addBinaryExpr(BinOp.Add, dae.addRealLiteral(2.0), x),
  );
  const eq1 = dae.addEquation(
    EqKind.Simple,
    dae.addBinaryExpr(BinOp.Sub, dae.addBinaryExpr(BinOp.Mul, a, a), b),
    dae.addBinaryExpr(BinOp.Add, dae.addRealLiteral(1.0), dae.addBinaryExpr(BinOp.Mul, dae.addRealLiteral(0.5), x)),
  );
  // der(x) = -a * x
  const eq2 = dae.addEquation(
    EqKind.Simple,
    dae.addDerExpr(x),
    dae.addUnaryExpr(UnaryOp.Negate, dae.addBinaryExpr(BinOp.Mul, a, x)),
  );

  const sim = new ArenaSimulator(dae);
  sim.prepare();
  // Ensure coupled system block is present (or construct explicit system block if BLT tore it)
  if (!sim.executionBlocks.some((blk) => blk.type === "system")) {
    sim.executionBlocks = [
      { type: "system", vars: [aIdx, bIdx], eqIdxs: [eq0, eq1] },
      { type: "single", varIdx: derXIdx, eqIdx: eq2, exprId: dae.getEqRhs(eq2) },
    ];
    sim._cachedFlatBytecode = null;
  }

  const valuesByStringId = new Float64Array(interner.size + 128);
  const xNameId = dae.getVarNameId(xIdx);
  const derXNameId = dae.getVarNameId(derXIdx);
  const aNameId = dae.getVarNameId(aIdx);
  const bNameId = dae.getVarNameId(bIdx);
  const timeId = interner.intern("time");
  valuesByStringId[xNameId] = 1.0;
  valuesByStringId[aNameId] = 1.5;
  valuesByStringId[bNameId] = 0.5;
  valuesByStringId[timeId] = 0.0;

  return {
    dae,
    sim,
    stateStringIds: [xNameId],
    derivStringIds: [derXNameId],
    timeId,
    valuesByStringId,
  };
}

function buildStiffLinearPlant(): DAEBuilder {
  const interner = new StringInterner();
  const dae = new DAEBuilder(interner, "StiffLinearPlant");

  dae.addVariable("x1", VarType.Real, Variability.Continuous, Causality.Output, 1.0);
  dae.addVariable("x2", VarType.Real, Variability.Continuous, Causality.Output, 0.0);
  dae.addVariable("der(x1)", VarType.Real, Variability.Continuous, Causality.Local, 0.0);
  dae.addVariable("der(x2)", VarType.Real, Variability.Continuous, Causality.Local, 0.0);

  const x1 = dae.addNameExpr("x1");
  const x2 = dae.addNameExpr("x2");

  // der(x1) = -200 * x1 + 50 * x2
  dae.addEquation(
    EqKind.Simple,
    dae.addDerExpr(x1),
    dae.addBinaryExpr(
      BinOp.Add,
      dae.addBinaryExpr(BinOp.Mul, dae.addRealLiteral(-200.0), x1),
      dae.addBinaryExpr(BinOp.Mul, dae.addRealLiteral(50.0), x2),
    ),
  );
  // der(x2) = 20 * x1 - 2 * x2
  dae.addEquation(
    EqKind.Simple,
    dae.addDerExpr(x2),
    dae.addBinaryExpr(
      BinOp.Sub,
      dae.addBinaryExpr(BinOp.Mul, dae.addRealLiteral(20.0), x1),
      dae.addBinaryExpr(BinOp.Mul, dae.addRealLiteral(2.0), x2),
    ),
  );

  return dae;
}

describe("Wave 3 WASM Fused Simulation, STL RPN, and B2B Metrics Parity", () => {
  it("should execute inline BC_OP_SOLVE_SYSTEM algebraic blocks inside WASM simulation loop with TS parity", async () => {
    await initBltWasm();
    const { dae, sim, stateStringIds, derivStringIds, timeId, valuesByStringId } = buildAlgebraicCoupledPlant();

    assert.strictEqual(sim.canRunWasmSimulationLoop(), true, "Coupled algebraic system must be WASM-eligible");
    const flatBc = sim.prepareFlatBytecode();
    assert.ok(flatBc !== null && flatBc.hasSystemBlocks && flatBc.wasmSystemEligible);
    assert.ok(Array.from(flatBc.bytecode).includes(BC_OP_SOLVE_SYSTEM), "Flat bytecode must emit BC_OP_SOLVE_SYSTEM");

    const wasmTsit5 = sim.runWasmSimulationLoop(
      50,
      0.02,
      new Float64Array(valuesByStringId),
      stateStringIds,
      derivStringIds,
      timeId,
      {
        solver: "tsit5",
        atol: 1e-8,
        rtol: 1e-8,
      },
    );
    const wasmBdf = sim.runWasmSimulationLoop(
      50,
      0.02,
      new Float64Array(valuesByStringId),
      stateStringIds,
      derivStringIds,
      timeId,
      {
        solver: "bdf",
        atol: 1e-8,
        rtol: 1e-8,
      },
    );
    const wasmRadau = sim.runWasmSimulationLoop(
      50,
      0.02,
      new Float64Array(valuesByStringId),
      stateStringIds,
      derivStringIds,
      timeId,
      {
        solver: "radau5",
        atol: 1e-8,
        rtol: 1e-8,
      },
    );

    // Compare against pure-TS Rodas5P solver starting from identical initial state
    const tsRef = sim.simulate(50, 0.02, new Float64Array(valuesByStringId), stateStringIds, derivStringIds, {
      solver: "rodas5p",
      atol: 1e-9,
      rtol: 1e-9,
    });

    const xEndRef = tsRef.y[tsRef.y.length - 1]![0]!;
    const xEndTsit5 = wasmTsit5.y[wasmTsit5.y.length - 1]![0]!;
    const xEndBdf = wasmBdf.y[wasmBdf.y.length - 1]![0]!;
    const xEndRadau = wasmRadau.y[wasmRadau.y.length - 1]![0]!;

    assert.ok(Math.abs(xEndTsit5 - xEndRef) < 1e-6, `Tsit5 BC_OP_SOLVE_SYSTEM mismatch: ${xEndTsit5} vs ${xEndRef}`);
    assert.ok(Math.abs(xEndBdf - xEndRef) < 5e-5, `BDF BC_OP_SOLVE_SYSTEM mismatch: ${xEndBdf} vs ${xEndRef}`);
    assert.ok(Math.abs(xEndRadau - xEndRef) < 1e-6, `Radau5 BC_OP_SOLVE_SYSTEM mismatch: ${xEndRadau} vs ${xEndRef}`);

    // Verify ineligible system block (Boolean unknown) gracefully falls back
    const boolDae = new DAEBuilder();
    const bVar = boolDae.addVariable("flag", VarType.Boolean, Variability.Discrete);
    const xVar = boolDae.addVariable("x", VarType.Real, Variability.Continuous, Causality.Local, 1.0);
    const bEq = boolDae.addEquation(EqKind.Simple, boolDae.addNameExpr("flag"), boolDae.addBoolLiteral(true));
    const boolSim = new ArenaSimulator(boolDae);
    boolSim.executionBlocks = [{ type: "system", vars: [bVar], eqIdxs: [bEq] }];
    void xVar;
    assert.strictEqual(
      boolSim.canRunWasmSimulationLoop(),
      false,
      "Boolean system block must not use WASM continuous Newton",
    );
  });

  it("should route stiff BDF and Radau5 solvers through sim_runBytecodeSimulationLoop with TS parity", async () => {
    await initBltWasm();

    const daeWasmBdf = buildStiffLinearPlant();
    const daeWasmRadau = buildStiffLinearPlant();
    const daeRef = buildStiffLinearPlant();

    const resBdf = simulateArena(daeWasmBdf, {
      startTime: 0.0,
      stopTime: 0.5,
      step: 0.01,
      solver: "bdf",
      atol: 1e-8,
      rtol: 1e-8,
    });
    const resRadau5 = simulateArena(daeWasmRadau, {
      startTime: 0.0,
      stopTime: 0.5,
      step: 0.01,
      solver: "radau5",
      atol: 1e-8,
      rtol: 1e-8,
    });
    // Rodas5P runs on the TS adaptive path as high-accuracy reference
    const resRef = simulateArena(daeRef, {
      startTime: 0.0,
      stopTime: 0.5,
      step: 0.01,
      solver: "rodas5p",
      atol: 1e-10,
      rtol: 1e-10,
    });

    assert.strictEqual(resBdf.t.length, 51);
    assert.strictEqual(resRadau5.t.length, 51);

    let maxErrBdf = 0;
    let maxErrRadau = 0;
    for (let i = 0; i < resRef.t.length; i++) {
      for (let c = 0; c < 2; c++) {
        maxErrBdf = Math.max(maxErrBdf, Math.abs(resBdf.y[i]![c]! - resRef.y[i]![c]!));
        maxErrRadau = Math.max(maxErrRadau, Math.abs(resRadau5.y[i]![c]! - resRef.y[i]![c]!));
      }
    }

    assert.ok(maxErrBdf < 2e-4, `WASM BDF max error too large: ${maxErrBdf}`);
    assert.ok(maxErrRadau < 1e-5, `WASM Radau5 max error too large: ${maxErrRadau}`);
  });

  it("should match TS StlMonitor across nested STL RPN trees via stl_eval_rpn_tree", async () => {
    await initBltWasm();
    const wasm = getDefaultWasmExports();
    assert.ok(wasm && typeof (wasm as Record<string, unknown>)["stl_eval_rpn_tree"] === "function");

    const N = 401;
    const time = new Float64Array(N);
    const x = new Float64Array(N);
    const v = new Float64Array(N);
    for (let i = 0; i < N; i++) {
      const t = i * 0.01;
      time[i] = t;
      x[i] = 1.0 - Math.exp(-3.0 * t) * Math.cos(6.0 * t);
      v[i] = Math.exp(-3.0 * t) * (3.0 * Math.cos(6.0 * t) + 6.0 * Math.sin(6.0 * t));
    }
    const trace = { time, signals: { x, v } };

    const formulas: StlFormula[] = [
      StlMonitor.and(
        StlMonitor.always([0.0, 2.0], StlMonitor.predicate("x", "<=", 1.25)),
        StlMonitor.eventually([0.0, 1.5], StlMonitor.predicate("x", ">=", 0.95)),
      ),
      StlMonitor.implies(
        StlMonitor.predicate("x", ">=", 0.5),
        StlMonitor.always([0.0, 0.5], StlMonitor.not(StlMonitor.predicate("v", ">=", 6.5))),
      ),
      {
        kind: "until",
        interval: [0.0, 1.0],
        left: StlMonitor.predicate("v", ">=", -5.0),
        right: StlMonitor.predicate("x", ">=", 0.9),
      },
      StlMonitor.or(
        StlMonitor.predicate("x", "<=", 0.4),
        StlMonitor.always([0.5, 2.0], StlMonitor.predicate("x", ">=", 0.7)),
      ),
    ];

    for (const f of formulas) {
      const rpn = StlMonitor.serializeToRpn(f);
      assert.ok(rpn !== null, "Formula must serialize to RPN");

      const wasmRes = StlMonitor.evaluateWasmRpn(f, trace);
      assert.ok(wasmRes !== null, "WASM RPN evaluation must succeed");

      const tsRes = StlMonitor.evaluate(f, trace, { wasmExports: null });
      assert.ok(
        Math.abs(wasmRes.robustness - tsRes.robustness) < 1e-12,
        `rho0 mismatch: ${wasmRes.robustness} vs ${tsRes.robustness}`,
      );
      assert.ok(
        Math.abs(wasmRes.worstRobustness - tsRes.worstRobustness) < 1e-12,
        `minRho mismatch: ${wasmRes.worstRobustness} vs ${tsRes.worstRobustness}`,
      );
      assert.strictEqual(wasmRes.isSatisfied, tsRes.isSatisfied);
      assert.ok(
        Math.abs(wasmRes.timeOfWorstViolation - (tsRes.timeOfWorstViolation ?? 0)) < 1e-12,
        `worstTime mismatch`,
      );
    }

    // Strict inequality exact boundary must preserve TS -Number.MIN_VALUE falsification semantics
    const boundaryTrace = {
      time: new Float64Array([0, 1, 2]),
      signals: { x: new Float64Array([5, 6, 7]) },
    };
    const strictSummary = StlMonitor.evaluateSummary(StlMonitor.predicate("x", ">", 5), boundaryTrace);
    assert.strictEqual(strictSummary.isSatisfied, false);
  });

  it("should match TS fallback in B2BEquivalenceVerifier.compareTrajectories via sim_scoreB2BMetrics", async () => {
    await initBltWasm();

    const milTimes: number[] = [];
    const milY: number[][] = [];
    for (let i = 0; i <= 200; i++) {
      const t = i * 0.01;
      milTimes.push(t);
      milY.push([Math.sin(2 * t), Math.cos(2 * t)]);
    }

    const silTimes: number[] = [];
    const silX: number[] = [];
    const silV: number[] = [];
    for (let i = 0; i <= 400; i++) {
      const t = i * 0.005;
      silTimes.push(t);
      silX.push(Math.sin(2 * t) + 1e-4 * Math.sin(10 * t));
      silV.push(Math.cos(2 * t) - 2e-4 * t);
    }

    const mil = { t: milTimes, states: ["pos", "vel"], y: milY };
    const sil = {
      times: silTimes,
      columns: new Map<string, number[]>([
        ["vel", silV],
        ["pos", silX],
      ]),
    };

    const wasmPass = B2BEquivalenceVerifier.compareTrajectories(mil, sil, {
      absTol: 1e-3,
      relTol: 1e-3,
      cSourceHash: "test",
      compilerUsed: "test",
      modelId: "test",
      dt: 0.005,
    });
    const tsPass = B2BEquivalenceVerifier.compareTrajectories(mil, sil, {
      absTol: 1e-3,
      relTol: 1e-3,
      cSourceHash: "test",
      compilerUsed: "test",
      modelId: "test",
      dt: 0.005,
      disableWasm: true,
    });

    assert.strictEqual(wasmPass.passed, tsPass.passed);
    assert.ok(Math.abs((wasmPass.rmse ?? 0) - (tsPass.rmse ?? 0)) < 1e-12);
    assert.ok(Math.abs((wasmPass.nmse ?? 0) - (tsPass.nmse ?? 0)) < 1e-12);
    assert.ok(Math.abs((wasmPass.maxRelError ?? 0) - (tsPass.maxRelError ?? 0)) < 1e-12);
    assert.ok(Math.abs(wasmPass.maxError - tsPass.maxError) < 1e-12);
    assert.ok(Math.abs(wasmPass.maxErrorTime - tsPass.maxErrorTime) < 1e-12);
    assert.strictEqual(wasmPass.maxErrorVariable, tsPass.maxErrorVariable);

    // Strict tolerance should detect identical discrepancies
    const wasmFail = B2BEquivalenceVerifier.compareTrajectories(mil, sil, {
      absTol: 5e-5,
      relTol: 0,
      cSourceHash: "test",
      compilerUsed: "test",
      modelId: "test",
      dt: 0.005,
    });
    const tsFail = B2BEquivalenceVerifier.compareTrajectories(mil, sil, {
      absTol: 5e-5,
      relTol: 0,
      cSourceHash: "test",
      compilerUsed: "test",
      modelId: "test",
      dt: 0.005,
      disableWasm: true,
    });

    assert.strictEqual(wasmFail.passed, false);
    assert.strictEqual(wasmFail.discrepancies.length, tsFail.discrepancies.length);
    assert.ok(Math.abs((wasmFail.rmse ?? 0) - (tsFail.rmse ?? 0)) < 1e-12);
  });

  it("should match TS simulation + STL + B2B scoring via sim_runBytecodeAndScore", async () => {
    await initBltWasm();

    // First-order step-response plant: der(x) = -5*(x - 1), x(0) = 0.2
    const buildPlant = (kGain: number) => {
      const interner = new StringInterner();
      const dae = new DAEBuilder(interner, "FirstOrderStep");
      const xIdx = dae.addVariable("x", VarType.Real, Variability.Continuous, Causality.Output, 0.2);
      const derXIdx = dae.addVariable("der(x)", VarType.Real, Variability.Continuous, Causality.Local, 0.0);
      dae.addVariable("k", VarType.Real, Variability.Parameter, Causality.Local, kGain);

      const x = dae.addNameExpr("x");
      const k = dae.addNameExpr("k");
      dae.addEquation(
        EqKind.Simple,
        dae.addDerExpr(x),
        dae.addBinaryExpr(BinOp.Mul, k, dae.addBinaryExpr(BinOp.Sub, dae.addRealLiteral(1.0), x)),
      );
      return { dae, interner, xIdx, derXIdx };
    };

    const { dae, interner, xIdx, derXIdx } = buildPlant(5.0);
    const { dae: refDae } = buildPlant(4.8);

    const refRes = simulateArena(refDae, {
      startTime: 0.0,
      stopTime: 2.0,
      step: 0.01,
      solver: "tsit5",
      atol: 1e-8,
      rtol: 1e-8,
      initialStateOverrides: new Map([["x", 0.2]]),
    });

    const sim = new ArenaSimulator(dae);
    sim.prepare();
    const xNameId = dae.getVarNameId(xIdx);
    const derXNameId = dae.getVarNameId(derXIdx);
    const kNameId = dae.getVarNameId(dae.lookupVariable("k"));
    const timeId = interner.intern("time");

    const env = new Float64Array(interner.size + 128);
    env[xNameId] = 0.2;
    env[kNameId] = 5.0;
    env[timeId] = 0.0;

    const formula = StlMonitor.and(
      StlMonitor.always([0.0, 2.0], StlMonitor.predicate("x", "<=", 1.05)),
      StlMonitor.eventually([0.0, 1.0], StlMonitor.predicate("x", ">=", 0.95)),
    );
    const rpn = StlMonitor.serializeToRpn(formula, ["x"], 2.0)!;
    assert.ok(rpn !== null);

    const fused = sim.runWasmSimulationAndScore(200, 0.01, new Float64Array(env), [xNameId], [derXNameId], timeId, {
      solver: "tsit5",
      atol: 1e-8,
      rtol: 1e-8,
      returnTrajectory: true,
      stlOps: rpn.ops,
      stlConsts: rpn.consts,
      refTime: refRes.t,
      refTrajRows: refRes.y,
      refOuts: 1,
      b2bAbsTol: 1e-2,
      b2bRelTol: 1e-3,
      stepSigIdx: 0,
      hasTarget: true,
      targetVal: 1.0,
      settlingBand: 0.02,
      energySigIdx: -1,
      maxEnergyGrowthRatio: 30.0,
    });

    // Compare against TS simulateArena + StlMonitor + B2BEquivalenceVerifier
    const tsSim = simulateArena(buildPlant(5.0).dae, {
      startTime: 0.0,
      stopTime: 2.0,
      step: 0.01,
      solver: "tsit5",
      atol: 1e-8,
      rtol: 1e-8,
      initialStateOverrides: new Map([["x", 0.2]]),
    });

    const tsStl = StlMonitor.evaluate(
      formula,
      {
        time: Float64Array.from(tsSim.t),
        signals: { x: Float64Array.from(tsSim.y.map((r) => r[0]!)) },
      },
      { wasmExports: null },
    );
    const tsB2b = B2BEquivalenceVerifier.compareTrajectories(
      { t: refRes.t, states: ["x"], y: refRes.y },
      { times: tsSim.t, columns: new Map([["x", tsSim.y.map((r) => r[0]!)]]) },
      { absTol: 1e-2, relTol: 1e-3, cSourceHash: "", compilerUsed: "", modelId: "", dt: 0.01, disableWasm: true },
    );

    assert.strictEqual(fused.summary.numStepsRecorded, 201);
    assert.ok(fused.t && fused.y && fused.t.length === 201);
    assert.ok(
      Math.abs(fused.summary.stlRho0 - tsStl.robustness) < 1e-7,
      `STL rho0: ${fused.summary.stlRho0} vs ${tsStl.robustness}`,
    );
    assert.ok(
      Math.abs(fused.summary.stlMinRho - tsStl.worstRobustness) < 1e-7,
      `STL minRho: ${fused.summary.stlMinRho} vs ${tsStl.worstRobustness}`,
    );
    assert.ok(
      Math.abs(fused.summary.b2bRmse - (tsB2b.rmse ?? 0)) < 1e-7,
      `B2B RMSE: ${fused.summary.b2bRmse} vs ${tsB2b.rmse}`,
    );
    assert.ok(
      Math.abs(fused.summary.b2bNmse - (tsB2b.nmse ?? 0)) < 1e-7,
      `B2B NMSE: ${fused.summary.b2bNmse} vs ${tsB2b.nmse}`,
    );
    assert.ok(
      Math.abs(fused.summary.b2bMaxAbsErr - tsB2b.maxError) < 1e-7,
      `B2B maxAbs: ${fused.summary.b2bMaxAbsErr} vs ${tsB2b.maxError}`,
    );
    assert.strictEqual(fused.summary.b2bDiscrepancies, tsB2b.discrepancies.length);
    // Analytical step response for 0.2 + 0.8*(1 - exp(-5t)):
    // t_rise = (ln(0.9) - ln(0.1))/(-5) ≈ 0.4394s, t_settle (2%) = -ln(0.02/0.8)/5 ≈ 0.7378s (next sample 0.74s)
    assert.ok(
      Math.abs(fused.summary.stepRiseTime - 0.4394) < 0.02,
      `Unexpected riseTime: ${fused.summary.stepRiseTime}`,
    );
    assert.ok(
      Math.abs(fused.summary.stepSettlingTime - 0.74) < 0.02,
      `Unexpected settlingTime: ${fused.summary.stepSettlingTime}`,
    );
    assert.strictEqual(fused.summary.passivitySatisfied, true);
  });

  it("should serialize StringId ZCF indicators into eventDescPtr and match TS zero-crossing & trajectory parity", async () => {
    await initBltWasm();

    // 1. Saturated PI control plant with two IfElse relational ZCF indicators (u_raw > 2.0, u_raw < -2.0)
    const buildSaturatedPiPlant = () => {
      const interner = new StringInterner();
      const dae = new DAEBuilder(interner, "SaturatedPiZcf");

      dae.addVariable("x", VarType.Real, Variability.Continuous, Causality.Output, 0.0);
      dae.addVariable("v", VarType.Real, Variability.Continuous, Causality.Local, 0.0);
      dae.addVariable("ei", VarType.Real, Variability.Continuous, Causality.Local, 0.0);
      dae.addVariable("der(x)", VarType.Real, Variability.Continuous, Causality.Local, 0.0);
      dae.addVariable("der(v)", VarType.Real, Variability.Continuous, Causality.Local, 0.0);
      dae.addVariable("der(ei)", VarType.Real, Variability.Continuous, Causality.Local, 0.0);
      dae.addVariable("u_raw", VarType.Real, Variability.Continuous, Causality.Local, 0.0);
      dae.addVariable("u", VarType.Real, Variability.Continuous, Causality.Local, 0.0);
      dae.addVariable("kp", VarType.Real, Variability.Parameter, Causality.Local, 2.5);
      dae.addVariable("ki", VarType.Real, Variability.Parameter, Causality.Local, 1.8);
      dae.addVariable("ref", VarType.Real, Variability.Parameter, Causality.Local, 1.0);

      const x = dae.addNameExpr("x");
      const v = dae.addNameExpr("v");
      const ei = dae.addNameExpr("ei");
      const uRaw = dae.addNameExpr("u_raw");
      const u = dae.addNameExpr("u");
      const kp = dae.addNameExpr("kp");
      const ki = dae.addNameExpr("ki");
      const ref = dae.addNameExpr("ref");

      const err = dae.addBinaryExpr(BinOp.Sub, ref, x);
      dae.addEquation(
        EqKind.Simple,
        uRaw,
        dae.addBinaryExpr(BinOp.Add, dae.addBinaryExpr(BinOp.Mul, kp, err), dae.addBinaryExpr(BinOp.Mul, ki, ei)),
      );
      const two = dae.addRealLiteral(2.0);
      const negTwo = dae.addRealLiteral(-2.0);
      const gtTwo = dae.addBinaryExpr(BinOp.Gt, uRaw, two);
      const ltNegTwo = dae.addBinaryExpr(BinOp.Lt, uRaw, negTwo);
      dae.addEquation(EqKind.Simple, u, dae.addIfElseExpr(gtTwo, two, dae.addIfElseExpr(ltNegTwo, negTwo, uRaw)));
      dae.addEquation(EqKind.Simple, dae.addDerExpr(x), v);
      dae.addEquation(
        EqKind.Simple,
        dae.addDerExpr(v),
        dae.addBinaryExpr(
          BinOp.Add,
          dae.addBinaryExpr(
            BinOp.Sub,
            dae.addUnaryExpr(UnaryOp.Negate, dae.addBinaryExpr(BinOp.Mul, dae.addRealLiteral(250.0), v)),
            dae.addBinaryExpr(BinOp.Mul, dae.addRealLiteral(400.0), x),
          ),
          dae.addBinaryExpr(BinOp.Mul, dae.addRealLiteral(400.0), u),
        ),
      );
      dae.addEquation(EqKind.Simple, dae.addDerExpr(ei), err);
      return { dae, interner };
    };

    const { dae: wasmDae, interner } = buildSaturatedPiPlant();
    const sim = new ArenaSimulator(wasmDae);
    sim.prepare();

    assert.strictEqual(sim.eventIndicators.length, 2, "Expected 2 IfElse relational event indicators");
    assert.strictEqual(sim.whenClauses.length, 0);
    assert.strictEqual(sim.canRunWasmSimulationLoop(), true, "IfElse model without when-clauses must be WASM-eligible");

    const flatBc = sim.prepareFlatBytecode();
    assert.ok(flatBc !== null);
    assert.strictEqual(flatBc.wasmEventEligible, true);
    assert.strictEqual(flatBc.zcfDescriptors?.length, 2);
    assert.strictEqual(flatBc.zcfDescriptors?.[0]?.kind, 1);
    assert.strictEqual(flatBc.zcfDescriptors?.[0]?.direction, 1);
    assert.strictEqual(flatBc.zcfDescriptors?.[1]?.kind, 1);
    assert.strictEqual(flatBc.zcfDescriptors?.[1]?.direction, -1);

    const xId = interner.intern("x");
    const vId = interner.intern("v");
    const eiId = interner.intern("ei");
    const derXId = interner.intern("der(x)");
    const derVId = interner.intern("der(v)");
    const derEiId = interner.intern("der(ei)");
    const timeId = interner.intern("time");
    const stateIds = [xId, vId, eiId];
    const derivIds = [derXId, derVId, derEiId];

    const env = new Float64Array(interner.size + 128);
    env[interner.intern("kp")] = 2.5;
    env[interner.intern("ki")] = 1.8;
    env[interner.intern("ref")] = 1.0;
    env[timeId] = 0.0;

    const wasmLoopRes = sim.runWasmSimulationLoop(400, 0.005, new Float64Array(env), stateIds, derivIds, timeId, {
      solver: "tsit5",
      atol: 1e-6,
      rtol: 1e-5,
    });
    assert.strictEqual(wasmLoopRes.t.length, 401);

    // Compare trajectory against pure-TS Rodas5P reference (always uses TS adaptive loop + event root-finder)
    const { dae: refDae } = buildSaturatedPiPlant();
    const tsRef = simulateArena(refDae, {
      startTime: 0.0,
      stopTime: 2.0,
      step: 0.005,
      solver: "rodas5p",
      atol: 1e-8,
      rtol: 1e-7,
    });
    let maxErr = 0;
    for (let i = 0; i < tsRef.t.length; i++) {
      maxErr = Math.max(maxErr, Math.abs((wasmLoopRes.y[i]?.[0] ?? 0) - (tsRef.y[i]?.[0] ?? 0)));
    }
    assert.ok(maxErr < 2e-4, `WASM IfElse eventDescPtr trajectory mismatch vs TS Rodas5P: ${maxErr}`);

    // 2. Direction-aware zero-crossing timestamp verification (rising & falling threshold crossings)
    //    der(y) = cos(2*t), y(0) = 0 => y(t) = 0.5 * sin(2*t).
    //    Indicator: y > 0.25 => crossings at sin(2*t) = 0.5:
    //      rising:  2*t = pi/6 => t = pi/12 ≈ 0.261799s
    //      falling: 2*t = 5*pi/6 => t = 5*pi/12 ≈ 1.308997s
    const oscInterner = new StringInterner();
    const oscDae = new DAEBuilder(oscInterner, "OscillatorZcf");
    oscDae.addVariable("y", VarType.Real, Variability.Continuous, Causality.Output, 0.0);
    oscDae.addVariable("der(y)", VarType.Real, Variability.Continuous, Causality.Local, 0.0);
    oscDae.addVariable("flag", VarType.Real, Variability.Continuous, Causality.Local, 0.0);
    const yExpr = oscDae.addNameExpr("y");
    const tExpr = oscDae.addNameExpr("time");
    oscDae.addEquation(
      EqKind.Simple,
      oscDae.addDerExpr(yExpr),
      oscDae.addCallExpr("cos", [oscDae.addBinaryExpr(BinOp.Mul, oscDae.addRealLiteral(2.0), tExpr)]),
    );
    oscDae.addEquation(
      EqKind.Simple,
      oscDae.addNameExpr("flag"),
      oscDae.addIfElseExpr(
        oscDae.addBinaryExpr(BinOp.Gt, yExpr, oscDae.addRealLiteral(0.25)),
        oscDae.addRealLiteral(1.0),
        oscDae.addRealLiteral(0.0),
      ),
    );

    const oscSim = new ArenaSimulator(oscDae);
    oscSim.prepare();
    assert.strictEqual(oscSim.canRunWasmSimulationLoop(), true);
    const oscTimeId = oscInterner.intern("time");
    const oscEnv = new Float64Array(oscInterner.size + 128);
    oscEnv[oscTimeId] = 0.0;
    const oscWasm = oscSim.runWasmSimulationLoop(
      150,
      0.01,
      oscEnv,
      [oscInterner.intern("y")],
      [oscInterner.intern("der(y)")],
      oscTimeId,
      { solver: "tsit5", atol: 1e-8, rtol: 1e-8 },
    );

    assert.ok(oscWasm.eventLog && oscWasm.eventLog.length >= 1, "Expected rising zero-crossing event logged");
    const tRisingExpected = Math.PI / 12;
    assert.ok(
      Math.abs(oscWasm.eventLog[0]!.t - tRisingExpected) < 5e-3,
      `Expected rising crossing near ${tRisingExpected.toFixed(5)}s, got ${oscWasm.eventLog[0]!.t}`,
    );
    assert.strictEqual(oscWasm.eventLog.length, 1, "Direction=1 ZCF must log only rising edge in [0, 1.5]s");

    // Verify fused sim_runBytecodeAndScore with eventDescPtr matches TS STL + B2B
    const stlFormula = StlMonitor.and(
      StlMonitor.always([0.0, 2.0], StlMonitor.predicate("x", "<=", 1.25)),
      StlMonitor.eventually([0.0, 1.5], StlMonitor.predicate("x", ">=", 0.95)),
    );
    const rpn = StlMonitor.serializeToRpn(stlFormula, ["x"], 2.0)!;
    const fused = sim.runWasmSimulationAndScore(400, 0.005, new Float64Array(env), stateIds, derivIds, timeId, {
      solver: "tsit5",
      atol: 1e-6,
      rtol: 1e-5,
      returnTrajectory: true,
      stlOps: rpn.ops,
      stlConsts: rpn.consts,
      refTime: tsRef.t,
      refTrajRows: tsRef.y,
      refOuts: 3,
      b2bAbsTol: 1e-3,
      b2bRelTol: 1e-3,
    });
    const tsStl = StlMonitor.evaluate(
      stlFormula,
      {
        time: Float64Array.from(tsRef.t),
        signals: { x: Float64Array.from(tsRef.y.map((r) => r[0]!)) },
      },
      { wasmExports: null },
    );
    assert.ok(
      Math.abs(fused.summary.stlRho0 - tsStl.robustness) < 1e-3,
      `Fused IfElse STL rho0 mismatch: ${fused.summary.stlRho0} vs ${tsStl.robustness}`,
    );

    // 3. Complex when-clause model must preserve automatic TS fallback
    const whenInterner = new StringInterner();
    const whenDae = new DAEBuilder(whenInterner, "WhenFallbackCheck");
    whenDae.addVariable("h", VarType.Real, Variability.Continuous, Causality.Output, 1.0);
    whenDae.addVariable("v", VarType.Real, Variability.Continuous, Causality.Local, 0.0);
    whenDae.addVariable("der(h)", VarType.Real, Variability.Continuous, Causality.Local, 0.0);
    whenDae.addVariable("der(v)", VarType.Real, Variability.Continuous, Causality.Local, 0.0);
    const hExpr = whenDae.addNameExpr("h");
    const vExpr = whenDae.addNameExpr("v");
    whenDae.addEquation(EqKind.Simple, whenDae.addDerExpr(hExpr), vExpr);
    whenDae.addEquation(EqKind.Simple, whenDae.addDerExpr(vExpr), whenDae.addRealLiteral(-9.81));
    const whenIdx = whenDae.addWhenEquation(whenDae.addBinaryExpr(BinOp.Lt, hExpr, whenDae.addRealLiteral(0.0)));
    whenDae.addWhenBodyEquation(
      whenIdx,
      EqKind.FunctionCall,
      whenDae.addCallExpr("reinit", [vExpr, whenDae.addBinaryExpr(BinOp.Mul, whenDae.addRealLiteral(-0.8), vExpr)]),
      -1,
    );

    const whenSim = new ArenaSimulator(whenDae);
    whenSim.prepare();
    assert.strictEqual(
      whenSim.canRunWasmSimulationLoop(),
      false,
      "Model with when-clause reinit must fall back to TS hybrid event loop",
    );
    const whenRes = simulateArena(whenDae, { startTime: 0, stopTime: 1.0, step: 0.02, solver: "tsit5" });
    const minH = Math.min(...whenRes.y.map((r) => r[0]!));
    assert.ok(minH > -0.05, `TS when-clause reinit fallback failed; min(h)=${minH}`);
  });
});
