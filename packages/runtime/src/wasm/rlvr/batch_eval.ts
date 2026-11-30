// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Coarse-grained C-ABI batch evaluation entrypoints and fused simulation scoring
 * for zero-JS `wasmtime-py` and headless RLVR rollout workers.
 *
 * All functions operate purely in linear memory with zero `@external` host calls.
 */

import { atomicChunkAlloc, atomicChunkFree } from "../core/array";
import { sim_runBytecodeSimulationLoop } from "../dae/eval";
import { cad_assembly_clearance_sweep } from "../cad/wasm_bsp_bvh";
import { cz_is_empty } from "../formal/constrained_zonotope";
import { stl_eval_rpn_tree } from "../formal/stl_tree";
import { sim_scoreB2BMetrics, sim_scoreStepResponse, sim_scorePassivity } from "../simulation/metrics";

export const RLVR_SUMMARY_STRIDE_F64: i32 = 16;

/**
 * Fused linear-memory bytecode simulation + STL formula evaluation + trajectory scoring kernel.
 *
 * When `trajOutPtr == 0`, uses an internal WASM scratch buffer (or skips materialization when no
 * temporal/trajectory scoring is needed) so RL rollouts pay zero JS copy overhead.
 *
 * Writes a compact 16-double summary struct to `summaryOutPtr` (if non-zero):
 *   `[0]`: stlRho0
 *   `[1]`: stlMinRho
 *   `[2]`: stlFirstViolationTime (`-1.0` if satisfied)
 *   `[3]`: b2bRmse
 *   `[4]`: b2bNmse
 *   `[5]`: b2bMaxRelErr
 *   `[6]`: b2bMaxAbsErr
 *   `[7]`: b2bDiscrepancies
 *   `[8]`: stepRiseTime
 *   `[9]`: stepSettlingTime
 *   `[10]`: stepPercentOvershoot
 *   `[11]`: stepSteadyStateError
 *   `[12]`: stepPeakValue
 *   `[13]`: passivityGrowthRatio
 *   `[14]`: passivitySatisfied (`1.0` or `0.0`)
 *   `[15]`: numStepsRecorded (`steps + 1`)
 */
