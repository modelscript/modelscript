// SPDX-License-Identifier: AGPL-3.0-or-later
// Reusable Pure-.ms Symbolic Multi-State DAE Engine (BLT Tarjan SCC + Forward-Mode Dual AD + Newton).
import {
  alloc,
  arenaAllocThread,
  arenaInit,
  arenaInitThread,
  arenaMarkThread,
  arenaResetThread,
  ThreadArena,
} from "../stage0/arena";
import { colorGraphAddEdge, colorGraphNew, colorGraphSolve } from "../std/graph/coloring";
import { TopoGraph, topoAddEdge, topoNew, topoTarjanScc } from "../std/graph/topology";
import { Dual, dualAdd, dualDiv, dualMul, dualNew, dualSub, dualVal, dualDer } from "../std/math/ad-jacobian";
import {
  ALG_ADD,
  ALG_CONST,
  ALG_DIV,
  ALG_MUL,
  ALG_NEG,
  ALG_SUB,
  ALG_VAR,
  algBin,
  algConst,
  algContainsVar,
  algIsolateVar,
  algNewArena,
  AlgArena,
  AlgNode,
  algVar,
} from "../std/math/algebra";
import { newtonStepDense } from "../std/math/newton";
import {
  poolNew,
  poolResetWorkerArenas,
  poolStealOrPop,
  poolSubmitRange,
  poolWorkerArena,
} from "../std/sync/pool";

export function daeFabs(x: f64): f64 {
  return x < 0.0 ? -x : x;
}

export fn coreDaeAlloc(bytes: i32): usize {
  return alloc(bytes);
}

// Forward-mode Automatic Differentiation evaluation of a symbolic AlgArena AST.
// `xDualPtr` points to `Dual` handles encoded as i64 per varId.
export fn coreAlgEvalDual(aPtr: usize, exprId: i32, xDualPtr: ptr<i64>): usize {
  if (exprId < 0) return dualNew(0.0, 0.0);
  let a: AlgArena = changetype<AlgArena>(aPtr);
  let n: AlgNode = changetype<AlgNode>(a.nodesPtr + ((exprId * sizeof(AlgNode)) as usize));
  if (n.kind == ALG_CONST) return dualNew(n.val, 0.0);
  if (n.kind == ALG_VAR) return xDualPtr[n.varId] as usize;
  if (n.kind == ALG_NEG) {
    let d: usize = coreAlgEvalDual(aPtr, n.left, xDualPtr);
    return dualSub(dualNew(0.0, 0.0), d);
  }
  let ld: usize = coreAlgEvalDual(aPtr, n.left, xDualPtr);
  let rd: usize = coreAlgEvalDual(aPtr, n.right, xDualPtr);
  if (n.kind == ALG_ADD) return dualAdd(ld, rd);
  if (n.kind == ALG_SUB) return dualSub(ld, rd);
  if (n.kind == ALG_MUL) return dualMul(ld, rd);
  if (n.kind == ALG_DIV) return dualDiv(ld, rd);
  return dualNew(0.0, 0.0);
}

