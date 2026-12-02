// SPDX-License-Identifier: AGPL-3.0-or-later

import { DaeBuilder } from "./builder";
import {
  UnmanagedFloat64Array,
  UnmanagedInt32Array,
  atomicChunkAlloc,
  atomicChunkFree,
} from "../core/array";
import { EventDetector } from "../simulation/events";
import { computeSystemScratchBytes, scanMaxSystemDimension, syncEnvToVarValues, sim_evalFlatBytecode, evalExpr } from "./eval";
import { sim_runBdfAdaptiveLoop, sim_runRadau5AdaptiveLoop } from "./eval_sim_stiff";

@inline
export function recordTrajRow(
  traj: UnmanagedFloat64Array,
  trajOutPtr: usize,
  rowIdx: i32,
  outIds: UnmanagedInt32Array,
  numOuts: i32,
  env: UnmanagedFloat64Array
): void {
  if (trajOutPtr == 0 || numOuts <= 0) return;
  let rowOffset = rowIdx * numOuts;
  for (let i: i32 = 0; i < numOuts; ++i) {
    let oId = outIds[i];
    traj[rowOffset + i] = oId >= 0 ? env[oId] : 0.0;
  }
}

/**
 * Linear-memory zero-crossing event context wrapping `EventDetector` and direct `StringId` ZCF descriptors.
 *
 * `eventDescPtr` layout (`i32` array):
 *   `[0]`: numEvents
 *   `[1]`: outLogPtr (optional `f64` buffer `[count, t0, idx0, t1, idx1, ...]`, or 0)
 *   `[2]`: maxLoggedEvents
 *   `[3 + k*3 .. +2]`: `[kind (0=DAE exprId, 1=StringId), id, direction (0=any, 1=rising, -1=falling)]`
 */
@unmanaged
export class BytecodeEventContext {
  daePtr: u32;
  detectorPtr: u32;
  ownsDetector: u8;
  varCount: u32;
  varStartPtr: usize;
  varEndPtr: usize;
  varInterpPtr: usize;
  strCount: i32;
  strMetaPtr: usize;
  strSignsPtr: usize;
  strStartValsPtr: usize;
  outLogPtr: usize;
  maxLogged: i32;
  loggedCount: i32;
  zenoHit: u8;
}

export function createEventContext(
  daePtr: u32,
  envPtr: usize,
  eventDescPtr: usize,
  eventDetectorPtr: u32
): usize {
  if (eventDescPtr == 0 && eventDetectorPtr == 0) return 0;

  let ctxPtr = atomicChunkAlloc(offsetof<BytecodeEventContext>() as u32) as usize;
  if (ctxPtr == 0) return 0;
  let ctx = changetype<BytecodeEventContext>(ctxPtr);
  ctx.daePtr = daePtr;
  ctx.detectorPtr = eventDetectorPtr;
  ctx.ownsDetector = 0;
  ctx.zenoHit = 0;
  ctx.loggedCount = 0;

  let dae = changetype<DaeBuilder>(daePtr as usize);
  let varCount: u32 = daePtr != 0 ? dae.varCount : 0;
  ctx.varCount = varCount;

  let env = changetype<UnmanagedFloat64Array>(envPtr);

  if (eventDescPtr != 0) {
    let numEvents = load<i32>(eventDescPtr);
    ctx.outLogPtr = load<i32>(eventDescPtr + 4) as usize;
    ctx.maxLogged = load<i32>(eventDescPtr + 8);
    if (ctx.outLogPtr != 0) {
      store<f64>(ctx.outLogPtr, 0.0);
    }

    let strCount: i32 = 0;
    let exprCount: i32 = 0;
    for (let k: i32 = 0; k < numEvents; k++) {
      let base = eventDescPtr + 12 + ((k as usize) * 12);
      let kind = load<i32>(base);
      if (kind == 1) strCount++;
      else if (kind == 0) exprCount++;
    }

    if (exprCount > 0 && ctx.detectorPtr == 0 && daePtr != 0) {
      let detPtr = atomicChunkAlloc(offsetof<EventDetector>() as u32);
      let det = changetype<EventDetector>(detPtr);
      det.init(dae);
      let tmpVarBuf = atomicChunkAlloc((varCount > 0 ? varCount : 1) * 8) as usize;
      syncEnvToVarValues(dae, envPtr, tmpVarBuf);
      for (let k: i32 = 0; k < numEvents; k++) {
        let base = eventDescPtr + 12 + ((k as usize) * 12);
        let kind = load<i32>(base);
        if (kind == 0) {
          let exprId = load<u32>(base + 4);
          let dir = load<i32>(base + 8);
          let initVal = evalExpr(exprId, dae, tmpVarBuf);
          det.addZeroCrossingFunction(exprId, initVal, dir);
        }
      }
      atomicChunkFree(tmpVarBuf);
      ctx.detectorPtr = detPtr;
      ctx.ownsDetector = 1;
    }

    if (strCount > 0) {
      ctx.strCount = strCount;
      ctx.strMetaPtr = atomicChunkAlloc((strCount as u32) * 8) as usize;
      ctx.strSignsPtr = atomicChunkAlloc(strCount as u32) as usize;
      ctx.strStartValsPtr = atomicChunkAlloc((strCount as u32) * 8) as usize;
      let idx: i32 = 0;
      for (let k: i32 = 0; k < numEvents; k++) {
        let base = eventDescPtr + 12 + ((k as usize) * 12);
        if (load<i32>(base) == 1) {
          let sId = load<i32>(base + 4);
          let dir = load<i32>(base + 8);
          store<i32>(ctx.strMetaPtr + ((idx as usize) * 8), sId);
          store<i32>(ctx.strMetaPtr + ((idx as usize) * 8) + 4, dir);
          let v = sId >= 0 ? env[sId] : 0.0;
          store<u8>(ctx.strSignsPtr + (idx as usize), v >= 0.0 ? 1 : 0);
          store<f64>(ctx.strStartValsPtr + ((idx as usize) << 3), v);
          idx++;
        }
      }
    }
  }

  if (ctx.detectorPtr != 0 && daePtr != 0) {
    let bufBytes = (varCount > 0 ? varCount : 1) * 8;
    ctx.varStartPtr = atomicChunkAlloc(bufBytes) as usize;
    ctx.varEndPtr = atomicChunkAlloc(bufBytes) as usize;
    ctx.varInterpPtr = atomicChunkAlloc(bufBytes) as usize;
    syncEnvToVarValues(dae, envPtr, ctx.varStartPtr);
    let det = changetype<EventDetector>(ctx.detectorPtr);
    det.updateZcfSigns(ctx.varStartPtr as u32);
  }

  return ctxPtr;
}