export function sim_runBytecodeAndScore(
  daePtr: u32,
  bytecodePtr: usize,
  bytecodeLen: i32,
  litPtr: usize,
  envPtr: usize,
  stateIdsPtr: usize,
  derivIdsPtr: usize,
  numStates: i32,
  outIdsPtr: usize,
  numOuts: i32,
  timeId: i32,
  startTime: f64,
  dt: f64,
  steps: i32,
  solverKind: i32,
  trajOutPtr: usize,
  timeOutPtr: usize,
  scratchPtr: usize,
  atol: f64,
  rtol: f64,
  sysTablePtr: usize = 0,
  eventDescPtr: usize = 0,
  eventDetectorPtr: u32 = 0,
  stlOpsPtr: usize = 0,
  stlOpsLen: i32 = 0,
  stlConstsPtr: usize = 0,
  refTimePtr: usize = 0,
  refTrajPtr: usize = 0,
  refSteps: i32 = 0,
  refOuts: i32 = 0,
  b2bAbsTol: f64 = 1e-4,
  b2bRelTol: f64 = 1e-3,
  stepSigIdx: i32 = -1,
  hasTarget: i32 = 0,
  targetVal: f64 = 0.0,
  settlingBand: f64 = 0.02,
  energySigIdx: i32 = -2,
  maxEnergyGrowthRatio: f64 = 1.05,
  summaryOutPtr: usize = 0
): f64 {
  if (steps < 0) return 0.0;
  let totalRows = steps + 1;
  let needStl = stlOpsPtr != 0 && stlOpsLen > 0;
  let needB2b = refTimePtr != 0 && refTrajPtr != 0 && refSteps > 0 && refOuts > 0;
  let needStep = stepSigIdx >= 0 && stepSigIdx < numOuts;
  let needPassivity = energySigIdx >= -1 && numOuts > 0;
  let needTrajectory = trajOutPtr != 0 || needStl || needB2b || needStep || needPassivity;

  let ownTraj = false;
  let activeTrajPtr = trajOutPtr;
  if (activeTrajPtr == 0 && needTrajectory && numOuts > 0) {
    activeTrajPtr = atomicChunkAlloc(((totalRows as usize) * (numOuts as usize) * 8) as u32) as usize;
    ownTraj = true;
  }

  let ownTime = false;
  let activeTimePtr = timeOutPtr;
  if (activeTimePtr == 0 && (needStl || needB2b || needStep)) {
    activeTimePtr = atomicChunkAlloc(((totalRows as usize) * 8) as u32) as usize;
    ownTime = true;
  }
  if (activeTimePtr != 0) {
    for (let k: i32 = 0; k < totalRows; k++) {
      store<f64>(activeTimePtr + ((k as usize) << 3), startTime + (k as f64) * dt);
    }
  }

  sim_runBytecodeSimulationLoop(
    daePtr,
    bytecodePtr,
    bytecodeLen,
    litPtr,
    envPtr,
    stateIdsPtr,
    derivIdsPtr,
    numStates,
    outIdsPtr,
    numOuts,
    timeId,
    startTime,
    dt,
    steps,
    solverKind,
    activeTrajPtr,
    scratchPtr,
    atol,
    rtol,
    sysTablePtr,
    eventDescPtr,
    eventDetectorPtr
  );

  // Scratch space for metric summary sub-buffers: 4 + 7 + 6 + 5 = 22 doubles = 176 bytes
  let metricBufPtr = atomicChunkAlloc(176) as usize;
  let stlSummaryPtr = metricBufPtr;
  let b2bMetricsPtr = metricBufPtr + 32;
  let stepMetricsPtr = b2bMetricsPtr + 56;
  let passMetricsPtr = stepMetricsPtr + 48;

  let stlRho0: f64 = 0.0;
  let stlMinRho: f64 = 0.0;
  let stlFirstViol: f64 = -1.0;
  if (needStl && activeTrajPtr != 0 && activeTimePtr != 0) {
    stlRho0 = stl_eval_rpn_tree(
      activeTimePtr,
      activeTrajPtr,
      totalRows,
      numOuts,
      stlOpsPtr,
      stlOpsLen,
      stlConstsPtr,
      0,
      0,
      stlSummaryPtr
    );
    stlMinRho = load<f64>(stlSummaryPtr + 8);
    stlFirstViol = load<f64>(stlSummaryPtr + 16);
  }

  let b2bRmse: f64 = 0.0;
  let b2bNmse: f64 = 0.0;
  let b2bMaxRel: f64 = 0.0;
  let b2bMaxAbs: f64 = 0.0;
  let b2bDisc: f64 = 0.0;
  if (needB2b && activeTrajPtr != 0 && activeTimePtr != 0) {
    b2bRmse = sim_scoreB2BMetrics(
      activeTimePtr,
      activeTrajPtr,
      totalRows,
      numOuts,
      refTimePtr,
      refTrajPtr,
      refSteps,
      refOuts,
      0,
      0,
      b2bAbsTol,
      b2bRelTol,
      b2bMetricsPtr
    );
    b2bNmse = load<f64>(b2bMetricsPtr + 8);
    b2bMaxRel = load<f64>(b2bMetricsPtr + 16);
    b2bMaxAbs = load<f64>(b2bMetricsPtr + 24);
    b2bDisc = load<f64>(b2bMetricsPtr + 48);
  }

  let stepRise: f64 = 0.0;
  let stepSettle: f64 = 0.0;
  let stepOvershoot: f64 = 0.0;
  let stepSse: f64 = 0.0;
  let stepPeak: f64 = 0.0;
  if (needStep && activeTrajPtr != 0 && activeTimePtr != 0) {
    stepSettle = sim_scoreStepResponse(
      activeTimePtr,
      activeTrajPtr,
      totalRows,
      numOuts,
      stepSigIdx,
      hasTarget,
      targetVal,
      settlingBand,
      0.1,
      stepMetricsPtr
    );
    stepRise = load<f64>(stepMetricsPtr);
    stepOvershoot = load<f64>(stepMetricsPtr + 16);
    stepSse = load<f64>(stepMetricsPtr + 24);
    stepPeak = load<f64>(stepMetricsPtr + 32);
  }

  let passRatio: f64 = 1.0;
  let passOk: f64 = 1.0;
  if (needPassivity && activeTrajPtr != 0) {
    passRatio = sim_scorePassivity(
      activeTrajPtr,
      totalRows,
      numOuts,
      energySigIdx,
      maxEnergyGrowthRatio,
      passMetricsPtr
    );
    passOk = load<f64>(passMetricsPtr + 32);
  }

  if (summaryOutPtr != 0) {
    store<f64>(summaryOutPtr, stlRho0);
    store<f64>(summaryOutPtr + 8, stlMinRho);
    store<f64>(summaryOutPtr + 16, stlFirstViol);
    store<f64>(summaryOutPtr + 24, b2bRmse);
    store<f64>(summaryOutPtr + 32, b2bNmse);
    store<f64>(summaryOutPtr + 40, b2bMaxRel);
    store<f64>(summaryOutPtr + 48, b2bMaxAbs);
    store<f64>(summaryOutPtr + 56, b2bDisc);
    store<f64>(summaryOutPtr + 64, stepRise);
    store<f64>(summaryOutPtr + 72, stepSettle);
    store<f64>(summaryOutPtr + 80, stepOvershoot);
    store<f64>(summaryOutPtr + 88, stepSse);
    store<f64>(summaryOutPtr + 96, stepPeak);
    store<f64>(summaryOutPtr + 104, passRatio);
    store<f64>(summaryOutPtr + 112, passOk);
    store<f64>(summaryOutPtr + 120, totalRows as f64);
  }

  if (metricBufPtr != 0) atomicChunkFree(metricBufPtr);
  if (ownTraj && activeTrajPtr != 0) atomicChunkFree(activeTrajPtr);
  if (ownTime && activeTimePtr != 0) atomicChunkFree(activeTimePtr);

  if (needStl) return stlRho0;
  if (needB2b) return -b2bRmse;
  if (needStep) return stepSettle;
  return passRatio;
}