// General Pure-.ms Symbolic Multi-State DAE Simulator:
// Uses std/graph/topology (Tarjan BLT SCCs), std/math/algebra (symbolic ASTs),
// std/math/ad-jacobian (exact forward-mode AD Jacobian), & std/math/newton (dense Backward Euler).
export fn coreSimulateSymbolicDae(
  aPtr: usize,
  nVars: i32,
  resEqsPtr: ptr<i32>,
  totalEnvVars: i32,
  initEnvPtr: ptr<f64>,
  prevVarIds: ptr<i32>,
  steps: i32,
  outStates: ptr<f64>
): i32 {
  if (nVars <= 0 || steps <= 0) return -1;
  arenaInit(32);

  // Build structural incidence graph j -> eq_i & compute Tarjan BLT SCCs
  let blt: usize = topoNew(nVars, nVars * nVars + 4);
  for (let i: i32 = 0; i < nVars; i++) {
    let eqId: i32 = resEqsPtr[i];
    for (let j: i32 = 0; j < nVars; j++) {
      if (i != j && algContainsVar(aPtr, eqId, j)) {
        topoAddEdge(blt, j, i);
      }
    }
  }
  let sccOut: ptr<i32> = alloc(nVars * 4) as ptr<i32>;
  let sccCnt: i32 = topoTarjanScc(blt, sccOut);
  if (sccCnt <= 0) return -1;

  let envVals: ptr<f64> = alloc(totalEnvVars * 8) as ptr<f64>;
  for (let k: i32 = 0; k < totalEnvVars; k++) envVals[k] = initEnvPtr[k];

  let xDuals: ptr<i64> = alloc(totalEnvVars * 8) as ptr<i64>;
  let fVec: ptr<f64> = alloc(nVars * 8) as ptr<f64>;
  let jMat: ptr<f64> = alloc(nVars * nVars * 8) as ptr<f64>;

  for (let s: i32 = 0; s < steps; s++) {
    for (let i: i32 = 0; i < nVars; i++) {
      let pid: i32 = prevVarIds[i];
      if (pid >= 0) envVals[pid] = envVals[i];
    }
    for (let it: i32 = 0; it < 8; it++) {
      let maxRes: f64 = 0.0;
      for (let col: i32 = 0; col < nVars; col++) {
        for (let k: i32 = 0; k < totalEnvVars; k++) {
          xDuals[k] = dualNew(envVals[k], k == col ? 1.0 : 0.0) as i64;
        }
        for (let row: i32 = 0; row < nVars; row++) {
          let rd: usize = coreAlgEvalDual(aPtr, resEqsPtr[row], xDuals);
          let fv: f64 = dualVal(rd);
          if (col == 0) {
            fVec[row] = fv;
            let af: f64 = daeFabs(fv);
            if (af > maxRes) maxRes = af;
          }
          jMat[row * nVars + col] = dualDer(rd);
        }
      }
      if (maxRes < 1.0e-12) break;
      let step: f64 = newtonStepDense(nVars, envVals, fVec, jMat);
      if (step < 0.0 || step < 1.0e-12) break;
    }
  }
  for (let i: i32 = 0; i < nVars; i++) outStates[i] = envVals[i];
  return sccCnt;
}

// Two-stage coupled RC ladder DAE built symbolically via std/math/algebra:
//   F0 = c1 * (v1 - v1Prev) / dt + (v1 - vs) / r1 + (v1 - v2) / r2 = 0
//   F1 = c2 * (v2 - v2Prev) / dt + (v2 - v1) / r2 = 0
export fn coreSimulateCoupledRc2(
  vs: f64,
  r1: f64,
  c1: f64,
  r2: f64,
  c2: f64,
  tEnd: f64,
  steps: i32,
  outStates: ptr<f64>
): i32 {
  arenaInit(32);
  let a: usize = algNewArena(64);
  // Variable IDs: 0=v1, 1=v2, 2=v1Prev, 3=v2Prev, 4=vs, 5=r1, 6=c1, 7=r2, 8=c2, 9=dt
  let v1: i32 = algVar(a, 0);
  let v2: i32 = algVar(a, 1);
  let v1p: i32 = algVar(a, 2);
  let v2p: i32 = algVar(a, 3);
  let nVs: i32 = algVar(a, 4);
  let nR1: i32 = algVar(a, 5);
  let nC1: i32 = algVar(a, 6);
  let nR2: i32 = algVar(a, 7);
  let nC2: i32 = algVar(a, 8);
  let nDt: i32 = algVar(a, 9);

  let cap1: i32 = algBin(a, ALG_DIV, algBin(a, ALG_MUL, nC1, algBin(a, ALG_SUB, v1, v1p)), nDt);
  let src1: i32 = algBin(a, ALG_DIV, algBin(a, ALG_SUB, v1, nVs), nR1);
  let br12: i32 = algBin(a, ALG_DIV, algBin(a, ALG_SUB, v1, v2), nR2);
  let f0: i32 = algBin(a, ALG_ADD, algBin(a, ALG_ADD, cap1, src1), br12);

  let cap2: i32 = algBin(a, ALG_DIV, algBin(a, ALG_MUL, nC2, algBin(a, ALG_SUB, v2, v2p)), nDt);
  let br21: i32 = algBin(a, ALG_DIV, algBin(a, ALG_SUB, v2, v1), nR2);
  let f1: i32 = algBin(a, ALG_ADD, cap2, br21);

  // Symbolic causality check: isolate v1 from F1 = 0
  let zeroC: i32 = algConst(a, 0.0);
  if (algIsolateVar(a, f1, zeroC, 0) < 0) return -2;

  let eqs: ptr<i32> = alloc(8) as ptr<i32>;
  eqs[0] = f0;
  eqs[1] = f1;

  let prevIds: ptr<i32> = alloc(8) as ptr<i32>;
  prevIds[0] = 2;
  prevIds[1] = 3;

  let env: ptr<f64> = alloc(80) as ptr<f64>;
  env[0] = 0.0;
  env[1] = 0.0;
  env[2] = 0.0;
  env[3] = 0.0;
  env[4] = vs;
  env[5] = r1;
  env[6] = c1;
  env[7] = r2;
  env[8] = c2;
  env[9] = tEnd / (steps as f64);

  return coreSimulateSymbolicDae(a, 2, eqs, 10, env, prevIds, steps, outStates);
}