@inline
export function logEventRecord(ctx: BytecodeEventContext, tEvent: f64, zcfIdx: i32): void {
  if (ctx.outLogPtr == 0 || ctx.loggedCount >= ctx.maxLogged) return;
  let slotOff = 8 + ((ctx.loggedCount as usize) * 16);
  store<f64>(ctx.outLogPtr + slotOff, tEvent);
  store<f64>(ctx.outLogPtr + slotOff + 8, zcfIdx as f64);
  ctx.loggedCount++;
  store<f64>(ctx.outLogPtr, ctx.loggedCount as f64);
}

export function processStepEvents(
  ctxPtr: usize,
  daePtr: u32,
  bytecodePtr: usize,
  bytecodeLen: i32,
  litPtr: usize,
  envPtr: usize,
  timeId: i32,
  sysTablePtr: usize,
  sysScratchPtr: usize,
  tPrev: f64,
  tCurr: f64
): bool {
  if (ctxPtr == 0) return false;
  let ctx = changetype<BytecodeEventContext>(ctxPtr);
  let env = changetype<UnmanagedFloat64Array>(envPtr);

  // 1. DAE EventDetector zero-crossing functions
  if (ctx.detectorPtr != 0 && daePtr != 0) {
    let dae = changetype<DaeBuilder>(daePtr as usize);
    let det = changetype<EventDetector>(ctx.detectorPtr);
    syncEnvToVarValues(dae, envPtr, ctx.varEndPtr);
    let zcfIdx = det.checkZeroCrossings(ctx.varEndPtr as u32);
    if (zcfIdx >= 0) {
      let tEvent = det.localizeEventBrent(
        zcfIdx as u32,
        ctx.varStartPtr as u32,
        ctx.varEndPtr as u32,
        ctx.varInterpPtr as u32,
        tPrev,
        tCurr,
        1e-10
      );
      logEventRecord(ctx, tEvent, zcfIdx);
      if (det.checkZenoLimit(tEvent)) {
        ctx.zenoHit = 1;
      }
      if (timeId >= 0) {
        env[timeId] = tEvent;
      }
      sim_evalFlatBytecode(daePtr, bytecodePtr, bytecodeLen, litPtr, envPtr, true, sysTablePtr, sysScratchPtr);
      syncEnvToVarValues(dae, envPtr, ctx.varInterpPtr);
      det.updateZcfSigns(ctx.varInterpPtr as u32);
      if (timeId >= 0) {
        env[timeId] = tCurr;
      }
      sim_evalFlatBytecode(daePtr, bytecodePtr, bytecodeLen, litPtr, envPtr, true, sysTablePtr, sysScratchPtr);
      syncEnvToVarValues(dae, envPtr, ctx.varEndPtr);
      det.updateZcfSigns(ctx.varEndPtr as u32);
    }
    memory.copy(ctx.varStartPtr, ctx.varEndPtr, ((ctx.varCount > 0 ? ctx.varCount : 1) as usize) * 8);
  }

  // 2. Direct StringId ZCF descriptors
  if (ctx.strCount > 0) {
    for (let k: i32 = 0; k < ctx.strCount; k++) {
      let sId = load<i32>(ctx.strMetaPtr + ((k as usize) * 8));
      let dir = load<i32>(ctx.strMetaPtr + ((k as usize) * 8) + 4);
      let vEnd = sId >= 0 ? env[sId] : 0.0;
      let vStart = load<f64>(ctx.strStartValsPtr + ((k as usize) << 3));
      let prevSign = load<u8>(ctx.strSignsPtr + (k as usize));
      let currSign: u8 = vEnd >= 0.0 ? 1 : 0;

      if (currSign != prevSign) {
        let rising = prevSign == 0 && currSign == 1;
        let falling = prevSign == 1 && currSign == 0;
        if (dir == 0 || (dir == 1 && rising) || (dir == -1 && falling)) {
          let dv = vEnd - vStart;
          let alpha = Math.abs(dv) > 1e-15 ? -vStart / dv : 0.5;
          if (alpha < 0.0) alpha = 0.0;
          if (alpha > 1.0) alpha = 1.0;
          let tEvent = tPrev + alpha * (tCurr - tPrev);
          logEventRecord(ctx, tEvent, k);
        }
        store<u8>(ctx.strSignsPtr + (k as usize), currSign);
      }
      store<f64>(ctx.strStartValsPtr + ((k as usize) << 3), vEnd);
    }
  }

  return ctx.zenoHit != 0;
}

