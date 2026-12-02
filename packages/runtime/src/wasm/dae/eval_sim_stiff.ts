// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  UnmanagedFloat64Array,
  UnmanagedInt32Array,
  atomicChunkAlloc,
  atomicChunkFree,
} from "../core/array";
import { luFactor, luSolve } from "../solvers/matrix";
import { getBdfAlpha0, getBdfErrorConst } from "../solvers/bdf";
import {
  radau5_factor_decoupled,
  radau5_stage_residual,
  radau5_newton_solve_and_update,
  radau5_error_estimate,
} from "../solvers/radau_iia";
import { sim_evalFlatBytecode } from "./eval";
import { recordTrajRow, processStepEvents, evalBytecodeRhs, computeBytecodeJacobian } from "./eval_sim_loop";

/**
 * Adaptive Variable-Order (1..5) BDF Stiff ODE/DAE Solver executing directly over `sim_evalFlatBytecode`
 * in WebAssembly linear memory with Nordsieck history extrapolation and polynomial dense output.
 */
export function sim_runBdfAdaptiveLoop(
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
  trajOutPtr: usize,
  atolIn: f64,
  rtolIn: f64,
  sysTablePtr: usize,
  sysScratchPtr: usize,
  eventCtxPtr: usize
): void {
  let atol = atolIn > 0.0 ? atolIn : 1e-7;
  let rtol = rtolIn > 0.0 ? rtolIn : 1e-7;

  let env = changetype<UnmanagedFloat64Array>(envPtr);
  let traj = changetype<UnmanagedFloat64Array>(trajOutPtr);
  let stateIds = changetype<UnmanagedInt32Array>(stateIdsPtr);
  let derivIds = changetype<UnmanagedInt32Array>(derivIdsPtr);
  let outIds = changetype<UnmanagedInt32Array>(outIdsPtr);

  if (numStates <= 0) {
    for (let s: i32 = 0; s < steps; ++s) {
      let t_s = startTime + (s as f64) * dt;
      let nextTime = startTime + ((s + 1) as f64) * dt;
      if (timeId >= 0) env[timeId] = nextTime;
      sim_evalFlatBytecode(daePtr, bytecodePtr, bytecodeLen, litPtr, envPtr, true, sysTablePtr, sysScratchPtr);
      let stopZeno = eventCtxPtr != 0
        ? processStepEvents(eventCtxPtr, daePtr, bytecodePtr, bytecodeLen, litPtr, envPtr, timeId, sysTablePtr, sysScratchPtr, t_s, nextTime)
        : false;
      recordTrajRow(traj, trajOutPtr, s + 1, outIds, numOuts, env);
      if (stopZeno) break;
    }
    return;
  }

  let n = numStates;
  let nU = n as usize;
  let pivSize = ((nU * 4 + 7) & ~7);
  // Layout: hist[6*n] + histWork[6*n] + yCand[n] + fVal[n] + fBase[n] + fPert[n] + res[n] + dy[n] + scale[n] + luScratch[n] + J[n*n] + M[n*n] + piv[n]
  let vecCount: usize = 20;
  let totalBytes = (vecCount * nU + 2 * nU * nU) * 8 + pivSize + 64;
  let workPtr = atomicChunkAlloc(totalBytes as u32) as usize;
  if (workPtr == 0) return;

  let histPtr = workPtr;
  let histWorkPtr = histPtr + 6 * nU * 8;
  let yCandPtr = histWorkPtr + 6 * nU * 8;
  let fValPtr = yCandPtr + nU * 8;
  let fBasePtr = fValPtr + nU * 8;
  let fPertPtr = fBasePtr + nU * 8;
  let resPtr = fPertPtr + nU * 8;
  let dyPtr = resPtr + nU * 8;
  let scalePtr = dyPtr + nU * 8;
  let luScratchPtr = scalePtr + nU * 8;
  let jPtr = luScratchPtr + nU * 8;
  let mPtr = jPtr + nU * nU * 8;
  let pivPtr = mPtr + nU * nU * 8;

  let hist = changetype<UnmanagedFloat64Array>(histPtr);
  let histWork = changetype<UnmanagedFloat64Array>(histWorkPtr);
  let yCand = changetype<UnmanagedFloat64Array>(yCandPtr);
  let fVal = changetype<UnmanagedFloat64Array>(fValPtr);
  let fBase = changetype<UnmanagedFloat64Array>(fBasePtr);
  let res = changetype<UnmanagedFloat64Array>(resPtr);
  let jArr = changetype<UnmanagedFloat64Array>(jPtr);
  let mArr = changetype<UnmanagedFloat64Array>(mPtr);

  let h: f64 = dt > 0.0 ? Math.min(dt, 1e-2) : 1e-3;
  if (dt > 0.0 && h < dt * 0.1) h = dt;
  let minStep: f64 = 1e-13 * (1.0 + Math.abs(startTime));
  let totalStop: f64 = startTime + (steps as f64) * dt;
  let maxStep: f64 = Math.abs(totalStop - startTime);
  if (maxStep <= 0.0) maxStep = 1e6;

  // Initialize Nordsieck history row 0 and row 1 at t = startTime
  for (let i: i32 = 0; i < n; i++) {
    let sId = stateIds[i];
    let dId = derivIds[i];
    hist[i] = sId >= 0 ? env[sId] : 0.0;
    hist[n + i] = h * (dId >= 0 ? env[dId] : 0.0);
  }

  let order: u32 = 1;
  let maxOrder: u32 = 5;
  let acceptedCount: u32 = 0;
  let t_sim: f64 = startTime;
  let s: i32 = 0;
  let maxIters: i32 = steps * 2000 + 50000;
  let iterCount: i32 = 0;
  let hPrev: f64 = h;

  while (s < steps && iterCount < maxIters) {
    iterCount++;

    if (t_sim >= totalStop - 1e-14) {
      while (s < steps) {
        recordTrajRow(traj, trajOutPtr, s + 1, outIds, numOuts, env);
        s++;
      }
      break;
    }

    if (t_sim + h > totalStop) h = totalStop - t_sim;
    if (h < minStep) h = minStep;

    // Rescale Nordsieck history if step size changed
    if (Math.abs(h - hPrev) > 1e-15 * hPrev && hPrev > 0.0) {
      let r = h / hPrev;
      let rPow = r;
      for (let k: u32 = 1; k <= order; k++) {
        let rowOff = (k as i32) * n;
        for (let i: i32 = 0; i < n; i++) {
          hist[rowOff + i] *= rPow;
        }
        rPow *= r;
      }
      hPrev = h;
    }

    // Copy hist -> histWork and Pascal-triangle predict
    memory.copy(histWorkPtr, histPtr, 6 * nU * 8);
    for (let k: i32 = order as i32; k >= 1; k--) {
      for (let j: i32 = k; j <= (order as i32); j++) {
        let srcRow = j * n;
        let dstRow = (j - 1) * n;
        for (let i: i32 = 0; i < n; i++) {
          histWork[dstRow + i] += histWork[srcRow + i];
        }
      }
    }

    for (let i: i32 = 0; i < n; i++) {
      yCand[i] = histWork[i];
    }

    let t_next = t_sim + h;
    let alpha0 = getBdfAlpha0(order);
    let h_alpha0 = h / alpha0;

    let newtonConverged = false;
    let jacFactored = false;
    let maxNewtonIter: i32 = 15;

    for (let nIter: i32 = 0; nIter < maxNewtonIter; nIter++) {
      evalBytecodeRhs(
        daePtr, bytecodePtr, bytecodeLen, litPtr, envPtr, env, stateIds, derivIds,
        n, timeId, t_next, yCandPtr, fValPtr, sysTablePtr, sysScratchPtr
      );

      let maxScaledRes: f64 = 0.0;
      for (let i: i32 = 0; i < n; i++) {
        let gVal = (yCand[i] - histWork[i]) - (h * fVal[i] - histWork[n + i]) / alpha0;
        res[i] = -gVal;
        let sc = atol + rtol * Math.abs(yCand[i]);
        let ratio = Math.abs(gVal) / sc;
        if (!isFinite(ratio)) {
          maxScaledRes = 1e30;
          break;
        }
        if (ratio > maxScaledRes) maxScaledRes = ratio;
      }

      if (maxScaledRes < 1e-2) {
        newtonConverged = true;
        break;
      }

      if (!jacFactored || nIter == 3 || nIter == 8) {
        memory.copy(fBasePtr, fValPtr, nU * 8);
        computeBytecodeJacobian(
          daePtr, bytecodePtr, bytecodeLen, litPtr, envPtr, env, stateIds, derivIds,
          n, timeId, t_next, yCandPtr, fBasePtr, fPertPtr, jPtr, sysTablePtr, sysScratchPtr
        );
        for (let r: i32 = 0; r < n; r++) {
          for (let c: i32 = 0; c < n; c++) {
            let idx = r * n + c;
            mArr[idx] = (r == c ? 1.0 : 0.0) - h_alpha0 * jArr[idx];
          }
        }
        if (!luFactor(mPtr as u32, pivPtr as u32, scalePtr as u32, n as u32)) {
          jacFactored = false;
          break;
        }
        jacFactored = true;
      }

      luSolve(mPtr as u32, pivPtr as u32, scalePtr as u32, resPtr as u32, luScratchPtr as u32, n as u32);
      let maxDelta: f64 = 0.0;
      for (let i: i32 = 0; i < n; i++) {
        let d = res[i];
        if (!isFinite(d)) {
          maxDelta = 1e30;
          break;
        }
        yCand[i] += d;
        let sc = atol + rtol * Math.abs(yCand[i]);
        let ratio = Math.abs(d) / sc;
        if (ratio > maxDelta) maxDelta = ratio;
      }
      if (maxDelta < 1e-2) {
        newtonConverged = true;
        break;
      }
    }

    if (!newtonConverged) {
      h = Math.max(minStep, h * 0.25);
      order = 1;
      continue;
    }

    // Evaluate final f at yCand
    evalBytecodeRhs(
      daePtr, bytecodePtr, bytecodeLen, litPtr, envPtr, env, stateIds, derivIds,
      n, timeId, t_next, yCandPtr, fValPtr, sysTablePtr, sysScratchPtr
    );

    // Local truncation error estimate
    let errConst = getBdfErrorConst(order);
    let errSqSum: f64 = 0.0;
    for (let i: i32 = 0; i < n; i++) {
      let delta = yCand[i] - histWork[i];
      let sc = atol + rtol * Math.abs(yCand[i]);
      let ratio = (errConst * Math.abs(delta)) / sc;
      errSqSum += ratio * ratio;
    }
    let errNorm = Math.sqrt(errSqSum / (n as f64));

    if (errNorm <= 1.0) {
      // Update Nordsieck history
      for (let i: i32 = 0; i < n; i++) {
        let yFinal = yCand[i];
        let delta = yFinal - histWork[i];
        hist[i] = yFinal;
        hist[n + i] = h * fVal[i];
        if (order == 2) {
          hist[2 * n + i] = histWork[2 * n + i] + delta * (1.0 / 3.0);
        } else if (order == 3) {
          hist[2 * n + i] = histWork[2 * n + i] + delta * (6.0 / 11.0);
          hist[3 * n + i] = histWork[3 * n + i] + delta * (1.0 / 11.0);
        } else if (order == 4) {
          hist[2 * n + i] = histWork[2 * n + i] + delta * (7.0 / 10.0);
          hist[3 * n + i] = histWork[3 * n + i] + delta * (1.0 / 5.0);
          hist[4 * n + i] = histWork[4 * n + i] + delta * (1.0 / 50.0);
        } else if (order >= 5) {
          hist[2 * n + i] = histWork[2 * n + i] + delta * (225.0 / 274.0);
          hist[3 * n + i] = histWork[3 * n + i] + delta * (85.0 / 274.0);
          hist[4 * n + i] = histWork[4 * n + i] + delta * (15.0 / 274.0);
          hist[5 * n + i] = histWork[5 * n + i] + delta * (1.0 / 274.0);
        }
      }

      // Nordsieck polynomial dense output for communication points in (t_sim, t_next]
      while (s < steps) {
        let t_out = startTime + ((s + 1) as f64) * dt;
        if (t_out > t_next + 1e-14) break;
        let theta = h > 1e-15 ? (t_out - t_next) / h : 0.0; // in [-1, 0]
        if (theta < -1.0) theta = -1.0;
        if (theta > 0.0) theta = 0.0;

        for (let i: i32 = 0; i < n; i++) {
          let val = hist[i];
          let tPow = theta;
          for (let k: u32 = 1; k <= order; k++) {
            val += hist[(k as i32) * n + i] * tPow;
            tPow *= theta;
          }
          let sId = stateIds[i];
          if (sId >= 0) env[sId] = val;
        }
        if (timeId >= 0) env[timeId] = t_out;
        sim_evalFlatBytecode(daePtr, bytecodePtr, bytecodeLen, litPtr, envPtr, true, sysTablePtr, sysScratchPtr);
        recordTrajRow(traj, trajOutPtr, s + 1, outIds, numOuts, env);
        s++;
      }

      // Sync env to accepted state at t_next
      for (let i: i32 = 0; i < n; i++) {
        let sId = stateIds[i];
        if (sId >= 0) env[sId] = hist[i];
      }
      if (timeId >= 0) env[timeId] = t_next;
      sim_evalFlatBytecode(daePtr, bytecodePtr, bytecodeLen, litPtr, envPtr, true, sysTablePtr, sysScratchPtr);

      if (eventCtxPtr != 0) {
        let stopZeno = processStepEvents(
          eventCtxPtr, daePtr, bytecodePtr, bytecodeLen, litPtr, envPtr, timeId,
          sysTablePtr, sysScratchPtr, t_sim, t_next
        );
        if (stopZeno) break;
      }

      t_sim = t_next;
      acceptedCount++;

      // Order & step-size adaptation
      if (acceptedCount > 3 && order < maxOrder && errNorm < 0.2) {
        order++;
      } else if (order > 1 && errNorm > 0.8) {
        order--;
      }

      let safeErr = Math.max(errNorm, 1e-4);
      let exp = -1.0 / ((order + 1) as f64);
      let factor = 0.9 * Math.pow(safeErr, exp);
      if (factor > 2.0) factor = 2.0;
      if (factor < 0.2) factor = 0.2;
      h = Math.min(maxStep, Math.max(minStep, h * factor));
    } else {
      // Step rejected: restore env to hist[0] and shrink step
      for (let i: i32 = 0; i < n; i++) {
        let sId = stateIds[i];
        if (sId >= 0) env[sId] = hist[i];
      }
      if (timeId >= 0) env[timeId] = t_sim;
      let safeErr = Math.max(errNorm, 1e-4);
      let exp = -1.0 / ((order + 1) as f64);
      let factor = 0.9 * Math.pow(safeErr, exp);
      if (factor > 0.5) factor = 0.5;
      if (factor < 0.1) factor = 0.1;
      h = Math.max(minStep, h * factor);
    }
  }

  sim_evalFlatBytecode(daePtr, bytecodePtr, bytecodeLen, litPtr, envPtr, true, sysTablePtr, sysScratchPtr);
  atomicChunkFree(workPtr);
}

