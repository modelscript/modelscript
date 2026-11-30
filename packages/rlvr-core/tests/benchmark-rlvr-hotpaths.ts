// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * RLVR Hot-Path Side-by-Side Benchmark Suite (Legacy TS vs Fused WASM Kernels).
 *
 * Benchmarks four engineering RLVR rollout hotpaths:
 *   1. Modelica DAE: `sim_runBytecodeAndScore` & `rlvr_eval_dae_batch` (16-corner sweep,
 *      with `eventDescPtr` StringId ZCF indicators) vs TS `ArenaSimulator` + `OnlineSTLMonitor`
 *   2. SPICE: 10k-step switching buck converter + `rlvr_eval_spice_batch` (8-corner sweep)
 *      vs TS `.TRAN` (`solveTranTs`)
 *   3. 3D CAD: `cad_csg_boolean` + `rlvr_eval_cad_clearance` vs TS BSP + clearance
 *   4. Trajectory Scoring: `sim_scoreB2BMetrics` + `stl_eval_rpn_tree` vs legacy TS B2B/STL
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
  getDefaultWasmExports,
  initBltWasm,
} from "@modelscript/runtime";
import { performance } from "node:perf_hooks";
import { parseSpice } from "../../../languages/spice/src/parser/spice-parser.js";
import { solveTranTs } from "../../../languages/spice/src/solvers/tran.js";
import {
  getSpiceWasmExports,
  packCircuitToSoa,
  solveTranWasm,
} from "../../../languages/spice/src/solvers/wasm-spice-bridge.js";
import { computeSolidAABB } from "../../cad/src/clearance.js";
import { createPolygon, planeFromPoints, type CsgPolygon } from "../../cad/src/csg-bsp.js";
import {
  ManifoldWorker,
  assembly,
  box,
  csgSubtract,
  cylinder,
  evaluateAssemblyClearance,
  part,
  subtract,
  translate,
} from "../../cad/src/index.js";
import { setCachedWasmExports, type WasmRuntimeExports } from "../../runtime/src/dae/wasm_loader.js";
import { StlMonitor } from "../../runtime/src/formal/stl_monitor.js";
import { prepareArenaFlatBytecode } from "../../simulate/src/core/arena-block-compiler.js";
import { ArenaSimulator, simulateArena } from "../../simulate/src/core/simulate-arena.js";
import { OnlineSTLMonitor, STL } from "../../simulate/src/core/stl_monitor.js";
import { B2BEquivalenceVerifier } from "../../simulate/src/verification/b2b-verifier.js";

interface RuntimeWasmFull extends WasmRuntimeExports {
  atomicChunkAlloc: (bytes: number) => number;
  atomicChunkFree: (ptr: number) => void;
  __setArgumentsLength?: (len: number) => void;
  rlvr_eval_dae_batch: (...args: number[]) => number;
  rlvr_eval_cad_clearance: (...args: number[]) => number;
  sim_scoreB2BMetrics: (...args: number[]) => number;
  stl_eval_rpn_tree: (...args: number[]) => number;
}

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

function formatPair(label: string, ts: BenchmarkStats, wasm: BenchmarkStats): void {
  const speedup = wasm.meanMs > 0 ? ts.meanMs / wasm.meanMs : Infinity;
  console.log(`── ${label} ──`);
  console.log(
    `  Legacy TS : mean=${ts.meanMs.toFixed(3)} ms (min=${ts.minMs.toFixed(3)}, max=${ts.maxMs.toFixed(3)}) | ${ts.opsPerSec.toFixed(1)} ops/s | ${ts.details}`,
  );
  console.log(
    `  Fused WASM: mean=${wasm.meanMs.toFixed(3)} ms (min=${wasm.minMs.toFixed(3)}, max=${wasm.maxMs.toFixed(3)}) | ${wasm.opsPerSec.toFixed(1)} ops/s | ${wasm.details}`,
  );
  console.log(`  Speedup   : ${speedup.toFixed(2)}x\n`);
}

/**
 * Stiff/hybrid closed-loop second-order plant with saturated PI controller:
 *   der(x)  = v
 *   der(v)  = -250 * v - 400 * x + 400 * u
 *   der(ei) = ref - x
 *   u_raw   = kp * (ref - x) + ki * ei
 *   u       = if u_raw > 2.0 then 2.0 else (if u_raw < -2.0 then -2.0 else u_raw)
 */