export function destroyEventContext(ctxPtr: usize): void {
  if (ctxPtr == 0) return;
  let ctx = changetype<BytecodeEventContext>(ctxPtr);
  if (ctx.ownsDetector != 0 && ctx.detectorPtr != 0) {
    atomicChunkFree(ctx.detectorPtr as usize);
  }
  if (ctx.varStartPtr != 0) atomicChunkFree(ctx.varStartPtr);
  if (ctx.varEndPtr != 0) atomicChunkFree(ctx.varEndPtr);
  if (ctx.varInterpPtr != 0) atomicChunkFree(ctx.varInterpPtr);
  if (ctx.strMetaPtr != 0) atomicChunkFree(ctx.strMetaPtr);
  if (ctx.strSignsPtr != 0) atomicChunkFree(ctx.strSignsPtr);
  if (ctx.strStartValsPtr != 0) atomicChunkFree(ctx.strStartValsPtr);
  atomicChunkFree(ctxPtr);
}

/**
 * Executes a full continuous/hybrid ODE/DAE integration loop directly in WebAssembly linear memory
 * without host context-switching or intermediate array allocations.
 *
 * Solver modes (`solverKind`):
 *   - `0`: Forward Euler
 *   - `1`: Classic RK4
 *   - `2`: Tsitouras 5(4) Adaptive RK (Tsit5) with Hermite dense output
 *   - `3`: Adaptive Variable-Order (1..5) BDF Stiff Solver with Nordsieck dense output
 *   - `4`: Adaptive 3-Stage Order-5 Radau IIA Stiff Solver with collocation dense output
 */
