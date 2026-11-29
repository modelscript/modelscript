// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Phase 0 RLVR Hot-Path Micro-Benchmark Harness.
 *
 * Measures baseline latency & throughput across four engineering RLVR rollout hotpaths:
 *   1. Modelica stiff/hybrid control plant (DAEBuilder + BDF / Tsit5 + STL safety scoring)
 *   2. SPICE switching buck converter (parseSpice + transient .TRAN with diode/switch)
 *   3. Parametric 3D CAD CSG + clearance verification (ManifoldWorker + verifyAssemblyClearance)
 *   4. Legacy JS B2B trajectory alignment & STL/step-response scoring baseline
 */

import {
  BinOp,
  Causality,
  DAEBuilder,
  EqKind,
  StringInterner,
  UnaryOp,
  VarType,
  Variability,
  initBltWasm,
} from "@modelscript/runtime";
import { performance } from "node:perf_hooks";
import { parseSpice } from "../../languages/spice/src/parser/spice-parser.js";
import { solveTran } from "../../languages/spice/src/solvers/tran.js";
import {
  ManifoldWorker,
  assembly,
  box,
  computeMeshVolumeAndArea,
  cylinder,
  part,
  subtract,
  translate,
  verifyAssemblyClearance,
} from "../../packages/cad/src/index.js";
import { simulateArena } from "../../packages/simulate/src/core/simulate-arena.js";
import { OnlineSTLMonitor, STL } from "../../packages/simulate/src/core/stl_monitor.js";

interface BenchmarkStats {
  name: string;
  iterations: number;
  meanMs: number;
  minMs: number;
  maxMs: number;
  opsPerSec: number;
  details: string;
}

function measureSync<T>(
  name: string,
  warmup: number,
  iterations: number,
  fn: (iter: number) => T,
  summarize: (res: T) => string,
): BenchmarkStats {
  for (let i = 0; i < warmup; i++) {
    fn(i);
  }
  const times: number[] = [];
  let lastRes!: T;
  for (let i = 0; i < iterations; i++) {
    const t0 = performance.now();
    lastRes = fn(i);
    times.push(performance.now() - t0);
  }
  const sum = times.reduce((a, b) => a + b, 0);
  const meanMs = sum / iterations;
  const minMs = Math.min(...times);
  const maxMs = Math.max(...times);
  return {
    name,
    iterations,
    meanMs,
    minMs,
    maxMs,
    opsPerSec: meanMs > 0 ? 1000 / meanMs : Infinity,
    details: summarize(lastRes),
  };
}

/**
 * Builds a stiff/hybrid closed-loop second-order plant with saturated PI controller:
 *   der(x)  = v
 *   der(v)  = -250 * v - 400 * x + 400 * u
 *   der(ei) = ref - x
 *   u_raw   = kp * (ref - x) + ki * ei
 *   u       = if u_raw > 2.0 then 2.0 else (if u_raw < -2.0 then -2.0 else u_raw)
 */