/**
 * Adaptive 3-Stage Order-5 Radau IIA Stiff ODE/DAE Solver executing directly over `sim_evalFlatBytecode`
 * and `radau_iia.ts` linear-memory kernels with cubic collocation dense output.
 */
export function sim_runRadau5AdaptiveLoop(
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
  trajOutPtr: usize,
  atolIn: f64,
  rtolIn: f64,
  sysTablePtr: usize,
  sysScratchPtr: usize,
  eventCtxPtr: usize
): void {
  let atol = atolIn > 0.0 ? atolIn : 1e-7;
  let rtol = rtolIn > 0.0 ? rtolIn : 1e-7;

  let env = changetype<UnmanagedFloat64Array>(envPtr);
  let traj = changetype<UnmanagedFloat64Array>(trajOutPtr);
  let stateIds = changetype<UnmanagedInt32Array>(stateIdsPtr);
  let derivIds = changetype<UnmanagedInt32Array>(derivIdsPtr);
  let outIds = changetype<UnmanagedInt32Array>(outIdsPtr);

  if (numStates <= 0) {
    for (let s: i32 = 0; s < steps; ++s) {
      let t_s = startTime + (s as f64) * dt;
      let nextTime = startTime + ((s + 1) as f64) * dt;
      if (timeId >= 0) env[timeId] = nextTime;
      sim_evalFlatBytecode(daePtr, bytecodePtr, bytecodeLen, litPtr, envPtr, true, sysTablePtr, sysScratchPtr);
      let stopZeno = eventCtxPtr != 0
        ? processStepEvents(eventCtxPtr, daePtr, bytecodePtr, bytecodeLen, litPtr, envPtr, timeId, sysTablePtr, sysScratchPtr, t_s, nextTime)
        : false;
      recordTrajRow(traj, trajOutPtr, s + 1, outIds, numOuts, env);
      if (stopZeno) break;
    }
    return;
  }

  let n = numStates;
  let nU = n as usize;
  let pivSize = ((nU * 4 + 7) & ~7);
  // Radau5 stage points: c0 = (4 - sqrt(6))/10, c1 = (4 + sqrt(6))/10, c2 = 1.0
  const C0: f64 = 0.1550510257216822;
  const C1: f64 = 0.6449489742783178;
  const C2: f64 = 1.0;

  // Scratch allocation:
  // Matrices (each n*n*8): M, J, MatReal, Ar, Ai => 5 * n * n * 8
  // Vectors (each n*8): y0, f0, fPert, yStage, z(3*n), fAll(3*n), r(3*n), scaleReal, solveScratch(5*n), errScratch(3*n), outNorms(2 doubles) => 20 * n * 8 + 16
  // Int/Byte: pivReal(pivSize), pivComplex(pivSize), errFlags(n)
  let totalBytes = (5 * nU * nU + 20 * nU) * 8 + 2 * pivSize + nU + 128;
  let workPtr = atomicChunkAlloc(totalBytes as u32) as usize;
  if (workPtr == 0) return;

  let mPtr = workPtr;
  let jPtr = mPtr + nU * nU * 8;
  let matRealPtr = jPtr + nU * nU * 8;
  let arPtr = matRealPtr + nU * nU * 8;
  let aiPtr = arPtr + nU * nU * 8;

  let y0Ptr = aiPtr + nU * nU * 8;
  let f0Ptr = y0Ptr + nU * 8;
  let fPertPtr = f0Ptr + nU * 8;
  let yStagePtr = fPertPtr + nU * 8;
  let zPtr = yStagePtr + nU * 8;
  let fAllPtr = zPtr + 3 * nU * 8;
  let rPtr = fAllPtr + 3 * nU * 8;
  let scaleRealPtr = rPtr + 3 * nU * 8;
  let solveScratchPtr = scaleRealPtr + nU * 8; // 5*n*8 (also usable as errScratch 3*n*8 + n)
  let outNormsPtr = solveScratchPtr + 5 * nU * 8;
  let pivRealPtr = outNormsPtr + 16;
  let pivComplexPtr = pivRealPtr + pivSize;

  // Initialize identity mass matrix M = I
  let mArr = changetype<UnmanagedFloat64Array>(mPtr);
  for (let i: i32 = 0; i < n; i++) {
    mArr[i * n + i] = 1.0;
  }

  let y0 = changetype<UnmanagedFloat64Array>(y0Ptr);
  let yStage = changetype<UnmanagedFloat64Array>(yStagePtr);
  let zArr = changetype<UnmanagedFloat64Array>(zPtr);
  for (let i: i32 = 0; i < n; i++) {
    let sId = stateIds[i];
    y0[i] = sId >= 0 ? env[sId] : 0.0;
  }

  let t_sim: f64 = startTime;
  let h: f64 = dt > 0.0 ? dt : 1e-3;
  let minStep: f64 = 1e-13 * (1.0 + Math.abs(startTime));
  let totalStop: f64 = startTime + (steps as f64) * dt;
  let maxStep: f64 = Math.abs(totalStop - startTime);
  if (maxStep <= 0.0) maxStep = 1e6;

  let s: i32 = 0;
  let maxIters: i32 = steps * 2000 + 50000;
  let iterCount: i32 = 0;

  while (s < steps && iterCount < maxIters) {
    iterCount++;

    if (t_sim >= totalStop - 1e-14) {
      while (s < steps) {
        recordTrajRow(traj, trajOutPtr, s + 1, outIds, numOuts, env);
        s++;
      }
      break;
    }

    if (t_sim + h > totalStop) h = totalStop - t_sim;
    if (h < minStep) h = minStep;

    evalBytecodeRhs(
      daePtr, bytecodePtr, bytecodeLen, litPtr, envPtr, env, stateIds, derivIds,
      n, timeId, t_sim, y0Ptr, f0Ptr, sysTablePtr, sysScratchPtr
    );
    computeBytecodeJacobian(
      daePtr, bytecodePtr, bytecodeLen, litPtr, envPtr, env, stateIds, derivIds,
      n, timeId, t_sim, y0Ptr, f0Ptr, fPertPtr, jPtr, sysTablePtr, sysScratchPtr
    );

    if (radau5_factor_decoupled(n, h, mPtr, jPtr, matRealPtr, pivRealPtr, scaleRealPtr, arPtr, aiPtr, pivComplexPtr) == 0) {
      h = Math.max(minStep, h * 0.25);
      continue;
    }

    // Zero-initialize stage increments Z = [z0, z1, z2]
    memory.fill(zPtr, 0, 3 * nU * 8);

    let newtonOk = false;
    for (let kIter: i32 = 0; kIter < 10; kIter++) {
      // Evaluate 3 stage RHS values
      for (let i: i32 = 0; i < n; i++) yStage[i] = y0[i] + zArr[i];
      evalBytecodeRhs(
        daePtr, bytecodePtr, bytecodeLen, litPtr, envPtr, env, stateIds, derivIds,
        n, timeId, t_sim + C0 * h, yStagePtr, fAllPtr, sysTablePtr, sysScratchPtr
      );

      for (let i: i32 = 0; i < n; i++) yStage[i] = y0[i] + zArr[n + i];
      evalBytecodeRhs(
        daePtr, bytecodePtr, bytecodeLen, litPtr, envPtr, env, stateIds, derivIds,
        n, timeId, t_sim + C1 * h, yStagePtr, fAllPtr + nU * 8, sysTablePtr, sysScratchPtr
      );

      for (let i: i32 = 0; i < n; i++) yStage[i] = y0[i] + zArr[2 * n + i];
      evalBytecodeRhs(
        daePtr, bytecodePtr, bytecodeLen, litPtr, envPtr, env, stateIds, derivIds,
        n, timeId, t_sim + C2 * h, yStagePtr, fAllPtr + 2 * nU * 8, sysTablePtr, sysScratchPtr
      );

      radau5_stage_residual(n, h, mPtr, zPtr, fAllPtr, rPtr);
      radau5_newton_solve_and_update(
        n, matRealPtr, pivRealPtr, scaleRealPtr, arPtr, aiPtr, pivComplexPtr,
        rPtr, y0Ptr, zPtr, solveScratchPtr, outNormsPtr
      );

      let maxDelta = load<f64>(outNormsPtr);
      let maxState = load<f64>(outNormsPtr + 8);
      if (!isFinite(maxDelta)) {
        newtonOk = false;
        break;
      }
      if (maxDelta <= 1e-2 * (atol + rtol * maxState)) {
        newtonOk = true;
        break;
      }
    }

    if (!newtonOk) {
      h = Math.max(minStep, h * 0.25);
      continue;
    }

    let errNorm = radau5_error_estimate(
      n, h, mPtr, zPtr, f0Ptr, y0Ptr, matRealPtr, pivRealPtr, scaleRealPtr,
      atol, rtol, solveScratchPtr
    );

    if (errNorm <= 1.0) {
      let t_next = t_sim + h;

      // Degree-3 Lagrange collocation dense output through (0, 0), (C0, z0), (C1, z1), (1, z2)
      const D0 = C0 * (C0 - C1) * (C0 - 1.0);
      const D1 = C1 * (C1 - C0) * (C1 - 1.0);
      const D2 = (1.0 - C0) * (1.0 - C1);

      while (s < steps) {
        let t_out = startTime + ((s + 1) as f64) * dt;
        if (t_out > t_next + 1e-14) break;
        let theta = h > 1e-15 ? (t_out - t_sim) / h : 1.0;
        if (theta < 0.0) theta = 0.0;
        if (theta > 1.0) theta = 1.0;

        let l0 = (theta * (theta - C1) * (theta - 1.0)) / D0;
        let l1 = (theta * (theta - C0) * (theta - 1.0)) / D1;
        let l2 = (theta * (theta - C0) * (theta - C1)) / D2;

        for (let i: i32 = 0; i < n; i++) {
          let val = y0[i] + l0 * zArr[i] + l1 * zArr[n + i] + l2 * zArr[2 * n + i];
          let sId = stateIds[i];
          if (sId >= 0) env[sId] = val;
        }
        if (timeId >= 0) env[timeId] = t_out;
        sim_evalFlatBytecode(daePtr, bytecodePtr, bytecodeLen, litPtr, envPtr, true, sysTablePtr, sysScratchPtr);
        recordTrajRow(traj, trajOutPtr, s + 1, outIds, numOuts, env);
        s++;
      }

      // Advance state (c2 = 1.0 => y_next = y0 + z2)
      for (let i: i32 = 0; i < n; i++) {
        y0[i] = y0[i] + zArr[2 * n + i];
        let sId = stateIds[i];
        if (sId >= 0) env[sId] = y0[i];
      }
      if (timeId >= 0) env[timeId] = t_next;
      sim_evalFlatBytecode(daePtr, bytecodePtr, bytecodeLen, litPtr, envPtr, true, sysTablePtr, sysScratchPtr);

      if (eventCtxPtr != 0) {
        let stopZeno = processStepEvents(
          eventCtxPtr, daePtr, bytecodePtr, bytecodeLen, litPtr, envPtr, timeId,
          sysTablePtr, sysScratchPtr, t_sim, t_next
        );
        if (stopZeno) break;
      }

      t_sim = t_next;
      let safeErr = Math.max(errNorm, 1e-4);
      let factor = 0.9 * Math.pow(safeErr, -0.2);
      if (factor > 4.0) factor = 4.0;
      if (factor < 0.2) factor = 0.2;
      h = Math.min(maxStep, Math.max(minStep, h * factor));
    } else {
      for (let i: i32 = 0; i < n; i++) {
        let sId = stateIds[i];
        if (sId >= 0) env[sId] = y0[i];
      }
      if (timeId >= 0) env[timeId] = t_sim;
      let safeErr = Math.max(errNorm, 1e-4);
      let factor = 0.9 * Math.pow(safeErr, -0.25);
      if (factor > 0.5) factor = 0.5;
      if (factor < 0.1) factor = 0.1;
      h = Math.max(minStep, h * factor);
    }
  }

  sim_evalFlatBytecode(daePtr, bytecodePtr, bytecodeLen, litPtr, envPtr, true, sysTablePtr, sysScratchPtr);
  atomicChunkFree(workPtr);
}