export function sim_runBytecodeSimulationLoop(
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
  rk4ScratchPtr: usize,
  atol: f64,
  rtol: f64,
  sysTablePtr: usize = 0,
  eventDescPtr: usize = 0,
  eventDetectorPtr: u32 = 0
): void {
  if (atol <= 0.0) atol = 1e-7;
  if (rtol <= 0.0) rtol = 1e-7;
  if (bytecodePtr == 0 || envPtr == 0 || bytecodeLen <= 0 || steps < 0) return;

  let env = changetype<UnmanagedFloat64Array>(envPtr);
  let traj = changetype<UnmanagedFloat64Array>(trajOutPtr);
  let stateIds = changetype<UnmanagedInt32Array>(stateIdsPtr);
  let derivIds = changetype<UnmanagedInt32Array>(derivIdsPtr);
  let outIds = changetype<UnmanagedInt32Array>(outIdsPtr);

  let dae = changetype<DaeBuilder>(daePtr as usize);
  let maxSysN = scanMaxSystemDimension(bytecodePtr, bytecodeLen, sysTablePtr);
  let sysScratchPtr: usize = 0;
  if (maxSysN > 0) {
    let varCount: u32 = daePtr != 0 ? dae.varCount : 1;
    sysScratchPtr = atomicChunkAlloc(computeSystemScratchBytes(maxSysN, varCount)) as usize;
  }

  // Initialize time and evaluate blocks at t = startTime
  if (timeId >= 0) {
    env[timeId] = startTime;
  }
  sim_evalFlatBytecode(daePtr, bytecodePtr, bytecodeLen, litPtr, envPtr, true, sysTablePtr, sysScratchPtr);

  // Record initial step 0
  recordTrajRow(traj, trajOutPtr, 0, outIds, numOuts, env);

  let eventCtxPtr = createEventContext(daePtr, envPtr, eventDescPtr, eventDetectorPtr);

  if (solverKind == 2) {
    // ── Tsitouras 5(4) Adaptive Runge-Kutta (Tsit5) ──
    sim_runTsit5AdaptiveLoop(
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
      trajOutPtr,
      rk4ScratchPtr,
      atol,
      rtol,
      sysTablePtr,
      sysScratchPtr,
      eventCtxPtr
    );
    destroyEventContext(eventCtxPtr);
    if (sysScratchPtr != 0) atomicChunkFree(sysScratchPtr);
    return;
  }

  if (solverKind == 3) {
    // ── Adaptive Variable-Order (1..5) BDF Stiff Solver ──
    sim_runBdfAdaptiveLoop(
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
      trajOutPtr,
      atol,
      rtol,
      sysTablePtr,
      sysScratchPtr,
      eventCtxPtr
    );
    destroyEventContext(eventCtxPtr);
    if (sysScratchPtr != 0) atomicChunkFree(sysScratchPtr);
    return;
  }

  if (solverKind == 4) {
    // ── Adaptive 3-Stage Order-5 Radau IIA Stiff Solver ──
    sim_runRadau5AdaptiveLoop(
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
      trajOutPtr,
      atol,
      rtol,
      sysTablePtr,
      sysScratchPtr,
      eventCtxPtr
    );
    destroyEventContext(eventCtxPtr);
    if (sysScratchPtr != 0) atomicChunkFree(sysScratchPtr);
    return;
  }

  // Pre-calculate RK4 scratch pointers if RK4
  let ownRk4Alloc = false;
  let rk4WorkPtr = rk4ScratchPtr;
  if (solverKind != 0 && rk4WorkPtr == 0 && numStates > 0) {
    rk4WorkPtr = atomicChunkAlloc((5 * (numStates as u32)) * 8) as usize;
    ownRk4Alloc = true;
  }
  let y0 = changetype<UnmanagedFloat64Array>(rk4WorkPtr);
  let k1 = changetype<UnmanagedFloat64Array>(rk4WorkPtr + (numStates as usize) * 8);
  let k2 = changetype<UnmanagedFloat64Array>(rk4WorkPtr + (2 * numStates as usize) * 8);
  let k3 = changetype<UnmanagedFloat64Array>(rk4WorkPtr + (3 * numStates as usize) * 8);
  let k4 = changetype<UnmanagedFloat64Array>(rk4WorkPtr + (4 * numStates as usize) * 8);
  let halfDt = 0.5 * dt;
  let dt6 = dt / 6.0;

  for (let s: i32 = 0; s < steps; ++s) {
    let t_s = startTime + (s as f64) * dt;
    let nextTime = startTime + ((s + 1) as f64) * dt;

    if (solverKind == 0) {
      // ── Forward Euler ──
      for (let i: i32 = 0; i < numStates; ++i) {
        let sId = stateIds[i];
        let dId = derivIds[i];
        if (sId >= 0 && dId >= 0) {
          env[sId] += dt * env[dId];
        }
      }

      if (timeId >= 0) {
        env[timeId] = nextTime;
      }
      sim_evalFlatBytecode(daePtr, bytecodePtr, bytecodeLen, litPtr, envPtr, true, sysTablePtr, sysScratchPtr);
    } else {
      // ── Runge-Kutta 4 (RK4) ──
      for (let i: i32 = 0; i < numStates; ++i) {
        let sId = stateIds[i];
        let dId = derivIds[i];
        y0[i] = sId >= 0 ? env[sId] : 0.0;
        k1[i] = dId >= 0 ? env[dId] : 0.0;
      }

      for (let i: i32 = 0; i < numStates; ++i) {
        let sId = stateIds[i];
        if (sId >= 0) env[sId] = y0[i] + halfDt * k1[i];
      }
      if (timeId >= 0) env[timeId] = t_s + halfDt;
      sim_evalFlatBytecode(daePtr, bytecodePtr, bytecodeLen, litPtr, envPtr, true, sysTablePtr, sysScratchPtr);
      for (let i: i32 = 0; i < numStates; ++i) {
        let dId = derivIds[i];
        k2[i] = dId >= 0 ? env[dId] : 0.0;
      }

      for (let i: i32 = 0; i < numStates; ++i) {
        let sId = stateIds[i];
        if (sId >= 0) env[sId] = y0[i] + halfDt * k2[i];
      }
      sim_evalFlatBytecode(daePtr, bytecodePtr, bytecodeLen, litPtr, envPtr, true, sysTablePtr, sysScratchPtr);
      for (let i: i32 = 0; i < numStates; ++i) {
        let dId = derivIds[i];
        k3[i] = dId >= 0 ? env[dId] : 0.0;
      }

      for (let i: i32 = 0; i < numStates; ++i) {
        let sId = stateIds[i];
        if (sId >= 0) env[sId] = y0[i] + dt * k3[i];
      }
      if (timeId >= 0) env[timeId] = nextTime;
      sim_evalFlatBytecode(daePtr, bytecodePtr, bytecodeLen, litPtr, envPtr, true, sysTablePtr, sysScratchPtr);
      for (let i: i32 = 0; i < numStates; ++i) {
        let dId = derivIds[i];
        k4[i] = dId >= 0 ? env[dId] : 0.0;
      }

      for (let i: i32 = 0; i < numStates; ++i) {
        let sId = stateIds[i];
        if (sId >= 0) env[sId] = y0[i] + dt6 * (k1[i] + 2.0 * k2[i] + 2.0 * k3[i] + k4[i]);
      }
      sim_evalFlatBytecode(daePtr, bytecodePtr, bytecodeLen, litPtr, envPtr, true, sysTablePtr, sysScratchPtr);
    }

    if (eventCtxPtr != 0) {
      let stopZeno = processStepEvents(
        eventCtxPtr,
        daePtr,
        bytecodePtr,
        bytecodeLen,
        litPtr,
        envPtr,
        timeId,
        sysTablePtr,
        sysScratchPtr,
        t_s,
        nextTime
      );
      recordTrajRow(traj, trajOutPtr, s + 1, outIds, numOuts, env);
      if (stopZeno) break;
    } else {
      recordTrajRow(traj, trajOutPtr, s + 1, outIds, numOuts, env);
    }
  }

  if (ownRk4Alloc && rk4WorkPtr != 0) atomicChunkFree(rk4WorkPtr);
  destroyEventContext(eventCtxPtr);
  if (sysScratchPtr != 0) atomicChunkFree(sysScratchPtr);
}