function buildStiffHybridControlPlant(kp: number, ki: number, refVal: number): DAEBuilder {
  const interner = new StringInterner();
  const dae = new DAEBuilder(interner, "StiffHybridControlPlant");

  dae.addVariable("x", VarType.Real, Variability.Continuous, Causality.Output, 0.0);
  dae.addVariable("v", VarType.Real, Variability.Continuous, Causality.Local, 0.0);
  dae.addVariable("ei", VarType.Real, Variability.Continuous, Causality.Local, 0.0);
  dae.addVariable("der(x)", VarType.Real, Variability.Continuous, Causality.Local, 0.0);
  dae.addVariable("der(v)", VarType.Real, Variability.Continuous, Causality.Local, 0.0);
  dae.addVariable("der(ei)", VarType.Real, Variability.Continuous, Causality.Local, 0.0);
  dae.addVariable("u_raw", VarType.Real, Variability.Continuous, Causality.Local, 0.0);
  dae.addVariable("u", VarType.Real, Variability.Continuous, Causality.Local, 0.0);

  dae.addVariable("kp", VarType.Real, Variability.Parameter, Causality.Local, kp);
  dae.addVariable("ki", VarType.Real, Variability.Parameter, Causality.Local, ki);
  dae.addVariable("ref", VarType.Real, Variability.Parameter, Causality.Local, refVal);

  const x = dae.addNameExpr("x");
  const v = dae.addNameExpr("v");
  const ei = dae.addNameExpr("ei");
  const uRaw = dae.addNameExpr("u_raw");
  const u = dae.addNameExpr("u");
  const kpE = dae.addNameExpr("kp");
  const kiE = dae.addNameExpr("ki");
  const refE = dae.addNameExpr("ref");

  const err = dae.addBinaryExpr(BinOp.Sub, refE, x);
  const prop = dae.addBinaryExpr(BinOp.Mul, kpE, err);
  const integ = dae.addBinaryExpr(BinOp.Mul, kiE, ei);
  const sumCtrl = dae.addBinaryExpr(BinOp.Add, prop, integ);
  dae.addEquation(EqKind.Simple, uRaw, sumCtrl);

  // Hybrid actuator saturation
  const two = dae.addRealLiteral(2.0);
  const negTwo = dae.addRealLiteral(-2.0);
  const gtTwo = dae.addBinaryExpr(BinOp.Gt, uRaw, two);
  const ltNegTwo = dae.addBinaryExpr(BinOp.Lt, uRaw, negTwo);
  const lowClamp = dae.addIfElseExpr(ltNegTwo, negTwo, uRaw);
  const fullClamp = dae.addIfElseExpr(gtTwo, two, lowClamp);
  dae.addEquation(EqKind.Simple, u, fullClamp);

  // der(x) = v
  dae.addEquation(EqKind.Simple, dae.addDerExpr(x), v);

  // der(v) = -250*v - 400*x + 400*u
  const c250 = dae.addRealLiteral(250.0);
  const c400 = dae.addRealLiteral(400.0);
  const damp = dae.addUnaryExpr(UnaryOp.Negate, dae.addBinaryExpr(BinOp.Mul, c250, v));
  const spring = dae.addBinaryExpr(BinOp.Mul, c400, x);
  const act = dae.addBinaryExpr(BinOp.Mul, c400, u);
  dae.addEquation(
    EqKind.Simple,
    dae.addDerExpr(v),
    dae.addBinaryExpr(BinOp.Add, dae.addBinaryExpr(BinOp.Sub, damp, spring), act),
  );

  // der(ei) = ref - x
  dae.addEquation(EqKind.Simple, dae.addDerExpr(ei), err);

  return dae;
}

/**
 * Legacy JS B2B trajectory alignment & scoring helper (matching B2BEquivalenceVerifier.compareTrajectories).
 */