function buildStiffHybridControlPlant(
  kp: number,
  ki: number,
  refVal: number,
): {
  dae: DAEBuilder;
  interner: StringInterner;
} {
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
  dae.addEquation(EqKind.Simple, uRaw, dae.addBinaryExpr(BinOp.Add, prop, integ));

  const two = dae.addRealLiteral(2.0);
  const negTwo = dae.addRealLiteral(-2.0);
  const gtTwo = dae.addBinaryExpr(BinOp.Gt, uRaw, two);
  const ltNegTwo = dae.addBinaryExpr(BinOp.Lt, uRaw, negTwo);
  dae.addEquation(EqKind.Simple, u, dae.addIfElseExpr(gtTwo, two, dae.addIfElseExpr(ltNegTwo, negTwo, uRaw)));

  dae.addEquation(EqKind.Simple, dae.addDerExpr(x), v);
  const damp = dae.addUnaryExpr(UnaryOp.Negate, dae.addBinaryExpr(BinOp.Mul, dae.addRealLiteral(250.0), v));
  const spring = dae.addBinaryExpr(BinOp.Mul, dae.addRealLiteral(400.0), x);
  const act = dae.addBinaryExpr(BinOp.Mul, dae.addRealLiteral(400.0), u);
  dae.addEquation(
    EqKind.Simple,
    dae.addDerExpr(v),
    dae.addBinaryExpr(BinOp.Add, dae.addBinaryExpr(BinOp.Sub, damp, spring), act),
  );
  dae.addEquation(EqKind.Simple, dae.addDerExpr(ei), err);

  return { dae, interner };
}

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
  const runtimeWasm = getDefaultWasmExports() as unknown as RuntimeWasmFull | null;
  if (!runtimeWasm) {
    throw new Error("Runtime WASM exports unavailable");
  }
  const spiceWasm = getSpiceWasmExports();
  if (!spiceWasm) {
    throw new Error("SPICE WASM exports unavailable");
  }

  console.log("=== RLVR Hot-Path Side-by-Side Benchmarks (Legacy TS vs Fused WASM) ===\n");

  // ── 1. Modelica DAE: sim_runBytecodeAndScore & rlvr_eval_dae_batch (16 corners) vs TS ──
  {
    const { dae, interner } = buildStiffHybridControlPlant(2.5, 1.8, 1.0);
    const sim = new ArenaSimulator(dae);
    sim.prepare();

    const xId = interner.intern("x");
    const vId = interner.intern("v");
    const eiId = interner.intern("ei");
    const derXId = interner.intern("der(x)");
    const derVId = interner.intern("der(v)");
    const derEiId = interner.intern("der(ei)");
    const kpId = interner.intern("kp");
    const kiId = interner.intern("ki");
    const refId = interner.intern("ref");
    const timeId = interner.intern("time");

    const stateIds = [xId, vId, eiId];
    const derivIds = [derXId, derVId, derEiId];
    const baseEnv = new Float64Array(interner.size + 128);
    baseEnv[kpId] = 2.5;
    baseEnv[kiId] = 1.8;
    baseEnv[refId] = 1.0;
    baseEnv[timeId] = 0.0;

    const tsOnlineFormula = STL.and(
      STL.globally(STL.predicate(0, "<=", 1.25, "x <= 1.25"), [0.0, 2.0]),
      STL.eventually(STL.predicate(0, ">=", 0.95, "x >= 0.95"), [0.0, 1.5]),
    );
    const wasmStlFormula = StlMonitor.and(
      StlMonitor.always([0.0, 2.0], StlMonitor.predicate("x", "<=", 1.25)),
      StlMonitor.eventually([0.0, 1.5], StlMonitor.predicate("x", ">=", 0.95)),
    );
    const rpn = StlMonitor.serializeToRpn(wasmStlFormula, ["x", "v", "ei"], 2.0)!;

    // 1a. Single rollout: TS ArenaSimulator + OnlineSTLMonitor vs sim_runBytecodeAndScore
    const singleTs = measureSync(
      "TS ArenaSimulator + OnlineSTLMonitor (400 steps)",
      2,
      10,
      (iter) => {
        const env = new Float64Array(baseEnv);
        env[kpId] = 2.5 + (iter % 4) * 0.15;
        const mon = new OnlineSTLMonitor(tsOnlineFormula, { requirementName: "PI_STL" });
        const res = sim.simulate(400, 0.005, env, stateIds, derivIds, {
          solver: "tsit5",
          atol: 1e-6,
          rtol: 1e-5,
          stlMonitors: [mon],
        });
        const stl = mon.finalize();
        return { rho: stl.minRobustness, xEnd: res.y[res.y.length - 1]?.[0] ?? 0 };
      },
      (r) => `minRho=${r.rho.toFixed(4)}, x_end=${r.xEnd.toFixed(4)}`,
    );

    const singleWasm = measureSync(
      "WASM sim_runBytecodeAndScore (400 steps, eventDescPtr)",
      2,
      20,
      (iter) => {
        const env = new Float64Array(baseEnv);
        env[kpId] = 2.5 + (iter % 4) * 0.15;
        const res = sim.runWasmSimulationAndScore(400, 0.005, env, stateIds, derivIds, timeId, {
          solver: "tsit5",
          atol: 1e-6,
          rtol: 1e-5,
          stlOps: rpn.ops,
          stlConsts: rpn.consts,
        });
        return res;
      },
      (r) => `rho0=${r.summary.stlRho0.toFixed(4)}, minRho=${r.summary.stlMinRho.toFixed(4)}`,
    );
    formatPair("1a. Modelica Control Plant Single Rollout (400 steps + STL)", singleTs, singleWasm);

    // 1b. 16-corner parameter sweep: TS 16x loop vs single rlvr_eval_dae_batch call
    const numCorners = 16;
    const cornerPairs: Array<[number, number]> = [];
    for (let i = 0; i < 4; i++) {
      for (let j = 0; j < 4; j++) {
        cornerPairs.push([2.0 + i * 0.3, 1.4 + j * 0.25]);
      }
    }

    const batchTs = measureSync(
      "TS 16-Corner Sweep (ArenaSimulator Radau5 + OnlineSTLMonitor)",
      1,
      3,
      () => {
        let worstRho = Infinity;
        for (const [kp, ki] of cornerPairs) {
          const env = new Float64Array(baseEnv);
          env[kpId] = kp;
          env[kiId] = ki;
          const mon = new OnlineSTLMonitor(tsOnlineFormula, { requirementName: "CornerSTL" });
          sim.simulate(400, 0.005, env, stateIds, derivIds, {
            solver: "radau5",
            atol: 1e-6,
            rtol: 1e-5,
            stlMonitors: [mon],
          });
          const rho = mon.finalize().minRobustness;
          if (rho < worstRho) worstRho = rho;
        }
        return worstRho;
      },
      (worstRho) => `corners=${numCorners}, worstMinRho=${worstRho.toFixed(4)}`,
    );

    const flatBc = prepareArenaFlatBytecode(
      (sim as unknown as { internalHost: Parameters<typeof prepareArenaFlatBytecode>[0] }).internalHost,
    )!;
    const zcfs = flatBc.zcfDescriptors ?? [];
    const alloc = runtimeWasm.atomicChunkAlloc;
    const free = runtimeWasm.atomicChunkFree;

    const envLen = Math.max(interner.size + 256, baseEnv.length, 4096);
    const envBasePtr = alloc(envLen * 8);
    const cornerVarIdsPtr = alloc(2 * 4);
    const cornersPtr = alloc(numCorners * 2 * 8);
    const stateIdsPtr = alloc(stateIds.length * 4);
    const derivIdsPtr = alloc(derivIds.length * 4);
    const outIdsPtr = alloc(stateIds.length * 4);
    const stlOpsPtr = alloc(rpn.ops.byteLength);
    const stlConstsPtr = alloc(Math.max(rpn.consts.byteLength, 8));
    const eventDescPtr = zcfs.length > 0 ? alloc(12 + zcfs.length * 12) : 0;
    const verdictsPtr = alloc(numCorners * 16 * 8);

    try {
      const mem = runtimeWasm.memory;
      new Float64Array(mem.buffer, envBasePtr, baseEnv.length).set(baseEnv);
      new Int32Array(mem.buffer, cornerVarIdsPtr, 2).set([kpId, kiId]);
      const cornersView = new Float64Array(mem.buffer, cornersPtr, numCorners * 2);
      for (let c = 0; c < numCorners; c++) {
        cornersView[c * 2] = cornerPairs[c]![0];
        cornersView[c * 2 + 1] = cornerPairs[c]![1];
      }
      new Int32Array(mem.buffer, stateIdsPtr, stateIds.length).set(stateIds);
      new Int32Array(mem.buffer, derivIdsPtr, derivIds.length).set(derivIds);
      new Int32Array(mem.buffer, outIdsPtr, stateIds.length).set(stateIds);
      new Int32Array(mem.buffer, stlOpsPtr, rpn.ops.length).set(rpn.ops);
      if (rpn.consts.length > 0) {
        new Float64Array(mem.buffer, stlConstsPtr, rpn.consts.length).set(rpn.consts);
      }
      if (eventDescPtr !== 0) {
        const descView = new Int32Array(mem.buffer, eventDescPtr, 3 + zcfs.length * 3);
        descView[0] = zcfs.length;
        descView[1] = 0;
        descView[2] = 0;
        for (let k = 0; k < zcfs.length; k++) {
          const z = zcfs[k]!;
          descView[3 + k * 3] = z.kind;
          descView[3 + k * 3 + 1] = z.stringId;
          descView[3 + k * 3 + 2] = z.direction;
        }
      }

      const batchWasm = measureSync(
        "WASM rlvr_eval_dae_batch (16-Corner Radau5 Sweep)",
        2,
        15,
        () => {
          runtimeWasm.__setArgumentsLength?.(41);
          const worstRho0 = runtimeWasm.rlvr_eval_dae_batch(
            dae.ptr,
            flatBc.bcPtr,
            flatBc.bytecodeLen,
            flatBc.litPtr,
            envBasePtr,
            envLen,
            cornerVarIdsPtr,
            cornersPtr,
            numCorners,
            2,
            stateIdsPtr,
            derivIdsPtr,
            stateIds.length,
            outIdsPtr,
            stateIds.length,
            timeId,
            0.0,
            0.005,
            400,
            4, // radau5
            1e-6,
            1e-5,
            0,
            eventDescPtr,
            0,
            stlOpsPtr,
            rpn.ops.length,
            stlConstsPtr,
            0,
            0,
            0,
            0,
            1e-4,
            1e-3,
            -1,
            0,
            0.0,
            0.02,
            -2,
            1.05,
            verdictsPtr,
          );
          const vView = new Float64Array(runtimeWasm.memory.buffer, verdictsPtr, numCorners * 16);
          let worstMinRho = Infinity;
          for (let c = 0; c < numCorners; c++) {
            const minRho = vView[c * 16 + 1]!;
            if (minRho < worstMinRho) worstMinRho = minRho;
          }
          return { worstRho0, worstMinRho };
        },
        (r) => `corners=${numCorners}, worstRho0=${r.worstRho0.toFixed(4)}, worstMinRho=${r.worstMinRho.toFixed(4)}`,
      );
      formatPair("1b. Modelica 16-Corner Sweep (400 steps x 16 corners + STL)", batchTs, batchWasm);
    } finally {
      free(verdictsPtr);
      if (eventDescPtr !== 0) free(eventDescPtr);
      free(stlConstsPtr);
      free(stlOpsPtr);
      free(outIdsPtr);
      free(derivIdsPtr);
      free(stateIdsPtr);
      free(cornersPtr);
      free(cornerVarIdsPtr);
      free(envBasePtr);
    }
  }

  // ── 2. SPICE Switching Buck Converter: 10k-step .TRAN & 8-corner rlvr_eval_spice_batch ──
  {
    const buckNetlist = (rLoad: number) => `* Switching Buck Converter (12V -> ~5V)
V_PWM sw_drive 0 PULSE(0 12 0 20n 20n 4.5u 10u)
R_SW sw_drive sw_node 0.2
D_FW 0 sw_node D_BUCK
.MODEL D_BUCK D (IS=1e-12 N=1.0)
L_FILT sw_node n_esr 100u
R_ESR n_esr vout 0.05
C_OUT vout 0 22u
R_LOAD vout 0 ${rLoad}
.TRAN 20n 200u UIC
.END`;

    const baseCircuit = parseSpice(buckNetlist(5.0));

    // 2a. Single 10,000-step switching converter .TRAN: solveTranTs vs solveTranWasm
    const spiceSingleTs = measureSync(
      "TS solveTranTs (10,001 steps)",
      1,
      3,
      () => solveTranTs(baseCircuit, { tstep: 20e-9, tstop: 200e-6, uic: true }),
      (res) => {
        const vout = res.nodeVoltages.get("VOUT") ?? [];
        return `pts=${res.time.length}, Vout_end=${(vout[vout.length - 1] ?? 0).toFixed(4)}V`;
      },
    );

    const spiceSingleWasm = measureSync(
      "WASM solveTranWasm (10,001 steps)",
      2,
      10,
      () => solveTranWasm(baseCircuit, { tstep: 20e-9, tstop: 200e-6, uic: true })!,
      (res) => {
        const vout = res.nodeVoltages.get("VOUT") ?? [];
        return `pts=${res.time.length}, Vout_end=${(vout[vout.length - 1] ?? 0).toFixed(4)}V`;
      },
    );
    formatPair("2a. SPICE Switching Buck Converter (10k-step .TRAN)", spiceSingleTs, spiceSingleWasm);

    // 2b. 8-corner R_LOAD sweep: 8x solveTranTs vs single rlvr_eval_spice_batch
    const rLoadCorners = [3.0, 3.5, 4.0, 5.0, 6.0, 7.0, 8.0, 10.0];
    const numSpiceCorners = rLoadCorners.length;

    const spiceBatchTs = measureSync(
      "TS 8-Corner .TRAN Sweep (solveTranTs)",
      1,
      2,
      () => {
        let passCount = 0;
        let lastV = 0;
        for (const rLoad of rLoadCorners) {
          const c = parseSpice(buckNetlist(rLoad));
          const res = solveTranTs(c, { tstep: 20e-9, tstop: 200e-6, uic: true });
          const vout = res.nodeVoltages.get("VOUT") ?? [];
          lastV = vout[vout.length - 1] ?? 0;
          if (lastV >= 3.0 && lastV <= 8.0) passCount++;
        }
        return { passCount, lastV };
      },
      (r) => `corners=${numSpiceCorners}, passed=${r.passCount}, lastVout=${r.lastV.toFixed(4)}V`,
    );

    const packed = packCircuitToSoa(spiceWasm, baseCircuit);
    const rLoadIdx = packed.compNameToIdx.get("R_LOAD")!;
    const voutIdx = packed.indexing.nodeToIdx.get("VOUT")!;
    const cornersPtr = spiceWasm.alloc(20);
    const targetCompPtr = spiceWasm.alloc(4);
    const targetFieldPtr = spiceWasm.alloc(4);
    const valuesPtr = spiceWasm.alloc(numSpiceCorners * 8);
    const specPtr = spiceWasm.alloc(104);
    const verdictsPtr = spiceWasm.alloc(numSpiceCorners * 16);

    try {
      const buf = spiceWasm.memory.buffer;
      const cDv = new DataView(buf, cornersPtr, 20);
      cDv.setInt32(0, 1, true);
      cDv.setInt32(4, 0, true);
      cDv.setUint32(8, targetCompPtr, true);
      cDv.setUint32(12, targetFieldPtr, true);
      cDv.setUint32(16, valuesPtr, true);
      new Int32Array(buf, targetCompPtr, 1)[0] = rLoadIdx;
      new Int32Array(buf, targetFieldPtr, 1)[0] = 0;
      new Float64Array(buf, valuesPtr, numSpiceCorners).set(rLoadCorners);

      const sDv = new DataView(buf, specPtr, 104);
      sDv.setInt32(0, 2, true); // ANALYSIS_TRAN
      sDv.setInt32(4, voutIdx, true);
      sDv.setInt32(8, 0, true); // METRIC_VALUE (final)
      sDv.setInt32(12, 100, true);
      sDv.setFloat64(16, 1e-6, true);
      sDv.setFloat64(24, 0.8, true);
      sDv.setFloat64(56, 20e-9, true); // tranTstep (10k steps)
      sDv.setFloat64(64, 200e-6, true); // tranTstop
      sDv.setFloat64(72, 0.0, true); // tranTstart
      sDv.setInt32(80, 1, true); // uic
      sDv.setInt32(84, 0, true); // trapezoidal
      sDv.setFloat64(88, 3.0, true);
      sDv.setFloat64(96, 8.0, true);

      const spiceBatchWasm = measureSync(
        "WASM rlvr_eval_spice_batch (8-Corner 10k-step .TRAN)",
        1,
        5,
        () => {
          const passCount = spiceWasm.rlvr_eval_spice_batch(
            packed.netPtr,
            cornersPtr,
            numSpiceCorners,
            specPtr,
            verdictsPtr,
          );
          const outDv = new DataView(spiceWasm.memory.buffer, verdictsPtr, numSpiceCorners * 16);
          const lastV = outDv.getFloat64((numSpiceCorners - 1) * 16 + 8, true);
          return { passCount, lastV };
        },
        (r) => `corners=${numSpiceCorners}, passed=${r.passCount}, lastVout=${r.lastV.toFixed(4)}V`,
      );
      formatPair("2b. SPICE 8-Corner 10k-Step .TRAN Sweep", spiceBatchTs, spiceBatchWasm);
    } finally {
      spiceWasm.free(verdictsPtr);
      spiceWasm.free(specPtr);
      spiceWasm.free(valuesPtr);
      spiceWasm.free(targetFieldPtr);
      spiceWasm.free(targetCompPtr);
      spiceWasm.free(cornersPtr);
      spiceWasm.free(packed.netPtr);
    }
  }

  // ── 3. 3D CAD: cad_csg_boolean + rlvr_eval_cad_clearance vs TS BSP/Clearance ──
  {
    const meshToPolys = (mesh: { vertices: Float32Array; indices: Uint32Array }): CsgPolygon[] => {
      const polys: CsgPolygon[] = [];
      for (let i = 0; i < mesh.indices.length; i += 3) {
        const a = mesh.indices[i]! * 3;
        const b = mesh.indices[i + 1]! * 3;
        const c = mesh.indices[i + 2]! * 3;
        const p0: [number, number, number] = [mesh.vertices[a]!, mesh.vertices[a + 1]!, mesh.vertices[a + 2]!];
        const p1: [number, number, number] = [mesh.vertices[b]!, mesh.vertices[b + 1]!, mesh.vertices[b + 2]!];
        const p2: [number, number, number] = [mesh.vertices[c]!, mesh.vertices[c + 1]!, mesh.vertices[c + 2]!];
        const plane = planeFromPoints(p0, p1, p2);
        if (!plane) continue;
        const n = plane.normal;
        const poly = createPolygon(
          [
            { pos: p0, normal: [n[0], n[1], n[2]] },
            { pos: p1, normal: [n[0], n[1], n[2]] },
            { pos: p2, normal: [n[0], n[1], n[2]] },
          ],
          0,
          plane,
        );
        if (poly) polys.push(poly);
      }
      return polys;
    };

    const housingOuter = box({ width: 0.24, height: 0.14, depth: 0.12, name: "housing_outer" });
    const bore = translate(cylinder({ radius: 0.032, height: 0.16, segments: 24, name: "bore" }), [0, 0, -0.08]);
    const housingSolid = subtract(housingOuter, bore);
    const rotorSolid = translate(cylinder({ radius: 0.025, height: 0.14, segments: 24, name: "rotor" }), [0, -0.1, 0]);
    const heatSinkSolid = translate(box({ width: 0.18, height: 0.04, depth: 0.1, name: "heatsink" }), [0, 0.095, 0]);

    const outerMesh = ManifoldWorker.evaluateSolid(housingOuter);
    const boreMesh = ManifoldWorker.evaluateSolid(bore);
    const outerPolys = meshToPolys(outerMesh);
    const borePolys = meshToPolys(boreMesh);

    const rotorMesh = ManifoldWorker.evaluateSolid(rotorSolid);
    const heatSinkMesh = ManifoldWorker.evaluateSolid(heatSinkSolid);
    const housingMesh = ManifoldWorker.evaluateSolid(housingSolid);
    const asm = assembly("ActuatorPack", [part(housingSolid), part(rotorSolid), part(heatSinkSolid)]);
    const clearanceRules = [{ partA: housingSolid.name, partB: heatSinkSolid.name, minClearance: 0.015 }];

    const wasmDisabledStub = { memory: runtimeWasm.memory } as unknown as WasmRuntimeExports;

    // 3a. CSG Boolean Subtract: TS BSP vs WASM cad_csg_boolean
    setCachedWasmExports(wasmDisabledStub);
    const csgTs = measureSync(
      "TS BSP csgSubtract",
      2,
      10,
      () => csgSubtract(outerPolys, borePolys),
      (polys) => `polys=${polys.length}`,
    );

    setCachedWasmExports(runtimeWasm);
    const csgWasm = measureSync(
      "WASM cad_csg_boolean",
      2,
      20,
      () => csgSubtract(outerPolys, borePolys),
      (polys) => `polys=${polys.length}`,
    );
    formatPair("3a. CAD CSG Boolean Subtract (Box - 24-seg Cylinder)", csgTs, csgWasm);

    // 3b. Exact Mesh Assembly Clearance: TS exactMesh vs WASM rlvr_eval_cad_clearance
    setCachedWasmExports(wasmDisabledStub);
    const clearanceTs = measureSync(
      "TS evaluateAssemblyClearance (exactMesh)",
      1,
      5,
      () => evaluateAssemblyClearance(asm, 0.01, clearanceRules, { exactMesh: true }),
      (rep) => `compliant=${rep.isCompliant}, pairs=${rep.pairEvaluations.length}`,
    );
    setCachedWasmExports(runtimeWasm);

    const partMeshes = [
      { box: computeSolidAABB(housingSolid), mesh: housingMesh },
      { box: computeSolidAABB(rotorSolid), mesh: rotorMesh },
      { box: computeSolidAABB(heatSinkSolid), mesh: heatSinkMesh },
    ];
    const numMeshes = partMeshes.length;
    const alloc = runtimeWasm.atomicChunkAlloc;
    const free = runtimeWasm.atomicChunkFree;
    const meshesMetaPtr = alloc(numMeshes * 64);
    const constraintsPtr = alloc(2 * 16);
    const outSummaryPtr = alloc(24);
    const triPtrs = partMeshes.map((pm) => alloc((pm.mesh.indices.length / 3) * 9 * 8));

    try {
      const mem = runtimeWasm.memory;
      const dv = new DataView(mem.buffer);
      for (let m = 0; m < numMeshes; m++) {
        const pm = partMeshes[m]!;
        const numTris = Math.floor(pm.mesh.indices.length / 3);
        const base = meshesMetaPtr + m * 64;
        dv.setFloat64(base + 0, pm.box.min[0], true);
        dv.setFloat64(base + 8, pm.box.min[1], true);
        dv.setFloat64(base + 16, pm.box.min[2], true);
        dv.setFloat64(base + 24, pm.box.max[0], true);
        dv.setFloat64(base + 32, pm.box.max[1], true);
        dv.setFloat64(base + 40, pm.box.max[2], true);
        dv.setUint32(base + 48, triPtrs[m]!, true);
        dv.setInt32(base + 52, numTris, true);
        dv.setInt32(base + 56, m, true);
        dv.setInt32(base + 60, 0, true);

        const triView = new Float64Array(mem.buffer, triPtrs[m]!, numTris * 9);
        const verts = pm.mesh.vertices;
        const idx = pm.mesh.indices;
        for (let t = 0; t < numTris; t++) {
          const i0 = idx[t * 3]! * 3;
          const i1 = idx[t * 3 + 1]! * 3;
          const i2 = idx[t * 3 + 2]! * 3;
          const dst = t * 9;
          triView[dst + 0] = verts[i0]!;
          triView[dst + 1] = verts[i0 + 1]!;
          triView[dst + 2] = verts[i0 + 2]!;
          triView[dst + 3] = verts[i1]!;
          triView[dst + 4] = verts[i1 + 1]!;
          triView[dst + 5] = verts[i1 + 2]!;
          triView[dst + 6] = verts[i2]!;
          triView[dst + 7] = verts[i2 + 1]!;
          triView[dst + 8] = verts[i2 + 2]!;
        }
      }
      // Constraint 0: (housing=0, heatsink=2) >= 0.015; Constraint 1: default (-1, -1) >= 0.01
      dv.setInt32(constraintsPtr + 0, 0, true);
      dv.setInt32(constraintsPtr + 4, 2, true);
      dv.setFloat64(constraintsPtr + 8, 0.015, true);
      dv.setInt32(constraintsPtr + 16, -1, true);
      dv.setInt32(constraintsPtr + 20, -1, true);
      dv.setFloat64(constraintsPtr + 24, 0.01, true);

      const clearanceWasm = measureSync(
        "WASM rlvr_eval_cad_clearance",
        5,
        50,
        () => {
          const compliant = runtimeWasm.rlvr_eval_cad_clearance(
            meshesMetaPtr,
            numMeshes,
            constraintsPtr,
            2,
            0,
            0,
            outSummaryPtr,
          );
          const sView = new Float64Array(runtimeWasm.memory.buffer, outSummaryPtr, 3);
          return { compliant: compliant === 1, violations: sView[0]!, minDist: sView[2]! };
        },
        (r) => `compliant=${r.compliant}, violations=${r.violations}, minDist=${r.minDist.toFixed(4)}`,
      );
      formatPair("3b. CAD Assembly Clearance Sweep (3-part exact mesh)", clearanceTs, clearanceWasm);
    } finally {
      for (let m = triPtrs.length - 1; m >= 0; m--) free(triPtrs[m]!);
      free(outSummaryPtr);
      free(constraintsPtr);
      free(meshesMetaPtr);
    }
  }

  // ── 4. Trajectory Scoring: sim_scoreB2BMetrics + stl_eval_rpn_tree vs Legacy TS B2B/STL ──
  {
    const refRun = simulateArena(buildStiffHybridControlPlant(2.5, 1.8, 1.0).dae, {
      startTime: 0.0,
      stopTime: 2.0,
      step: 0.002,
      solver: "tsit5",
    });
    const perturbedRun = simulateArena(buildStiffHybridControlPlant(2.55, 1.8, 1.0).dae, {
      startTime: 0.0,
      stopTime: 2.0,
      step: 0.002,
      solver: "tsit5",
    });

    const nSamples = perturbedRun.t.length;
    const nCols = perturbedRun.y[0]?.length ?? 1;
    const silCols = new Map<string, number[]>();
    for (let c = 0; c < refRun.states.length; c++) {
      silCols.set(
        refRun.states[c]!,
        perturbedRun.y.map((row) => row[c] ?? 0),
      );
    }
    const stlFormula = StlMonitor.and(
      StlMonitor.always([0.0, 2.0], StlMonitor.predicate("x", "<=", 1.25)),
      StlMonitor.eventually([0.0, 1.5], StlMonitor.predicate("x", ">=", 0.95)),
    );
    const rpn = StlMonitor.serializeToRpn(stlFormula, refRun.states, 2.0)!;

    const legacyScoringTs = measureSync(
      "TS B2B + OnlineSTLMonitor (1001 steps)",
      5,
      50,
      () => {
        const b2b = B2BEquivalenceVerifier.compareTrajectories(
          refRun,
          { times: perturbedRun.t, columns: silCols },
          {
            absTol: 1e-4,
            relTol: 1e-3,
            cSourceHash: "",
            compilerUsed: "",
            modelId: "",
            dt: 0.002,
            disableWasm: true,
          },
        );
        const stl = runLegacyJsB2bAndStlScoring(perturbedRun.t, perturbedRun.y, refRun.t, refRun.y);
        return { rmse: b2b.rmse ?? 0, stlRho: stl.stlRho };
      },
      (r) => `rmse=${r.rmse.toExponential(3)}, stlRho=${r.stlRho.toFixed(4)}`,
    );

    const alloc = runtimeWasm.atomicChunkAlloc;
    const free = runtimeWasm.atomicChunkFree;
    const timePtr = alloc(nSamples * 8);
    const trajPtr = alloc(nSamples * nCols * 8);
    const refTimePtr = alloc(refRun.t.length * 8);
    const refTrajPtr = alloc(refRun.t.length * nCols * 8);
    const stlOpsPtr = alloc(rpn.ops.byteLength);
    const stlConstsPtr = alloc(Math.max(rpn.consts.byteLength, 8));
    const b2bMetricsPtr = alloc(7 * 8);
    const stlSummaryPtr = alloc(4 * 8);

    try {
      const mem = runtimeWasm.memory;
      new Float64Array(mem.buffer, timePtr, nSamples).set(perturbedRun.t);
      const trajView = new Float64Array(mem.buffer, trajPtr, nSamples * nCols);
      for (let i = 0; i < nSamples; i++) {
        for (let c = 0; c < nCols; c++) {
          trajView[i * nCols + c] = perturbedRun.y[i]?.[c] ?? 0;
        }
      }
      new Float64Array(mem.buffer, refTimePtr, refRun.t.length).set(refRun.t);
      const refView = new Float64Array(mem.buffer, refTrajPtr, refRun.t.length * nCols);
      for (let i = 0; i < refRun.t.length; i++) {
        for (let c = 0; c < nCols; c++) {
          refView[i * nCols + c] = refRun.y[i]?.[c] ?? 0;
        }
      }
      new Int32Array(mem.buffer, stlOpsPtr, rpn.ops.length).set(rpn.ops);
      if (rpn.consts.length > 0) {
        new Float64Array(mem.buffer, stlConstsPtr, rpn.consts.length).set(rpn.consts);
      }

      const scoringWasm = measureSync(
        "WASM sim_scoreB2BMetrics + stl_eval_rpn_tree (1001 steps)",
        5,
        100,
        () => {
          runtimeWasm.__setArgumentsLength?.(13);
          const rmse = runtimeWasm.sim_scoreB2BMetrics(
            timePtr,
            trajPtr,
            nSamples,
            nCols,
            refTimePtr,
            refTrajPtr,
            refRun.t.length,
            nCols,
            0,
            0,
            1e-4,
            1e-3,
            b2bMetricsPtr,
          );
          runtimeWasm.__setArgumentsLength?.(10);
          const stlRho0 = runtimeWasm.stl_eval_rpn_tree(
            timePtr,
            trajPtr,
            nSamples,
            nCols,
            stlOpsPtr,
            rpn.ops.length,
            stlConstsPtr,
            0,
            0,
            stlSummaryPtr,
          );
          const stlSum = new Float64Array(runtimeWasm.memory.buffer, stlSummaryPtr, 4);
          return { rmse, stlRho0, stlMinRho: stlSum[1]! };
        },
        (r) => `rmse=${r.rmse.toExponential(3)}, stlRho0=${r.stlRho0.toFixed(4)}, minRho=${r.stlMinRho.toFixed(4)}`,
      );
      formatPair("4. Trajectory Scoring (1001 steps B2B + STL)", legacyScoringTs, scoringWasm);
    } finally {
      free(stlSummaryPtr);
      free(b2bMetricsPtr);
      free(stlConstsPtr);
      free(stlOpsPtr);
      free(refTrajPtr);
      free(refTimePtr);
      free(trajPtr);
      free(timePtr);
    }
  }
}

await main();
