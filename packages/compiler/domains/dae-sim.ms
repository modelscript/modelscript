// SPDX-License-Identifier: AGPL-3.0-or-later
// Standalone Pure-.ms DAE Simulator (RC & Coupled RC Ladder) built on domains/dae-sim-core.ms.
import { alloc, arenaInit } from "../stage0/arena";
import { topoAddEdge, topoNew, topoTarjanScc } from "../std/graph/topology";
import { dualAdd, dualDiv, dualMul, dualNew, dualSub, dualVal, dualDer } from "../std/math/ad/jacobian";
import { newtonStepDense } from "../std/math/newton";
import {
  coreAlgEvalDual,
  coreDaeAlloc,
  coreSimulateCoupledRc2,
  coreSimulateSymbolicDae,
  daeFabs,
} from "./dae-sim-core";

export function daeAlloc(bytes: i32): usize {
  return coreDaeAlloc(bytes);
}

export function algEvalDual(aPtr: usize, exprId: i32, xDualPtr: ptr<i64>): usize {
  return coreAlgEvalDual(aPtr, exprId, xDualPtr);
}

export function simulateSymbolicDae(
  aPtr: usize,
  nVars: i32,
  resEqsPtr: ptr<i32>,
  totalEnvVars: i32,
  initEnvPtr: ptr<f64>,
  prevVarIds: ptr<i32>,
  steps: i32,
  outStates: ptr<f64>
): i32 {
  return coreSimulateSymbolicDae(aPtr, nVars, resEqsPtr, totalEnvVars, initEnvPtr, prevVarIds, steps, outStates);
}

export function simulateCoupledRc2(
  vs: f64,
  r1: f64,
  c1: f64,
  r2: f64,
  c2: f64,
  tEnd: f64,
  steps: i32,
  outStates: ptr<f64>
): i32 {
  return coreSimulateCoupledRc2(vs, r1, c1, r2, c2, tEnd, steps, outStates);
}

// Simulate RC step response: C * dv/dt + (v - vs) / R = 0, v(0) = 0.
// Uses Tarjan SCC BLT check + Backward Euler + Forward-Mode Dual Jacobian + Newton step.
export function simulateRcVoltage(vs: f64, r: f64, c: f64, tEnd: f64, steps: i32): f64 {
  arenaInit(32);

  // BLT structural ordering verification on 2-node incidence graph (i -> v, v causalized)
  let blt: usize = topoNew(2, 4);
  topoAddEdge(blt, 0, 1);
  let scc: ptr<i32> = alloc(8) as ptr<i32>;
  let sccCnt: i32 = topoTarjanScc(blt, scc);
  if (sccCnt != 2) return -1.0;

  let dt: f64 = tEnd / (steps as f64);
  let v: f64 = 0.0;
  let xVec: ptr<f64> = alloc(8) as ptr<f64>;
  let fVec: ptr<f64> = alloc(8) as ptr<f64>;
  let jMat: ptr<f64> = alloc(8) as ptr<f64>;

  for (let s: i32 = 0; s < steps; s++) {
    let vPrev: f64 = v;
    xVec[0] = v;
    for (let it: i32 = 0; it < 6; it++) {
      let vd: usize = dualNew(xVec[0], 1.0);
      let vpd: usize = dualNew(vPrev, 0.0);
      let vsd: usize = dualNew(vs, 0.0);
      let cd: usize = dualNew(c, 0.0);
      let rd: usize = dualNew(r, 0.0);
      let dtd: usize = dualNew(dt, 0.0);

      // F(v) = C * (v - vPrev) / dt + (v - vs) / R
      let capTerm: usize = dualDiv(dualMul(cd, dualSub(vd, vpd)), dtd);
      let resTerm: usize = dualDiv(dualSub(vd, vsd), rd);
      let res: usize = dualAdd(capTerm, resTerm);

      fVec[0] = dualVal(res);
      jMat[0] = dualDer(res);
      if (daeFabs(fVec[0]) < 1.0e-12) break;
      let step: f64 = newtonStepDense(1, xVec, fVec, jMat);
      if (step < 0.0 || step < 1.0e-12) break;
    }
    v = xVec[0];
  }
  return v;
}

export function main(): i32 {
  let v: f64 = simulateRcVoltage(5.0, 1000.0, 0.001, 1.0, 200);
  let coupled: ptr<f64> = alloc(16) as ptr<f64>;
  let scc: i32 = simulateCoupledRc2(5.0, 1000.0, 0.001, 1000.0, 0.001, 1.0, 100, coupled);
  if (scc != 1) return 99;
  let v1: f64 = coupled[0];
  let v2: f64 = coupled[1];
  if (v2 <= 0.0 || v2 >= v1 || v1 >= 5.0) return 98;
  return (v * 10.0 + 0.5) as i32;
}