// Compute longest dependency depth (wavefront level 0, 1, ...) for each SCC in a BLT TopoGraph.
// Independent SCCs share the same wavefront level. Writes level[v] into outLevel[v] for v in 0..nVars-1.
// Returns total number of wavefronts (maxLevel + 1).
export fn computeBltWavefronts(
  bltPtr: usize,
  nVars: i32,
  sccOut: ptr<i32>,
  outLevel: ptr<i32>
): i32 {
  if (bltPtr == 0 || nVars <= 0 || sccOut == (0 as ptr<i32>) || outLevel == (0 as ptr<i32>)) return 0;

  let maxScc: i32 = -1;
  for (let i: i32 = 0; i < nVars; i++) {
    let s: i32 = sccOut[i];
    if (s > maxScc) maxScc = s;
  }
  if (maxScc < 0) return 0;
  let numSccs: i32 = maxScc + 1;

  let sccLevel: ptr<i32> = alloc(numSccs * 4) as ptr<i32>;
  let g: TopoGraph = changetype<TopoGraph>(bltPtr);
  let sp: ptr<i32> = g.srcPtr as ptr<i32>;
  let dp: ptr<i32> = g.dstPtr as ptr<i32>;
  let ec: i32 = g.edgeCount;

  for (let pass: i32 = 0; pass < numSccs; pass++) {
    let changed: bool = false;
    for (let e: i32 = 0; e < ec; e++) {
      let u: i32 = sp[e];
      let v: i32 = dp[e];
      if (u >= 0 && u < nVars && v >= 0 && v < nVars) {
        let su: i32 = sccOut[u];
        let sv: i32 = sccOut[v];
        if (su >= 0 && sv >= 0 && su != sv) {
          let cand: i32 = sccLevel[su] + 1;
          if (cand > sccLevel[sv]) {
            sccLevel[sv] = cand;
            changed = true;
          }
        }
      }
    }
    if (!changed) break;
  }

  let maxLevel: i32 = 0;
  for (let i: i32 = 0; i < nVars; i++) {
    let s: i32 = sccOut[i];
    let lvl: i32 = s >= 0 ? sccLevel[s] : 0;
    outLevel[i] = lvl;
    if (lvl > maxLevel) maxLevel = lvl;
  }
  return maxLevel + 1;
}

function threadDualNew(taPtr: usize, v: f64, d: f64): usize {
  let p: usize = arenaAllocThread(taPtr, sizeof(Dual));
  let x: Dual = changetype<Dual>(p);
  x.val = v;
  x.der = d;
  return p;
}

function threadDualAdd(taPtr: usize, aPtr: usize, bPtr: usize): usize {
  let a: Dual = changetype<Dual>(aPtr);
  let b: Dual = changetype<Dual>(bPtr);
  return threadDualNew(taPtr, a.val + b.val, a.der + b.der);
}

function threadDualSub(taPtr: usize, aPtr: usize, bPtr: usize): usize {
  let a: Dual = changetype<Dual>(aPtr);
  let b: Dual = changetype<Dual>(bPtr);
  return threadDualNew(taPtr, a.val - b.val, a.der - b.der);
}