function runLegacyJsB2bAndStlScoring(
  times: number[],
  simY: number[][],
  refTimes: number[],
  refY: number[][],
  absTol = 1e-4,
  relTol = 1e-3,
): { rmse: number; nmse: number; maxRelErr: number; discrepancies: number; stlRho: number } {
  const nSamples = times.length;
  const nCols = simY[0]?.length ?? 0;
  let sumSqErr = 0;
  let sumSqRef = 0;
  let maxRelErr = 0;
  let discrepancies = 0;
  let count = 0;

  const interpolateRef = (t: number, col: number): number => {
    if (refTimes.length === 0) return 0;
    if (t <= refTimes[0]!) return refY[0]?.[col] ?? 0;
    const last = refTimes.length - 1;
    if (t >= refTimes[last]!) return refY[last]?.[col] ?? 0;
    let lo = 0;
    let hi = last;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (refTimes[mid]! <= t) lo = mid;
      else hi = mid;
    }
    const t0 = refTimes[lo]!;
    const t1 = refTimes[hi]!;
    const y0 = refY[lo]?.[col] ?? 0;
    const y1 = refY[hi]?.[col] ?? 0;
    const span = t1 - t0;
    return span <= 1e-12 ? y0 : y0 + ((t - t0) / span) * (y1 - y0);
  };

  const formula = STL.and(
    STL.globally(STL.predicate(0, "<=", 1.25, "x <= 1.25"), [0.0, 2.0]),
    STL.eventually(STL.predicate(0, ">=", 0.95, "x >= 0.95"), [0.0, 1.5]),
  );
  const monitor = new OnlineSTLMonitor(formula, { requirementName: "LegacySTL" });

  for (let i = 0; i < nSamples; i++) {
    const t = times[i]!;
    const row = simY[i]!;
    monitor.step(t, row);
    if (t < refTimes[0]! - 1e-9 || t > refTimes[refTimes.length - 1]! + 1e-9) continue;
    for (let c = 0; c < nCols; c++) {
      const simVal = row[c] ?? 0;
      const refVal = interpolateRef(t, c);
      const err = simVal - refVal;
      const absErr = Math.abs(err);
      const relErr = absErr / (Math.abs(refVal) + 1e-9);
      const tol = absTol + relTol * Math.abs(refVal);
      sumSqErr += err * err;
      sumSqRef += refVal * refVal;
      if (relErr > maxRelErr) maxRelErr = relErr;
      if (absErr > tol) discrepancies++;
      count++;
    }
  }

  const stlRes = monitor.finalize();
  return {
    rmse: count > 0 ? Math.sqrt(sumSqErr / count) : 0,
    nmse: count > 0 ? sumSqErr / (sumSqRef + 1e-18) : 0,
    maxRelErr,
    discrepancies,
    stlRho: stlRes.minRobustness,
  };
}