/**
 * Adaptive Tsitouras 5(4) stepping kernel executing entirely inside linear memory.
 */
export function sim_runTsit5AdaptiveLoop(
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
  scratchPtr: usize,
  atolIn: f64,
  rtolIn: f64,
  sysTablePtr: usize = 0,
  sysScratchPtr: usize = 0,
  eventCtxPtr: usize = 0
): void {
  let atol: f64 = atolIn > 0.0 ? atolIn : 1e-7;
  let rtol: f64 = rtolIn > 0.0 ? rtolIn : 1e-7;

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

  let nU = numStates as usize;
  let ownAlloc = false;
  let workPtr = scratchPtr;
  if (workPtr == 0) {
    workPtr = atomicChunkAlloc((10 * nU * 8) as u32) as usize;
    ownAlloc = true;
  }
  let y0 = changetype<UnmanagedFloat64Array>(workPtr);
  let yNew = changetype<UnmanagedFloat64Array>(workPtr + 2 * nU * 8);
  let k0 = changetype<UnmanagedFloat64Array>(workPtr + 3 * nU * 8);
  let k1 = changetype<UnmanagedFloat64Array>(workPtr + 4 * nU * 8);
  let k2 = changetype<UnmanagedFloat64Array>(workPtr + 5 * nU * 8);
  let k3 = changetype<UnmanagedFloat64Array>(workPtr + 6 * nU * 8);
  let k4 = changetype<UnmanagedFloat64Array>(workPtr + 7 * nU * 8);
  let k5 = changetype<UnmanagedFloat64Array>(workPtr + 8 * nU * 8);
  let k6 = changetype<UnmanagedFloat64Array>(workPtr + 9 * nU * 8);

  for (let i: i32 = 0; i < numStates; ++i) {
    let sId = stateIds[i];
    let dId = derivIds[i];
    y0[i] = sId >= 0 ? env[sId] : 0.0;
    k0[i] = dId >= 0 ? env[dId] : 0.0;
  }

  let t_sim: f64 = startTime;
  let h: f64 = dt > 0.0 ? dt : 1e-3;
  let minStep: f64 = 1e-14 * (1.0 + Math.abs(startTime));
  let totalStop: f64 = startTime + (steps as f64) * dt;
  let maxStep: f64 = Math.abs(totalStop - startTime);
  if (maxStep <= 0.0) maxStep = 1e6;
  let prevErrNorm: f64 = 1.0;
  let s: i32 = 0;
  let maxIters: i32 = steps * 1000 + 50000;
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

    if (t_sim + h > totalStop) {
      h = totalStop - t_sim;
    }
    if (h < minStep) {
      h = minStep;
    }

    // Stage 1 (c1 = 0.161)
    for (let i: i32 = 0; i < numStates; ++i) {
      let sId = stateIds[i];
      if (sId >= 0) env[sId] = y0[i] + h * (0.161 * k0[i]);
    }
    if (timeId >= 0) env[timeId] = t_sim + 0.161 * h;
    sim_evalFlatBytecode(daePtr, bytecodePtr, bytecodeLen, litPtr, envPtr, true, sysTablePtr, sysScratchPtr);
    for (let i: i32 = 0; i < numStates; ++i) {
      let dId = derivIds[i];
      k1[i] = dId >= 0 ? env[dId] : 0.0;
    }

    // Stage 2 (c2 = 0.327)
    for (let i: i32 = 0; i < numStates; ++i) {
      let sId = stateIds[i];
      if (sId >= 0) env[sId] = y0[i] + h * (-0.008480655492356989 * k0[i] + 0.335480655492357 * k1[i]);
    }
    if (timeId >= 0) env[timeId] = t_sim + 0.327 * h;
    sim_evalFlatBytecode(daePtr, bytecodePtr, bytecodeLen, litPtr, envPtr, true, sysTablePtr, sysScratchPtr);
    for (let i: i32 = 0; i < numStates; ++i) {
      let dId = derivIds[i];
      k2[i] = dId >= 0 ? env[dId] : 0.0;
    }

    // Stage 3 (c3 = 0.9)
    for (let i: i32 = 0; i < numStates; ++i) {
      let sId = stateIds[i];
      if (sId >= 0) env[sId] = y0[i] + h * (2.8971530571054935 * k0[i] - 6.359448489975075 * k1[i] + 4.3622954328695815 * k2[i]);
    }
    if (timeId >= 0) env[timeId] = t_sim + 0.9 * h;
    sim_evalFlatBytecode(daePtr, bytecodePtr, bytecodeLen, litPtr, envPtr, true, sysTablePtr, sysScratchPtr);
    for (let i: i32 = 0; i < numStates; ++i) {
      let dId = derivIds[i];
      k3[i] = dId >= 0 ? env[dId] : 0.0;
    }

    // Stage 4 (c4 = 0.9800255409045097)
    for (let i: i32 = 0; i < numStates; ++i) {
      let sId = stateIds[i];
      if (sId >= 0) env[sId] = y0[i] + h * (5.325864828439257 * k0[i] - 11.748883564062828 * k1[i] + 7.495539342889836 * k2[i] - 0.09249506636175525 * k3[i]);
    }
    if (timeId >= 0) env[timeId] = t_sim + 0.9800255409045097 * h;
    sim_evalFlatBytecode(daePtr, bytecodePtr, bytecodeLen, litPtr, envPtr, true, sysTablePtr, sysScratchPtr);
    for (let i: i32 = 0; i < numStates; ++i) {
      let dId = derivIds[i];
      k4[i] = dId >= 0 ? env[dId] : 0.0;
    }

    // Stage 5 (c5 = 1.0)
    for (let i: i32 = 0; i < numStates; ++i) {
      let sId = stateIds[i];
      if (sId >= 0) env[sId] = y0[i] + h * (5.86145544294642 * k0[i] - 12.92096931784711 * k1[i] + 8.159367898576159 * k2[i] - 0.071584973281401 * k3[i] - 0.028269050394068383 * k4[i]);
    }
    if (timeId >= 0) env[timeId] = t_sim + 1.0 * h;
    sim_evalFlatBytecode(daePtr, bytecodePtr, bytecodeLen, litPtr, envPtr, true, sysTablePtr, sysScratchPtr);
    for (let i: i32 = 0; i < numStates; ++i) {
      let dId = derivIds[i];
      k5[i] = dId >= 0 ? env[dId] : 0.0;
    }

    // Candidate new state yNew (5th-order solution)
    for (let i: i32 = 0; i < numStates; ++i) {
      yNew[i] = y0[i] + h * (
        0.09646076681806523 * k0[i] +
        0.01 * k1[i] +
        0.4798896504144996 * k2[i] +
        1.379008574103742 * k3[i] -
        3.290069515436081 * k4[i] +
        2.324710524099774 * k5[i]
      );
      let sId = stateIds[i];
      if (sId >= 0) env[sId] = yNew[i];
    }
    if (timeId >= 0) env[timeId] = t_sim + h;
    sim_evalFlatBytecode(daePtr, bytecodePtr, bytecodeLen, litPtr, envPtr, true, sysTablePtr, sysScratchPtr);
    for (let i: i32 = 0; i < numStates; ++i) {
      let dId = derivIds[i];
      k6[i] = dId >= 0 ? env[dId] : 0.0;
    }

    // Compute normalized embedded error norm
    let errSqSum: f64 = 0.0;
    for (let i: i32 = 0; i < numStates; ++i) {
      let err_i = h * (
        (0.09646076681806523 - 0.09468075576583947) * k0[i] +
        (0.01 - 0.009183565540343252) * k1[i] +
        (0.4798896504144996 - 0.4877705284247616) * k2[i] +
        (1.379008574103742 - 1.234297566930479) * k3[i] +
        (-3.290069515436081 - -2.7077123499835256) * k4[i] +
        (2.324710524099774 - 1.866628418170587) * k5[i] +
        (-1.0 / 66.0) * k6[i]
      );
      let sc_i = atol + rtol * Math.max(Math.abs(y0[i]), Math.abs(yNew[i]));
      let ratio = Math.abs(err_i) / sc_i;
      errSqSum += ratio * ratio;
    }
    let errNorm = Math.sqrt(errSqSum / (numStates as f64));

    if (errNorm <= 1.0) {
      let t_next = t_sim + h;

      // Continuous Hermite dense output for all communication points falling in (t_sim, t_next]
      while (s < steps) {
        let t_out = startTime + ((s + 1) as f64) * dt;
        if (t_out > t_next + 1e-14) {
          break;
        }
        let theta: f64 = h > 1e-15 ? (t_out - t_sim) / h : 1.0;
        if (theta < 0.0) theta = 0.0;
        if (theta > 1.0) theta = 1.0;

        let theta2 = theta * theta;
        let theta3 = theta2 * theta;
        let h00 = 2.0 * theta3 - 3.0 * theta2 + 1.0;
        let h10 = theta3 - 2.0 * theta2 + theta;
        let h01 = -2.0 * theta3 + 3.0 * theta2;
        let h11 = theta3 - theta2;

        for (let i: i32 = 0; i < numStates; ++i) {
          let sId = stateIds[i];
          if (sId >= 0) {
            env[sId] = h00 * y0[i] + h10 * h * k0[i] + h01 * yNew[i] + h11 * h * k6[i];
          }
        }
        if (timeId >= 0) {
          env[timeId] = t_out;
        }
        sim_evalFlatBytecode(daePtr, bytecodePtr, bytecodeLen, litPtr, envPtr, true, sysTablePtr, sysScratchPtr);
        recordTrajRow(traj, trajOutPtr, s + 1, outIds, numOuts, env);
        s++;
      }

      // Advance state to t_next and check zero-crossing events
      t_sim = t_next;
      for (let i: i32 = 0; i < numStates; ++i) {
        y0[i] = yNew[i];
        k0[i] = k6[i]; // FSAL reuse
        let sId = stateIds[i];
        if (sId >= 0) env[sId] = yNew[i];
      }
      if (timeId >= 0) {
        env[timeId] = t_sim;
      }

      if (eventCtxPtr != 0) {
        sim_evalFlatBytecode(daePtr, bytecodePtr, bytecodeLen, litPtr, envPtr, true, sysTablePtr, sysScratchPtr);
        let stopZeno = processStepEvents(
          eventCtxPtr,
          daePtr,
          bytecodePtr,
          bytecodeLen,
          litPtr,
          envPtr,
          timeId,
          sysTablePtr,
          sysScratchPtr,
          t_next - h,
          t_next
        );
        if (stopZeno) break;
      }

      // Gustafsson Predictive PI Step Size Controller:
      let safeErr = Math.max(errNorm, 1e-4);
      let factor: f64 = 0.9 * Math.pow(safeErr, -0.14) * Math.pow(prevErrNorm, 0.08);
      if (factor > 4.0) factor = 4.0;
      if (factor < 0.2) factor = 0.2;
      h = Math.min(maxStep, Math.max(minStep, h * factor));
      prevErrNorm = safeErr;
    } else {
      // Step rejected
      let safeErr = Math.max(errNorm, 1e-4);
      let factor: f64 = 0.9 * Math.pow(safeErr, -0.25);
      if (factor > 0.5) factor = 0.5;
      if (factor < 0.1) factor = 0.1;
      h = Math.max(minStep, h * factor);

      for (let i: i32 = 0; i < numStates; ++i) {
        let sId = stateIds[i];
        if (sId >= 0) env[sId] = y0[i];
      }
      if (timeId >= 0) {
        env[timeId] = t_sim;
      }
    }
  }

  sim_evalFlatBytecode(daePtr, bytecodePtr, bytecodeLen, litPtr, envPtr, true, sysTablePtr, sysScratchPtr);
  if (ownAlloc && workPtr != 0) atomicChunkFree(workPtr);
}