function threadDualMul(taPtr: usize, aPtr: usize, bPtr: usize): usize {
  let a: Dual = changetype<Dual>(aPtr);
  let b: Dual = changetype<Dual>(bPtr);
  return threadDualNew(taPtr, a.val * b.val, a.der * b.val + a.val * b.der);
}

function threadDualDiv(taPtr: usize, aPtr: usize, bPtr: usize): usize {
  let a: Dual = changetype<Dual>(aPtr);
  let b: Dual = changetype<Dual>(bPtr);
  let denom: f64 = b.val * b.val;
  return threadDualNew(taPtr, a.val / b.val, (a.der * b.val - a.val * b.der) / denom);
}

function coreAlgEvalDualThread(taPtr: usize, aPtr: usize, exprId: i32, xDualPtr: ptr<i64>): usize {
  if (exprId < 0) return threadDualNew(taPtr, 0.0, 0.0);
  let a: AlgArena = changetype<AlgArena>(aPtr);
  let n: AlgNode = changetype<AlgNode>(a.nodesPtr + ((exprId * sizeof(AlgNode)) as usize));
  if (n.kind == ALG_CONST) return threadDualNew(taPtr, n.val, 0.0);
  if (n.kind == ALG_VAR) return xDualPtr[n.varId] as usize;
  if (n.kind == ALG_NEG) {
    let d: usize = coreAlgEvalDualThread(taPtr, aPtr, n.left, xDualPtr);
    return threadDualSub(taPtr, threadDualNew(taPtr, 0.0, 0.0), d);
  }
  let ld: usize = coreAlgEvalDualThread(taPtr, aPtr, n.left, xDualPtr);
  let rd: usize = coreAlgEvalDualThread(taPtr, aPtr, n.right, xDualPtr);
  if (n.kind == ALG_ADD) return threadDualAdd(taPtr, ld, rd);
  if (n.kind == ALG_SUB) return threadDualSub(taPtr, ld, rd);
  if (n.kind == ALG_MUL) return threadDualMul(taPtr, ld, rd);
  if (n.kind == ALG_DIV) return threadDualDiv(taPtr, ld, rd);
  return threadDualNew(taPtr, 0.0, 0.0);
}