/**
 * Evaluates a corner-parameter sweep over a flat DAE bytecode model in a single
 * WASM call, returning the worst-case primary score across all corners.
 *
 * Writes `numCorners * 16` `f64` summary rows into `outVerdictsPtr` (matching
 * `sim_runBytecodeAndScore`'s 16-double layout per corner).
 *
 * @returns Worst-case scalar score (`min(stlRho0)` when STL is active, else `-max(b2bRmse)` / `max(stepSettle)` / `max(passRatio)`).
 */
export function rlvr_eval_dae_batch(
  daePtr: u32,
  bytecodePtr: usize,
  bytecodeLen: i32,
  litPtr: usize,
  envBasePtr: usize,
  envLen: i32,
  cornerVarIdsPtr: usize,
  cornersPtr: usize,
  numCorners: i32,
  numCornerParams: i32,
  stateIdsPtr: usize,
  derivIdsPtr: usize,
  numStates: i32,
  outIdsPtr: usize,
  numOuts: i32,
  timeId: i32,
  startTime: f64,
  dt: f64,
  steps: i32,
  solverKind: i32,
  atol: f64,
  rtol: f64,
  sysTablePtr: usize,
  eventDescPtr: usize,
  eventDetectorPtr: u32,
  stlOpsPtr: usize,
  stlOpsLen: i32,
  stlConstsPtr: usize,
  refTimePtr: usize,
  refTrajPtr: usize,
  refSteps: i32,
  refOuts: i32,
  b2bAbsTol: f64,
  b2bRelTol: f64,
  stepSigIdx: i32,
  hasTarget: i32,
  targetVal: f64,
  settlingBand: f64,
  energySigIdx: i32,
  maxEnergyGrowthRatio: f64,
  outVerdictsPtr: usize
): f64 {
  if (numCorners <= 0 || envBasePtr == 0 || envLen <= 0 || bytecodePtr == 0 || bytecodeLen <= 0) {
    return 0.0;
  }

  let envBytes = (envLen as usize) * 8;
  let workEnvPtr = atomicChunkAlloc(envBytes as u32) as usize;
  // Tsit5 uses 10 * numStates * 8 bytes; RK4 uses 5 * numStates * 8 bytes. Allocate 10x safely.
  let scratchBytes: usize = (<usize>(numStates > 0 ? numStates : 1)) * 10 * 8;
  let scratchPtr = atomicChunkAlloc(scratchBytes as u32) as usize;

  let needStl = stlOpsPtr != 0 && stlOpsLen > 0;
  let needB2b = refTimePtr != 0 && refTrajPtr != 0 && refSteps > 0 && refOuts > 0;
  let needStep = stepSigIdx >= 0 && stepSigIdx < numOuts;

  // Allocate one reusable time & trajectory buffer for the entire batch
  let totalRows = steps >= 0 ? steps + 1 : 0;
  let needTraj = needStl || needB2b || needStep || (energySigIdx >= -1 && numOuts > 0);
  let batchTrajPtr: usize = 0;
  if (needTraj && totalRows > 0 && numOuts > 0) {
    batchTrajPtr = atomicChunkAlloc(((totalRows as usize) * (numOuts as usize) * 8) as u32) as usize;
  }
  let batchTimePtr: usize = 0;
  if ((needStl || needB2b || needStep) && totalRows > 0) {
    batchTimePtr = atomicChunkAlloc(((totalRows as usize) * 8) as u32) as usize;
  }

  let worstScore: f64 = needStl || needB2b ? 1e308 : -1e308;

  for (let c: i32 = 0; c < numCorners; c++) {
    memory.copy(workEnvPtr, envBasePtr, envBytes);

    if (numCornerParams > 0 && cornerVarIdsPtr != 0 && cornersPtr != 0) {
      let rowOffset = (c as usize) * (numCornerParams as usize);
      for (let p: i32 = 0; p < numCornerParams; p++) {
        let varId = load<i32>(cornerVarIdsPtr + ((p as usize) << 2));
        if (varId >= 0 && varId < envLen) {
          let val = load<f64>(cornersPtr + ((rowOffset + (p as usize)) << 3));
          store<f64>(workEnvPtr + ((varId as usize) << 3), val);
        }
      }
    }

    let summaryOutPtr: usize = outVerdictsPtr != 0
      ? outVerdictsPtr + ((c as usize) * (RLVR_SUMMARY_STRIDE_F64 as usize) * 8)
      : 0;

    let score = sim_runBytecodeAndScore(
      daePtr,
      bytecodePtr,
      bytecodeLen,
      litPtr,
      workEnvPtr,
      stateIdsPtr,
      derivIdsPtr,
      numStates,
      outIdsPtr,
      numOuts,
      timeId,
      startTime,
      dt,
      steps,
      solverKind,
      batchTrajPtr,
      batchTimePtr,
      scratchPtr,
      atol,
      rtol,
      sysTablePtr,
      eventDescPtr,
      eventDetectorPtr,
      stlOpsPtr,
      stlOpsLen,
      stlConstsPtr,
      refTimePtr,
      refTrajPtr,
      refSteps,
      refOuts,
      b2bAbsTol,
      b2bRelTol,
      stepSigIdx,
      hasTarget,
      targetVal,
      settlingBand,
      energySigIdx,
      maxEnergyGrowthRatio,
      summaryOutPtr
    );

    if (needStl || needB2b) {
      if (score < worstScore) worstScore = score;
    } else {
      if (score > worstScore) worstScore = score;
    }
  }

  if (batchTimePtr != 0) atomicChunkFree(batchTimePtr);
  if (batchTrajPtr != 0) atomicChunkFree(batchTrajPtr);
  if (scratchPtr != 0) atomicChunkFree(scratchPtr);
  if (workEnvPtr != 0) atomicChunkFree(workEnvPtr);

  return worstScore;
}