/**
 * Evaluates flat bytecode RHS and fills `fOut[i] = env[derivIds[i]]`.
 */
@inline
export function evalBytecodeRhs(
  daePtr: u32,
  bytecodePtr: usize,
  bytecodeLen: i32,
  litPtr: usize,
  envPtr: usize,
  env: UnmanagedFloat64Array,
  stateIds: UnmanagedInt32Array,
  derivIds: UnmanagedInt32Array,
  numStates: i32,
  timeId: i32,
  tEval: f64,
  yPtr: usize,
  fOutPtr: usize,
  sysTablePtr: usize,
  sysScratchPtr: usize
): void {
  let yArr = changetype<UnmanagedFloat64Array>(yPtr);
  let fArr = changetype<UnmanagedFloat64Array>(fOutPtr);
  for (let i: i32 = 0; i < numStates; i++) {
    let sId = stateIds[i];
    if (sId >= 0) env[sId] = yArr[i];
  }
  if (timeId >= 0) env[timeId] = tEval;
  sim_evalFlatBytecode(daePtr, bytecodePtr, bytecodeLen, litPtr, envPtr, true, sysTablePtr, sysScratchPtr);
  for (let i: i32 = 0; i < numStates; i++) {
    let dId = derivIds[i];
    fArr[i] = dId >= 0 ? env[dId] : 0.0;
  }
}