// Graph-Colored Compressed Forward-Mode AD DAE Simulator with ThreadArena Scratchpad.
export fn coreSimulateSymbolicDaeColored(
  aPtr: usize,
  nVars: i32,
  resEqsPtr: ptr<i32>,
  totalEnvVars: i32,
  initEnvPtr: ptr<f64>,
  prevVarIds: ptr<i32>,
  steps: i32,
  outStates: ptr<f64>,
  outColorsUsed: ptr<i32>
): i32 {
  if (nVars <= 0 || steps <= 0) return -1;
  arenaInit(32);

  // Build structural incidence matrix, BLT TopoGraph, and column-conflict graph
  let incMat: ptr<i32> = alloc(nVars * nVars * 4) as ptr<i32>;
  let blt: usize = topoNew(nVars, nVars * nVars + 4);
  let cg: usize = colorGraphNew(nVars);

  for (let i: i32 = 0; i < nVars; i++) {
    let eqId: i32 = resEqsPtr[i];
    for (let j: i32 = 0; j < nVars; j++) {
      if (algContainsVar(aPtr, eqId, j)) {
        incMat[i * nVars + j] = 1;
        if (i != j) topoAddEdge(blt, j, i);
      }
    }
    for (let j1: i32 = 0; j1 < nVars; j1++) {
      if (incMat[i * nVars + j1] != 0) {
        for (let j2: i32 = j1 + 1; j2 < nVars; j2++) {
          if (incMat[i * nVars + j2] != 0) {
            colorGraphAddEdge(cg, j1, j2);
          }
        }
      }
    }
  }

  let sccOut: ptr<i32> = alloc(nVars * 4) as ptr<i32>;
  let sccCnt: i32 = topoTarjanScc(blt, sccOut);
  if (sccCnt <= 0) return -1;

  // Solve minimal graph coloring using Chaitin-Briggs
  let colors: ptr<i32> = alloc(nVars * 4) as ptr<i32>;
  let spills: ptr<i32> = alloc(nVars * 4) as ptr<i32>;
  let lo: i32 = 1;
  let hi: i32 = nVars;
  while (lo < hi) {
    let mid: i32 = (lo + hi) >> 1;
    if (colorGraphSolve(cg, mid, colors, spills) == 0) {
      hi = mid;
    } else {
      lo = mid + 1;
    }
  }
  if (colorGraphSolve(cg, lo, colors, spills) != 0) {
    colorGraphSolve(cg, nVars, colors, spills);
  }
  let maxCol: i32 = -1;
  for (let j: i32 = 0; j < nVars; j++) {
    if (colors[j] > maxCol) maxCol = colors[j];
  }
  let numColors: i32 = maxCol >= 0 ? (maxCol + 1) : 1;
  if (outColorsUsed != (0 as ptr<i32>)) {
    outColorsUsed[0] = numColors;
  }

  // Precompute unique column scatter map: scatterCol[row * numColors + c] = unique col or -1
  let scatterCol: ptr<i32> = alloc(nVars * numColors * 4) as ptr<i32>;
  for (let i: i32 = 0; i < nVars * numColors; i++) scatterCol[i] = -1;
  for (let row: i32 = 0; row < nVars; row++) {
    for (let col: i32 = 0; col < nVars; col++) {
      if (incMat[row * nVars + col] != 0) {
        let cv: i32 = colors[col];
        if (cv >= 0 && cv < numColors) {
          scatterCol[row * numColors + cv] = col;
        }
      }
    }
  }

  let envVals: ptr<f64> = alloc(totalEnvVars * 8) as ptr<f64>;
  for (let k: i32 = 0; k < totalEnvVars; k++) envVals[k] = initEnvPtr[k];

  let xDuals: ptr<i64> = alloc(totalEnvVars * 8) as ptr<i64>;
  let fVec: ptr<f64> = alloc(nVars * 8) as ptr<f64>;
  let jMat: ptr<f64> = alloc(nVars * nVars * 8) as ptr<f64>;

  // Allocate ThreadArena scratchpad so forward-mode duals do not leak into the global bump heap
  let taSlot: usize = alloc(sizeof(ThreadArena));
  let aNodesCount: i32 = changetype<AlgArena>(aPtr).count;
  let perColorBytes: i32 = (totalEnvVars + nVars * (aNodesCount + 4) + 16) * 32;
  let scratchCap: i32 = numColors * perColorBytes;
  if (scratchCap < 65536) scratchCap = 65536;
  let taBuf: usize = alloc(scratchCap);
  arenaInitThread(taSlot, taBuf, scratchCap, 0);

  for (let s: i32 = 0; s < steps; s++) {
    for (let i: i32 = 0; i < nVars; i++) {
      let pid: i32 = prevVarIds[i];
      if (pid >= 0) envVals[pid] = envVals[i];
    }
    for (let it: i32 = 0; it < 8; it++) {
      let maxRes: f64 = 0.0;
      for (let z: i32 = 0; z < nVars * nVars; z++) jMat[z] = 0.0;

      let mark: usize = arenaMarkThread(taSlot);
      for (let c: i32 = 0; c < numColors; c++) {
        for (let k: i32 = 0; k < totalEnvVars; k++) {
          let seed: f64 = (k < nVars && colors[k] == c) ? 1.0 : 0.0;
          xDuals[k] = threadDualNew(taSlot, envVals[k], seed) as i64;
        }
        for (let row: i32 = 0; row < nVars; row++) {
          let rd: usize = coreAlgEvalDualThread(taSlot, aPtr, resEqsPtr[row], xDuals);
          if (c == 0) {
            let fv: f64 = dualVal(rd);
            fVec[row] = fv;
            let af: f64 = daeFabs(fv);
            if (af > maxRes) maxRes = af;
          }
          let col: i32 = scatterCol[row * numColors + c];
          if (col >= 0) {
            jMat[row * nVars + col] = dualDer(rd);
          }
        }
      }
      arenaResetThread(taSlot, mark);

      if (maxRes < 1.0e-12) break;
      let step: f64 = newtonStepDense(nVars, envVals, fVec, jMat);
      if (step < 0.0 || step < 1.0e-12) break;
    }
  }
  for (let i: i32 = 0; i < nVars; i++) outStates[i] = envVals[i];
  return sccCnt;
}

