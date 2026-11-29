// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Coarse-grained C-ABI batch evaluation entrypoints for zero-JS `wasmtime-py`
 * and headless RLVR rollout workers.
 *
 * All functions operate purely in linear memory with zero `@external` host calls.
 */

import { atomicChunkAlloc, atomicChunkFree } from "../core/array";
import { sim_runBytecodeAndScore } from "../dae/eval";
import { cad_assembly_clearance_sweep } from "../cad/wasm_bsp_bvh";
import { cz_is_empty } from "../formal/constrained_zonotope";

export const RLVR_SUMMARY_STRIDE_F64: i32 = 16;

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
  let scratchBytes: usize = (<usize>(numStates > 0 ? numStates : 1)) * 5 * 8;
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