/**
 * Computes dense numerical Jacobian J[row, col] = df_row / dy_col via finite differences of `sim_evalFlatBytecode`.
 */
export function computeBytecodeJacobian(
  daePtr: u32,
  bytecodePtr: usize,
  bytecodeLen: i32,
  litPtr: usize,
  envPtr: usize,
  env: UnmanagedFloat64Array,
  stateIds: UnmanagedInt32Array,
  derivIds: UnmanagedInt32Array,
  numStates: i32,
  timeId: i32,
  tEval: f64,
  yPtr: usize,
  fBasePtr: usize,
  fPertPtr: usize,
  jPtr: usize,
  sysTablePtr: usize,
  sysScratchPtr: usize
): void {
  let yArr = changetype<UnmanagedFloat64Array>(yPtr);
  let fBase = changetype<UnmanagedFloat64Array>(fBasePtr);
  let fPert = changetype<UnmanagedFloat64Array>(fPertPtr);
  let jArr = changetype<UnmanagedFloat64Array>(jPtr);

  for (let c: i32 = 0; c < numStates; c++) {
    let orig = yArr[c];
    let eps = 1.4901161193847656e-8 * Math.max(1.0, Math.abs(orig));
    yArr[c] = orig + eps;
    evalBytecodeRhs(
      daePtr, bytecodePtr, bytecodeLen, litPtr, envPtr, env, stateIds, derivIds,
      numStates, timeId, tEval, yPtr, fPertPtr, sysTablePtr, sysScratchPtr
    );
    yArr[c] = orig;

    for (let r: i32 = 0; r < numStates; r++) {
      jArr[r * numStates + c] = (fPert[r] - fBase[r]) / eps;
    }
  }
}