// Batched Work-Stealing Graph-Colored Forward-Mode AD DAE Simulator.
// Solves `batchSize` trajectories in parallelizable chunks using WorkPool + per-worker ThreadArenas,
// reusing one structural BLT/Chaitin-Briggs coloring across the entire batch and writing `steps * nVars`
// states per trajectory into `outBatchStates`. Returns `batchSize` on success or `-1` on invalid args.
export fn coreSimulateSymbolicDaeBatched(
  aPtr: usize,
  nVars: i32,
  resEqsPtr: ptr<i32>,
  totalEnvVars: i32,
  initEnvsPtr: ptr<f64>,
  prevVarIds: ptr<i32>,
  batchSize: i32,
  steps: i32,
  outBatchStates: ptr<f64>,
  outColorsUsed: ptr<i32>
): i32 {
  if (
    aPtr == 0 ||
    nVars <= 0 ||
    steps <= 0 ||
    batchSize <= 0 ||
    totalEnvVars < nVars ||
    resEqsPtr == (0 as ptr<i32>) ||
    initEnvsPtr == (0 as ptr<f64>) ||
    prevVarIds == (0 as ptr<i32>) ||
    outBatchStates == (0 as ptr<f64>)
  ) {
    return -1;
  }
  arenaInit(32);

  // Build structural incidence matrix, BLT TopoGraph, and column-conflict graph once for the batch
  let incMat: ptr<i32> = alloc(nVars * nVars * 4) as ptr<i32>;
  let blt: usize = topoNew(nVars, nVars * nVars + 4);
  let cg: usize = colorGraphNew(nVars);

  for (let i: i32 = 0; i < nVars; i++) {
    let eqId: i32 = resEqsPtr[i];
    for (let j: i32 = 0; j < nVars; j++) {
      if (algContainsVar(aPtr, eqId, j)) {
        incMat[i * nVars + j] = 1;
        if (i != j) topoAddEdge(blt, j, i);
      }
    }
    for (let j1: i32 = 0; j1 < nVars; j1++) {
      if (incMat[i * nVars + j1] != 0) {
        for (let j2: i32 = j1 + 1; j2 < nVars; j2++) {
          if (incMat[i * nVars + j2] != 0) {
            colorGraphAddEdge(cg, j1, j2);
          }
        }
      }
    }
  }

  let sccOut: ptr<i32> = alloc(nVars * 4) as ptr<i32>;
  let sccCnt: i32 = topoTarjanScc(blt, sccOut);
  if (sccCnt <= 0) return -1;

  // Solve minimal graph coloring once using Chaitin-Briggs
  let colors: ptr<i32> = alloc(nVars * 4) as ptr<i32>;
  let spills: ptr<i32> = alloc(nVars * 4) as ptr<i32>;
  let loC: i32 = 1;
  let hiC: i32 = nVars;
  while (loC < hiC) {
    let mid: i32 = (loC + hiC) >> 1;
    if (colorGraphSolve(cg, mid, colors, spills) == 0) {
      hiC = mid;
    } else {
      loC = mid + 1;
    }
  }
  if (colorGraphSolve(cg, loC, colors, spills) != 0) {
    colorGraphSolve(cg, nVars, colors, spills);
  }
  let maxCol: i32 = -1;
  for (let j: i32 = 0; j < nVars; j++) {
    if (colors[j] > maxCol) maxCol = colors[j];
  }
  let numColors: i32 = maxCol >= 0 ? (maxCol + 1) : 1;
  if (outColorsUsed != (0 as ptr<i32>)) {
    outColorsUsed[0] = numColors;
  }

  // Precompute unique column scatter map: scatterCol[row * numColors + c] = unique col or -1
  let scatterCol: ptr<i32> = alloc(nVars * numColors * 4) as ptr<i32>;
  for (let i: i32 = 0; i < nVars * numColors; i++) scatterCol[i] = -1;
  for (let row: i32 = 0; row < nVars; row++) {
    for (let col: i32 = 0; col < nVars; col++) {
      if (incMat[row * nVars + col] != 0) {
        let cv: i32 = colors[col];
        if (cv >= 0 && cv < numColors) {
          scatterCol[row * numColors + cv] = col;
        }
      }
    }
  }

  let numWorkers: i32 = 4;
  let chunkSize: i32 = 1;
  if (batchSize > numWorkers * 1024) {
    chunkSize = (batchSize + numWorkers * 1024 - 1) / (numWorkers * 1024);
  }

  let aNodesCount: i32 = changetype<AlgArena>(aPtr).count;
  let perColorBytes: i32 = (totalEnvVars + nVars * (aNodesCount + 4) + 16) * 32;
  let workerArenaBytes: i32 =
    numColors * perColorBytes + totalEnvVars * 16 + nVars * nVars * 8 + nVars * 8 + 256;
  if (workerArenaBytes < 32768) workerArenaBytes = 32768;

  let pool: usize = poolNew(numWorkers, workerArenaBytes);
  poolSubmitRange(pool, 0, batchSize, chunkSize);

  let loPtr: usize = alloc(4);
  let hiPtr: usize = alloc(4);

  let anyProgress: bool = true;
  while (anyProgress) {
    anyProgress = false;
    for (let w: i32 = 0; w < numWorkers; w++) {
      if (poolStealOrPop(pool, w, loPtr, hiPtr)) {
        anyProgress = true;
        let lo: i32 = load<i32>(loPtr);
        let hi: i32 = load<i32>(hiPtr);
        let taSlot: usize = poolWorkerArena(pool, w);
        let wMark: usize = arenaMarkThread(taSlot);

        let envVals: ptr<f64> = arenaAllocThread(taSlot, totalEnvVars * 8) as ptr<f64>;
        let xDuals: ptr<i64> = arenaAllocThread(taSlot, totalEnvVars * 8) as ptr<i64>;
        let fVec: ptr<f64> = arenaAllocThread(taSlot, nVars * 8) as ptr<f64>;
        let jMat: ptr<f64> = arenaAllocThread(taSlot, nVars * nVars * 8) as ptr<f64>;

        for (let t: i32 = lo; t < hi; t++) {
          let envOff: i32 = t * totalEnvVars;
          for (let k: i32 = 0; k < totalEnvVars; k++) {
            envVals[k] = initEnvsPtr[envOff + k];
          }
          let trajOff: i32 = t * steps * nVars;

          for (let s: i32 = 0; s < steps; s++) {
            for (let i: i32 = 0; i < nVars; i++) {
              let pid: i32 = prevVarIds[i];
              if (pid >= 0) envVals[pid] = envVals[i];
            }
            for (let it: i32 = 0; it < 8; it++) {
              let maxRes: f64 = 0.0;
              for (let z: i32 = 0; z < nVars * nVars; z++) jMat[z] = 0.0;

              let mark: usize = arenaMarkThread(taSlot);
              for (let c: i32 = 0; c < numColors; c++) {
                for (let k: i32 = 0; k < totalEnvVars; k++) {
                  let seed: f64 = (k < nVars && colors[k] == c) ? 1.0 : 0.0;
                  xDuals[k] = threadDualNew(taSlot, envVals[k], seed) as i64;
                }
                for (let row: i32 = 0; row < nVars; row++) {
                  let rd: usize = coreAlgEvalDualThread(taSlot, aPtr, resEqsPtr[row], xDuals);
                  if (c == 0) {
                    let fv: f64 = dualVal(rd);
                    fVec[row] = fv;
                    let af: f64 = daeFabs(fv);
                    if (af > maxRes) maxRes = af;
                  }
                  let col: i32 = scatterCol[row * numColors + c];
                  if (col >= 0) {
                    jMat[row * nVars + col] = dualDer(rd);
                  }
                }
              }
              arenaResetThread(taSlot, mark);

              if (maxRes < 1.0e-12) break;
              let step: f64 = newtonStepDense(nVars, envVals, fVec, jMat);
              if (step < 0.0 || step < 1.0e-12) break;
            }

            let stepOff: i32 = trajOff + s * nVars;
            for (let i: i32 = 0; i < nVars; i++) {
              outBatchStates[stepOff + i] = envVals[i];
            }
          }
        }

        arenaResetThread(taSlot, wMark);
      }
    }
  }

  poolResetWorkerArenas(pool);
  return batchSize;
}