async function main(): Promise<void> {
  await initBltWasm();

  console.log("=== Phase 0 RLVR Hot-Path Micro-Benchmarks ===\n");
  const results: BenchmarkStats[] = [];

  // ── 1a. Modelica Stiff/Hybrid Control Plant (BDF) ──
  const daeTemplateBdf = buildStiffHybridControlPlant(2.5, 1.8, 1.0);
  const modelicaBdf = measureSync(
    "1a. Modelica Stiff/Hybrid Control (BDF, 400 steps)",
    2,
    10,
    (iter) => {
      const dae = buildStiffHybridControlPlant(2.5 + (iter % 3) * 0.1, 1.8, 1.0);
      return simulateArena(dae, {
        startTime: 0.0,
        stopTime: 2.0,
        step: 0.005,
        solver: "bdf",
        atol: 1e-6,
        rtol: 1e-5,
      });
    },
    (res) => {
      const finalX = res.y[res.y.length - 1]?.[0] ?? 0;
      return `samples=${res.t.length}, x_end=${finalX.toFixed(4)}`;
    },
  );
  results.push(modelicaBdf);
  void daeTemplateBdf;

  // ── 1b. Modelica Stiff/Hybrid Control Plant (Tsit5 WASM Bytecode Loop) ──
  const modelicaTsit5 = measureSync(
    "1b. Modelica Control Plant (Tsit5 WASM Bytecode, 400 steps)",
    2,
    15,
    (iter) => {
      const dae = buildStiffHybridControlPlant(2.5 + (iter % 3) * 0.1, 1.8, 1.0);
      return simulateArena(dae, {
        startTime: 0.0,
        stopTime: 2.0,
        step: 0.005,
        solver: "tsit5",
        atol: 1e-6,
        rtol: 1e-5,
      });
    },
    (res) => {
      const finalX = res.y[res.y.length - 1]?.[0] ?? 0;
      return `samples=${res.t.length}, x_end=${finalX.toFixed(4)}`;
    },
  );
  results.push(modelicaTsit5);

  // ── 2. SPICE Switching Buck Converter (.TRAN) ──
  const buckNetlist = (dutyUs: number) => `* Synchronous/Diode Switching Buck Converter (12V -> ~5V)
V_PWM sw_drive 0 PULSE(0 12 0 20n 20n ${dutyUs.toFixed(2)}u 10u)
R_SW sw_drive sw_node 0.2
D_FW 0 sw_node D_BUCK
.MODEL D_BUCK D (IS=1e-12 N=1.0)
L_FILT sw_node n_esr 100u
R_ESR n_esr vout 0.05
C_OUT vout 0 22u
R_LOAD vout 0 5
.TRAN 0.5u 200u UIC
.END`;

  const spiceBuck = measureSync(
    "2. SPICE Switching Buck Converter (.TRAN 0.5u..200u)",
    2,
    10,
    (iter) => {
      const circuit = parseSpice(buckNetlist(4.2 + (iter % 3) * 0.1));
      return solveTran(circuit, { tstep: 0.5e-6, tstop: 200e-6, uic: true });
    },
    (res) => {
      const vout = res.nodeVoltages.get("VOUT") ?? [];
      const vEnd = vout[vout.length - 1] ?? 0;
      return `pts=${res.time.length}, Vout_end=${vEnd.toFixed(3)}V`;
    },
  );
  results.push(spiceBuck);

  // ── 3. Parametric 3D CAD CSG + Clearance Verification ──
  const cadCsgClearance = measureSync(
    "3. Parametric 3D CAD CSG + Clearance Verification",
    2,
    15,
    (iter) => {
      ManifoldWorker.clearMeshCache();
      const offset = 0.05 + (iter % 5) * 0.004;
      const housing = subtract(
        box({ width: 0.24, height: 0.14, depth: 0.12, name: "housing_outer" }),
        translate(cylinder({ radius: 0.032, height: 0.16, segments: 24, name: "bore" }), [0, 0, -0.08]),
      );
      const rotor = translate(cylinder({ radius: 0.025, height: 0.14, segments: 24, name: "rotor" }), [0, -0.16, 0]);
      const heatSink = translate(box({ width: 0.18, height: 0.04, depth: 0.1, name: "heatsink" }), [
        0,
        0.11 + offset,
        0,
      ]);

      const housingMesh = ManifoldWorker.evaluateSolid(housing);
      const { volume, surfaceArea } = computeMeshVolumeAndArea(housingMesh);

      const asm = assembly("ActuatorPack", [part(housing), part(rotor), part(heatSink)]);
      const clearanceReport = verifyAssemblyClearance(asm, 0.01, [
        { partA: housing.name, partB: heatSink.name, minClearance: 0.015 },
      ]);

      return { volume, surfaceArea, triangles: housingMesh.indices.length / 3, clearanceReport };
    },
    (res) =>
      `tris=${res.triangles}, vol=${res.volume.toExponential(3)}, area=${res.surfaceArea.toExponential(3)}, compliant=${res.clearanceReport.isCompliant}`,
  );
  results.push(cadCsgClearance);

  // ── 4. Legacy JS B2B Trajectory Comparison + STL Monitoring Baseline ──
  const refRun = simulateArena(buildStiffHybridControlPlant(2.5, 1.8, 1.0), {
    startTime: 0.0,
    stopTime: 2.0,
    step: 0.002,
    solver: "tsit5",
  });
  const perturbedRun = simulateArena(buildStiffHybridControlPlant(2.55, 1.8, 1.0), {
    startTime: 0.0,
    stopTime: 2.0,
    step: 0.002,
    solver: "tsit5",
  });

  const legacyB2b = measureSync(
    "4. Legacy JS B2B + OnlineSTLMonitor (1001 steps)",
    5,
    50,
    () => runLegacyJsB2bAndStlScoring(perturbedRun.t, perturbedRun.y, refRun.t, refRun.y),
    (res) =>
      `rmse=${res.rmse.toExponential(3)}, nmse=${res.nmse.toExponential(3)}, maxRel=${res.maxRelErr.toExponential(3)}, stlRho=${res.stlRho.toFixed(4)}`,
  );
  results.push(legacyB2b);

  for (const r of results) {
    console.log(
      `${r.name}\n  mean: ${r.meanMs.toFixed(3)} ms | min: ${r.minMs.toFixed(3)} ms | max: ${r.maxMs.toFixed(3)} ms | throughput: ${r.opsPerSec.toFixed(1)} ops/s\n  ${r.details}\n`,
    );
  }
}

await main();