/**
 * Evaluates assembly-wide CAD collision & clearance plus optional ConstrainedZonotope
 * GD&T tolerance-stack feasibility in a single coarse-grained WASM call.
 *
 * `outSummaryPtr` (if non-zero, 24 bytes / 3 f64s):
 *   - `[0]`: violations count
 *   - `[1]`: gdtFeasible (`1.0` if feasible or `czPtr == 0`, `0.0` if empty/infeasible)
 *   - `[2]`: minDistance across all pairs (`Infinity` if `< 2` meshes)
 *
 * @returns `1` if compliant (`violations == 0 && gdtFeasible`), `0` otherwise.
 */
export function rlvr_eval_cad_clearance(
  meshesMetaPtr: usize,
  numMeshes: i32,
  constraintsPtr: usize,
  numConstraints: i32,
  outPairResultsPtr: usize,
  czPtr: usize,
  outSummaryPtr: usize
): i32 {
  let numPairs = numMeshes >= 2 ? (numMeshes * (numMeshes - 1)) >> 1 : 0;
  let ownResults = false;
  let activeResultsPtr = outPairResultsPtr;
  if (activeResultsPtr == 0 && numPairs > 0) {
    activeResultsPtr = atomicChunkAlloc(((numPairs as usize) * 32) as u32) as usize;
    ownResults = true;
  }

  let violations: i32 = 0;
  if (numPairs > 0 && meshesMetaPtr != 0 && activeResultsPtr != 0) {
    violations = cad_assembly_clearance_sweep(
      meshesMetaPtr,
      numMeshes,
      constraintsPtr,
      numConstraints,
      activeResultsPtr
    );
  }

  let minDistance: f64 = f64.POSITIVE_INFINITY;
  for (let p: i32 = 0; p < numPairs; p++) {
    let d = load<f64>(activeResultsPtr + ((p as usize) << 5) + 16);
    if (d < minDistance) minDistance = d;
  }

  let gdtFeasible: i32 = 1;
  if (czPtr != 0) {
    gdtFeasible = cz_is_empty(czPtr) == 0 ? 1 : 0;
  }

  if (outSummaryPtr != 0) {
    store<f64>(outSummaryPtr + 0, violations as f64);
    store<f64>(outSummaryPtr + 8, gdtFeasible as f64);
    store<f64>(outSummaryPtr + 16, minDistance);
  }

  if (ownResults && activeResultsPtr != 0) {
    atomicChunkFree(activeResultsPtr);
  }

  return violations == 0 && gdtFeasible == 1 ? 1 : 0;
}
