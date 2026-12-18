// SPDX-License-Identifier: AGPL-3.0-or-later
// Unified TensorGraph SoA Arena IR, Liveness-Based Static Scratch Planner, & Flat Tape/Dual VM.
import { stdAlloc, stdArenaInit, stdArenaMark, stdArenaReset } from "../alloc/arena";
import { cosApprox, expApprox, sinApprox } from "../math/ad/dual-unboxed";
import { erfF64, logF64, sigmoidF64, sqrtF64, tanhF64 } from "../math/elementary";
import { CsrMatrix } from "../math/sparse-matrix";

export const OP_CONST: i32 = 1;
export const OP_INPUT: i32 = 2;
export const OP_VAR: i32 = 3;
export const OP_DER: i32 = 4;
export const OP_ADD: i32 = 5;
export const OP_SUB: i32 = 6;
export const OP_MUL: i32 = 7;
export const OP_DIV: i32 = 8;
export const OP_NEG: i32 = 9;
export const OP_SIN: i32 = 10;
export const OP_COS: i32 = 11;
export const OP_EXP: i32 = 12;
export const OP_MATMUL: i32 = 13;
export const OP_SUM: i32 = 14;
export const OP_EQ: i32 = 15;
export const OP_SCAN: i32 = 16;
export const OP_SOLVE: i32 = 17;
export const OP_CSR_MATVEC: i32 = 18;
export const OP_LOG: i32 = 19;
export const OP_SQRT: i32 = 20;
export const OP_TANH: i32 = 21;
export const OP_SIGMOID: i32 = 22;
export const OP_RELU: i32 = 23;
export const OP_GELU: i32 = 24;
export const OP_SOFTMAX: i32 = 25;
export const OP_LAYERNORM: i32 = 26;
export const OP_REDUCE_MAX: i32 = 27;
export const OP_WHERE: i32 = 28;
export const OP_CONV2D: i32 = 29;

struct TgCsrRef {
  csrPtr: usize;
}

export struct TensorGraph {
  opPtr: ptr<i32>;
  lhsPtr: ptr<i32>;
  rhsPtr: ptr<i32>;
  auxPtr: ptr<i32>;
  s0Ptr: ptr<i32>;
  s1Ptr: ptr<i32>;
  valPtr: ptr<f64>;
  slotPtr: ptr<i32>;
  nodeCount: i32;
  cap: i32;
  inputCount: i32;
  outputNode: i32;
  scratchSlots: i32;
  scratchDirty: i32;
  tapePtr: ptr<f64>;
  tapeDerPtr: ptr<f64>;
  tapeCap: i32;
  csrArrPtr: usize;
  csrCount: i32;
  csrCap: i32;
}

export function tgNew(cap: i32): usize {
  let c: i32 = cap if cap > 0 else 128;
  let gp: usize = stdAlloc(sizeof(TensorGraph));
  let g: TensorGraph = (gp as TensorGraph);
  g.cap = c;
  g.nodeCount = 0;
  g.inputCount = 0;
  g.outputNode = -1;
  g.scratchSlots = 0;
  g.scratchDirty = 1;
  g.tapePtr = 0 as ptr<f64>;
  g.tapeDerPtr = 0 as ptr<f64>;
  g.tapeCap = 0;
  g.csrArrPtr = 0;
  g.csrCount = 0;
  g.csrCap = 0;
  g.opPtr = stdAlloc(c * 4) as ptr<i32>;
  g.lhsPtr = stdAlloc(c * 4) as ptr<i32>;
  g.rhsPtr = stdAlloc(c * 4) as ptr<i32>;
  g.auxPtr = stdAlloc(c * 4) as ptr<i32>;
  g.s0Ptr = stdAlloc(c * 4) as ptr<i32>;
  g.s1Ptr = stdAlloc(c * 4) as ptr<i32>;
  g.valPtr = stdAlloc(c * 8) as ptr<f64>;
  g.slotPtr = stdAlloc(c * 4) as ptr<i32>;
  return gp;
}

function tgGrowIfNeeded(g: TensorGraph): void {
  if (g.nodeCount < g.cap) return;
  let newCap: i32 = g.cap * 2;
  let nOp: ptr<i32> = stdAlloc(newCap * 4) as ptr<i32>;
  let nLhs: ptr<i32> = stdAlloc(newCap * 4) as ptr<i32>;
  let nRhs: ptr<i32> = stdAlloc(newCap * 4) as ptr<i32>;
  let nAux: ptr<i32> = stdAlloc(newCap * 4) as ptr<i32>;
  let nS0: ptr<i32> = stdAlloc(newCap * 4) as ptr<i32>;
  let nS1: ptr<i32> = stdAlloc(newCap * 4) as ptr<i32>;
  let nVal: ptr<f64> = stdAlloc(newCap * 8) as ptr<f64>;
  let nSlot: ptr<i32> = stdAlloc(newCap * 4) as ptr<i32>;
  for (let i: i32 = 0; i < g.nodeCount; i += 1) {
    nOp[i] = g.opPtr[i];
    nLhs[i] = g.lhsPtr[i];
    nRhs[i] = g.rhsPtr[i];
    nAux[i] = g.auxPtr[i];
    nS0[i] = g.s0Ptr[i];
    nS1[i] = g.s1Ptr[i];
    nVal[i] = g.valPtr[i];
    nSlot[i] = g.slotPtr[i];
  }
  g.opPtr = nOp;
  g.lhsPtr = nLhs;
  g.rhsPtr = nRhs;
  g.auxPtr = nAux;
  g.s0Ptr = nS0;
  g.s1Ptr = nS1;
  g.valPtr = nVal;
  g.slotPtr = nSlot;
  g.cap = newCap;
}

function addTgNode(
  tgPtr: usize,
  op: i32,
  lhs: i32,
  rhs: i32,
  aux: i32,
  s0: i32,
  s1: i32,
  val: f64
): i32 {
  if (tgPtr == 0) return -1;
  let g: TensorGraph = (tgPtr as TensorGraph);
  tgGrowIfNeeded(g);
  let id: i32 = g.nodeCount;
  g.opPtr[id] = op;
  g.lhsPtr[id] = lhs;
  g.rhsPtr[id] = rhs;
  g.auxPtr[id] = aux;
  g.s0Ptr[id] = s0;
  g.s1Ptr[id] = s1;
  g.valPtr[id] = val;
  g.slotPtr[id] = -1;
  g.nodeCount = id + 1;
  g.scratchDirty = 1;
  return id;
}

export function tgConst(tgPtr: usize, val: f64): i32 {
  return addTgNode(tgPtr, OP_CONST, -1, -1, 0, 1, 1, val);
}

export function tgInput(tgPtr: usize, idx: i32): i32 {
  if (tgPtr == 0) return -1;
  let g: TensorGraph = (tgPtr as TensorGraph);
  if (idx + 1 > g.inputCount) g.inputCount = idx + 1;
  return addTgNode(tgPtr, OP_INPUT, idx, -1, 0, 1, 1, 0.0);
}

export function tgInputShape(tgPtr: usize, idx: i32, s0: i32, s1: i32): i32 {
  if (tgPtr == 0) return -1;
  let g: TensorGraph = (tgPtr as TensorGraph);
  let r0: i32 = s0 if s0 > 0 else 1;
  let r1: i32 = s1 if s1 > 0 else 1;
  let sz: i32 = r0 * r1;
  if (idx + sz > g.inputCount) g.inputCount = idx + sz;
  return addTgNode(tgPtr, OP_INPUT, idx, -1, 0, r0, r1, 0.0);
}

export function tgVar(tgPtr: usize, idx: i32): i32 {
  if (tgPtr == 0) return -1;
  let g: TensorGraph = (tgPtr as TensorGraph);
  if (idx + 1 > g.inputCount) g.inputCount = idx + 1;
  return addTgNode(tgPtr, OP_VAR, idx, -1, 0, 1, 1, 0.0);
}

export function tgDer(tgPtr: usize, varNode: i32): i32 {
  return addTgNode(tgPtr, OP_DER, varNode, -1, 0, 1, 1, 0.0);
}

function inferBinS0(g: TensorGraph, a: i32, b: i32): i32 {
  let sa: i32 = g.s0Ptr[a] if (a >= 0 && a < g.nodeCount) else 1;
  let sb: i32 = g.s0Ptr[b] if (b >= 0 && b < g.nodeCount) else 1;
  return sa if sa > sb else sb;
}

function inferBinS1(g: TensorGraph, a: i32, b: i32): i32 {
  let sa: i32 = g.s1Ptr[a] if (a >= 0 && a < g.nodeCount) else 1;
  let sb: i32 = g.s1Ptr[b] if (b >= 0 && b < g.nodeCount) else 1;
  return sa if sa > sb else sb;
}

export function tgAdd(tgPtr: usize, a: i32, b: i32): i32 {
  let g: TensorGraph = (tgPtr as TensorGraph);
  return addTgNode(tgPtr, OP_ADD, a, b, 0, inferBinS0(g, a, b), inferBinS1(g, a, b), 0.0);
}

export function tgSub(tgPtr: usize, a: i32, b: i32): i32 {
  let g: TensorGraph = (tgPtr as TensorGraph);
  return addTgNode(tgPtr, OP_SUB, a, b, 0, inferBinS0(g, a, b), inferBinS1(g, a, b), 0.0);
}

export function tgMul(tgPtr: usize, a: i32, b: i32): i32 {
  let g: TensorGraph = (tgPtr as TensorGraph);
  return addTgNode(tgPtr, OP_MUL, a, b, 0, inferBinS0(g, a, b), inferBinS1(g, a, b), 0.0);
}

export function tgDiv(tgPtr: usize, a: i32, b: i32): i32 {
  let g: TensorGraph = (tgPtr as TensorGraph);
  return addTgNode(tgPtr, OP_DIV, a, b, 0, inferBinS0(g, a, b), inferBinS1(g, a, b), 0.0);
}

export function tgNeg(tgPtr: usize, a: i32): i32 {
  let g: TensorGraph = (tgPtr as TensorGraph);
  let s0: i32 = g.s0Ptr[a] if (a >= 0 && a < g.nodeCount) else 1;
  let s1: i32 = g.s1Ptr[a] if (a >= 0 && a < g.nodeCount) else 1;
  return addTgNode(tgPtr, OP_NEG, a, -1, 0, s0, s1, 0.0);
}

export function tgSin(tgPtr: usize, a: i32): i32 {
  let g: TensorGraph = (tgPtr as TensorGraph);
  let s0: i32 = g.s0Ptr[a] if (a >= 0 && a < g.nodeCount) else 1;
  let s1: i32 = g.s1Ptr[a] if (a >= 0 && a < g.nodeCount) else 1;
  return addTgNode(tgPtr, OP_SIN, a, -1, 0, s0, s1, 0.0);
}

export function tgCos(tgPtr: usize, a: i32): i32 {
  let g: TensorGraph = (tgPtr as TensorGraph);
  let s0: i32 = g.s0Ptr[a] if (a >= 0 && a < g.nodeCount) else 1;
  let s1: i32 = g.s1Ptr[a] if (a >= 0 && a < g.nodeCount) else 1;
  return addTgNode(tgPtr, OP_COS, a, -1, 0, s0, s1, 0.0);
}

export function tgExp(tgPtr: usize, a: i32): i32 {
  let g: TensorGraph = (tgPtr as TensorGraph);
  let s0: i32 = g.s0Ptr[a] if (a >= 0 && a < g.nodeCount) else 1;
  let s1: i32 = g.s1Ptr[a] if (a >= 0 && a < g.nodeCount) else 1;
  return addTgNode(tgPtr, OP_EXP, a, -1, 0, s0, s1, 0.0);
}

function tgUnarySameShape(tgPtr: usize, op: i32, a: i32): i32 {
  let g: TensorGraph = (tgPtr as TensorGraph);
  let s0: i32 = g.s0Ptr[a] if (a >= 0 && a < g.nodeCount) else 1;
  let s1: i32 = g.s1Ptr[a] if (a >= 0 && a < g.nodeCount) else 1;
  return addTgNode(tgPtr, op, a, -1, 0, s0, s1, 0.0);
}

export function tgLog(tgPtr: usize, a: i32): i32 { return tgUnarySameShape(tgPtr, OP_LOG, a); }
export function tgSqrt(tgPtr: usize, a: i32): i32 { return tgUnarySameShape(tgPtr, OP_SQRT, a); }
export function tgTanh(tgPtr: usize, a: i32): i32 { return tgUnarySameShape(tgPtr, OP_TANH, a); }
export function tgSigmoid(tgPtr: usize, a: i32): i32 { return tgUnarySameShape(tgPtr, OP_SIGMOID, a); }
export function tgRelu(tgPtr: usize, a: i32): i32 { return tgUnarySameShape(tgPtr, OP_RELU, a); }
export function tgGelu(tgPtr: usize, a: i32): i32 { return tgUnarySameShape(tgPtr, OP_GELU, a); }
export function tgSoftmax(tgPtr: usize, a: i32): i32 { return tgUnarySameShape(tgPtr, OP_SOFTMAX, a); }
export function tgLayerNorm(tgPtr: usize, a: i32): i32 { return tgUnarySameShape(tgPtr, OP_LAYERNORM, a); }
export function tgReduceMax(tgPtr: usize, a: i32): i32 { return addTgNode(tgPtr, OP_REDUCE_MAX, a, -1, 0, 1, 1, 0.0); }

export function tgWhere(tgPtr: usize, cond: i32, a: i32, b: i32): i32 {
  let g: TensorGraph = (tgPtr as TensorGraph);
  let s0: i32 = g.s0Ptr[a] if (a >= 0 && a < g.nodeCount) else 1;
  let s1: i32 = g.s1Ptr[a] if (a >= 0 && a < g.nodeCount) else 1;
  return addTgNode(tgPtr, OP_WHERE, a, b, cond, s0, s1, 0.0);
}

// 2D valid convolution: x (inH x inW) * w (kH x kW) -> (outH x outW)
export function tgConv2d(tgPtr: usize, x: i32, w: i32): i32 {
  let g: TensorGraph = (tgPtr as TensorGraph);
  let inH: i32 = g.s0Ptr[x] if (x >= 0 && x < g.nodeCount) else 1;
  let inW: i32 = g.s1Ptr[x] if (x >= 0 && x < g.nodeCount) else 1;
  let kH: i32 = g.s0Ptr[w] if (w >= 0 && w < g.nodeCount) else 1;
  let kW: i32 = g.s1Ptr[w] if (w >= 0 && w < g.nodeCount) else 1;
  let outH: i32 = inH - kH + 1;
  let outW: i32 = inW - kW + 1;
  return addTgNode(tgPtr, OP_CONV2D, x, w, 0, outH if outH > 0 else 1, outW if outW > 0 else 1, 0.0);
}

export function tgMatmul(tgPtr: usize, a: i32, b: i32): i32 {
  let g: TensorGraph = (tgPtr as TensorGraph);
  let m: i32 = g.s0Ptr[a] if (a >= 0 && a < g.nodeCount) else 1;
  let n: i32 = g.s1Ptr[b] if (b >= 0 && b < g.nodeCount) else 1;
  return addTgNode(tgPtr, OP_MATMUL, a, b, 0, m, n, 0.0);
}

export function tgSum(tgPtr: usize, a: i32): i32 {
  return addTgNode(tgPtr, OP_SUM, a, -1, 0, 1, 1, 0.0);
}

export function tgEq(tgPtr: usize, lhs: i32, rhs: i32): i32 {
  let g: TensorGraph = (tgPtr as TensorGraph);
  return addTgNode(tgPtr, OP_EQ, lhs, rhs, 0, inferBinS0(g, lhs, rhs), inferBinS1(g, lhs, rhs), 0.0);
}

export function tgSolve(tgPtr: usize, a: i32, b: i32): i32 {
  let g: TensorGraph = (tgPtr as TensorGraph);
  return addTgNode(tgPtr, OP_SOLVE, a, b, 0, inferBinS0(g, a, b), inferBinS1(g, a, b), 0.0);
}

function tgAddCsrRef(g: TensorGraph, csrPtr: usize): i32 {
  if (g.csrCount >= g.csrCap) {
    let newCap: i32 = g.csrCap * 2 if g.csrCap > 0 else 8;
    let nArr: usize = stdAlloc(newCap * sizeof(TgCsrRef));
    for (let i: i32 = 0; i < g.csrCount; i += 1) {
      let srcRef: TgCsrRef = ((g.csrArrPtr + ((i * sizeof(TgCsrRef)) as usize)) as TgCsrRef);
      let dstRef: TgCsrRef = ((nArr + ((i * sizeof(TgCsrRef)) as usize)) as TgCsrRef);
      dstRef.csrPtr = srcRef.csrPtr;
    }
    g.csrArrPtr = nArr;
    g.csrCap = newCap;
  }
  let idx: i32 = g.csrCount;
  let r: TgCsrRef = ((g.csrArrPtr + ((idx * sizeof(TgCsrRef)) as usize)) as TgCsrRef);
  r.csrPtr = csrPtr;
  g.csrCount = idx + 1;
  return idx;
}

export function tgNodeCsrPtr(tgPtr: usize, nodeId: i32): usize {
  if (tgPtr == 0) return 0;
  let g: TensorGraph = (tgPtr as TensorGraph);
  if (nodeId < 0 || nodeId >= g.nodeCount) return 0;
  if (g.opPtr[nodeId] != OP_CSR_MATVEC) return 0;
  let idx: i32 = g.auxPtr[nodeId];
  if (idx < 0 || idx >= g.csrCount || g.csrArrPtr == 0) return 0;
  return ((g.csrArrPtr + ((idx * sizeof(TgCsrRef)) as usize)) as TgCsrRef).csrPtr;
}

export function tgCsrMatvec(tgPtr: usize, csrPtr: usize, xNode: i32): i32 {
  if (tgPtr == 0 || csrPtr == 0) return -1;
  let g: TensorGraph = (tgPtr as TensorGraph);
  let m: CsrMatrix = (csrPtr as CsrMatrix);
  let rows: i32 = m.rows if m.rows > 0 else 1;
  let csrIdx: i32 = tgAddCsrRef(g, csrPtr);
  return addTgNode(tgPtr, OP_CSR_MATVEC, xNode, -1, csrIdx, rows, 1, 0.0);
}

export function tgSetNodeShape(tgPtr: usize, nodeId: i32, s0: i32, s1: i32): void {
  if (tgPtr == 0) return;
  let g: TensorGraph = (tgPtr as TensorGraph);
  if (nodeId >= 0 && nodeId < g.nodeCount) {
    g.s0Ptr[nodeId] = s0 if s0 > 0 else 1;
    g.s1Ptr[nodeId] = s1 if s1 > 0 else 1;
    g.scratchDirty = 1;
  }
}

export function tgSetOutput(tgPtr: usize, nodeId: i32): void {
  if (tgPtr == 0) return;
  let g: TensorGraph = (tgPtr as TensorGraph);
  g.outputNode = nodeId;
  g.scratchDirty = 1;
}

export function tgNodeCount(tgPtr: usize): i32 {
  return (tgPtr as TensorGraph).nodeCount if tgPtr != 0 else 0;
}

export function tgInputCount(tgPtr: usize): i32 {
  return (tgPtr as TensorGraph).inputCount if tgPtr != 0 else 0;
}

export function tgOutputNode(tgPtr: usize): i32 {
  if (tgPtr == 0) return -1;
  let g: TensorGraph = (tgPtr as TensorGraph);
  return g.outputNode if g.outputNode >= 0 else (g.nodeCount - 1);
}

export function tgOutputSize(tgPtr: usize): i32 {
  if (tgPtr == 0) return 0;
  let g: TensorGraph = (tgPtr as TensorGraph);
  let outId: i32 = tgOutputNode(tgPtr);
  if (outId < 0 || outId >= g.nodeCount) return 0;
  return g.s0Ptr[outId] * g.s1Ptr[outId];
}

// Liveness-based static scratch buffer planner.
// Computes [def, lastUse] intervals and assigns reusable slot offsets so non-overlapping
// intermediates share memory. Returns total scratch slot count.
export function tgPlanScratch(tgPtr: usize): i32 {
  if (tgPtr == 0) return 0;
  let g: TensorGraph = (tgPtr as TensorGraph);
  let n: i32 = g.nodeCount;
  if (n <= 0) {
    g.scratchSlots = 0;
    g.scratchDirty = 0;
    return 0;
  }

  stdArenaInit(32);
  let mark: usize = stdArenaMark();
  let lastUse: ptr<i32> = stdAlloc(n * 4) as ptr<i32>;
  let totalElems: i32 = 0;
  for (let i: i32 = 0; i < n; i += 1) {
    lastUse[i] = i;
    totalElems += g.s0Ptr[i] * g.s1Ptr[i];
  }

  for (let i: i32 = 0; i < n; i += 1) {
    let op: i32 = g.opPtr[i];
    if (op != OP_CONST && op != OP_INPUT && op != OP_VAR) {
      let l: i32 = g.lhsPtr[i];
      let r: i32 = g.rhsPtr[i];
      let useEnd: i32 = (i + 1) if (op == OP_MATMUL || op == OP_SUM || op == OP_CSR_MATVEC || op == OP_SOFTMAX || op == OP_LAYERNORM || op == OP_REDUCE_MAX || op == OP_CONV2D) else i;
      if (l >= 0 && l < n && useEnd > lastUse[l]) lastUse[l] = useEnd;
      if (r >= 0 && r < n && useEnd > lastUse[r]) lastUse[r] = useEnd;
      if (op == OP_WHERE) {
        let cnd: i32 = g.auxPtr[i];
        if (cnd >= 0 && cnd < n && useEnd > lastUse[cnd]) lastUse[cnd] = useEnd;
      }
    }
  }

  let outId: i32 = tgOutputNode(tgPtr);
  if (outId >= 0 && outId < n) {
    lastUse[outId] = n + 1;
  }

  let slotFreeAt: ptr<i32> = stdAlloc((totalElems if totalElems > 0 else 1) * 4) as ptr<i32>;
  let totalSlots: i32 = 0;

  for (let i: i32 = 0; i < n; i += 1) {
    let sz: i32 = g.s0Ptr[i] * g.s1Ptr[i];
    if (sz < 1) sz = 1;
    let found: i32 = -1;
    let s: i32 = 0;
    while (s + sz <= totalSlots) {
      let ok: bool = true;
      for (let k: i32 = 0; k < sz; k += 1) {
        if (slotFreeAt[s + k] > i) {
          ok = false;
          s = s + k + 1;
          break;
        }
      }
      if (ok) {
        found = s;
        break;
      }
    }
    if (found < 0) {
      found = totalSlots;
      totalSlots = totalSlots + sz;
    }
    g.slotPtr[i] = found;
    let die: i32 = lastUse[i];
    for (let k: i32 = 0; k < sz; k += 1) {
      slotFreeAt[found + k] = die;
    }
  }

  stdArenaReset(mark);
  g.scratchSlots = totalSlots;
  g.scratchDirty = 0;
  if (totalSlots > g.tapeCap) {
    g.tapePtr = stdAlloc(totalSlots * 8) as ptr<f64>;
    g.tapeDerPtr = stdAlloc(totalSlots * 8) as ptr<f64>;
    g.tapeCap = totalSlots;
  }
  return totalSlots;
}

export function tgEvalTape(tgPtr: usize, inputsPtr: ptr<f64>, outPtr: ptr<f64>): i32 {
  if (tgPtr == 0) return -1;
  let g: TensorGraph = (tgPtr as TensorGraph);
  let n: i32 = g.nodeCount;
  if (n <= 0) return -1;
  if (g.scratchDirty != 0 || g.scratchSlots <= 0 || (g.tapePtr as usize) == 0) {
    tgPlanScratch(tgPtr);
  }

  let tape: ptr<f64> = g.tapePtr;
  let hasInputs: bool = (inputsPtr as usize) != 0;

  for (let i: i32 = 0; i < n; i += 1) {
    let op: i32 = g.opPtr[i];
    let dst: i32 = g.slotPtr[i];
    let sz: i32 = g.s0Ptr[i] * g.s1Ptr[i];

    if (op == OP_CONST) {
      tape[dst] = g.valPtr[i];
    } else if (op == OP_INPUT || op == OP_VAR) {
      let idx: i32 = g.lhsPtr[i];
      for (let e: i32 = 0; e < sz; e += 1) {
        tape[dst + e] = inputsPtr[idx + e] if hasInputs else 0.0;
      }
    } else if (op == OP_DER) {
      tape[dst] = 0.0;
    } else if (op == OP_ADD || op == OP_SUB || op == OP_MUL || op == OP_DIV || op == OP_EQ || op == OP_SOLVE) {
      let l: i32 = g.lhsPtr[i];
      let r: i32 = g.rhsPtr[i];
      let sl: i32 = g.slotPtr[l];
      let sr: i32 = g.slotPtr[r];
      let lsz: i32 = g.s0Ptr[l] * g.s1Ptr[l];
      let rsz: i32 = g.s0Ptr[r] * g.s1Ptr[r];
      for (let e: i32 = 0; e < sz; e += 1) {
        let lv: f64 = tape[sl + (e if lsz > 1 else 0)];
        let rv: f64 = tape[sr + (e if rsz > 1 else 0)];
        if (op == OP_ADD) tape[dst + e] = lv + rv;
        else if (op == OP_SUB || op == OP_EQ) tape[dst + e] = lv - rv;
        else if (op == OP_MUL) tape[dst + e] = lv * rv;
        else if (op == OP_DIV) tape[dst + e] = lv / rv;
        else tape[dst + e] = rv / lv; // OP_SOLVE: a*x = b => x = b / a
      }
    } else if (
      op == OP_NEG || op == OP_SIN || op == OP_COS || op == OP_EXP ||
      op == OP_LOG || op == OP_SQRT || op == OP_TANH || op == OP_SIGMOID || op == OP_RELU || op == OP_GELU
    ) {
      let l: i32 = g.lhsPtr[i];
      let sl: i32 = g.slotPtr[l];
      for (let e: i32 = 0; e < sz; e += 1) {
        let lv: f64 = tape[sl + e];
        if (op == OP_NEG) tape[dst + e] = -lv;
        else if (op == OP_SIN) tape[dst + e] = sinApprox(lv);
        else if (op == OP_COS) tape[dst + e] = cosApprox(lv);
        else if (op == OP_EXP) tape[dst + e] = expApprox(lv);
        else if (op == OP_LOG) tape[dst + e] = logF64(lv);
        else if (op == OP_SQRT) tape[dst + e] = sqrtF64(lv);
        else if (op == OP_TANH) tape[dst + e] = tanhF64(lv);
        else if (op == OP_SIGMOID) tape[dst + e] = sigmoidF64(lv);
        else if (op == OP_RELU) tape[dst + e] = lv if lv > 0.0 else 0.0;
        else tape[dst + e] = 0.5 * lv * (1.0 + erfF64(lv * 0.7071067811865475));
      }
    } else if (op == OP_SUM) {
      let l: i32 = g.lhsPtr[i];
      let sl: i32 = g.slotPtr[l];
      let lsz: i32 = g.s0Ptr[l] * g.s1Ptr[l];
      let acc: f64 = 0.0;
      for (let e: i32 = 0; e < lsz; e += 1) {
        acc += tape[sl + e];
      }
      tape[dst] = acc;
    } else if (op == OP_REDUCE_MAX) {
      let l: i32 = g.lhsPtr[i];
      let sl: i32 = g.slotPtr[l];
      let lsz: i32 = g.s0Ptr[l] * g.s1Ptr[l];
      let mx: f64 = tape[sl] if lsz > 0 else 0.0;
      for (let e: i32 = 1; e < lsz; e += 1) {
        if (tape[sl + e] > mx) mx = tape[sl + e];
      }
      tape[dst] = mx;
    } else if (op == OP_SOFTMAX) {
      let l: i32 = g.lhsPtr[i];
      let sl: i32 = g.slotPtr[l];
      let rows: i32 = g.s0Ptr[l];
      let cols: i32 = g.s1Ptr[l];
      for (let r: i32 = 0; r < rows; r += 1) {
        let off: i32 = r * cols;
        let mx: f64 = tape[sl + off];
        for (let c: i32 = 1; c < cols; c += 1) {
          if (tape[sl + off + c] > mx) mx = tape[sl + off + c];
        }
        let sumE: f64 = 0.0;
        for (let c: i32 = 0; c < cols; c += 1) {
          let ev: f64 = expApprox(tape[sl + off + c] - mx);
          tape[dst + off + c] = ev;
          sumE += ev;
        }
        for (let c: i32 = 0; c < cols; c += 1) tape[dst + off + c] /= sumE;
      }
    } else if (op == OP_LAYERNORM) {
      let l: i32 = g.lhsPtr[i];
      let sl: i32 = g.slotPtr[l];
      let rows: i32 = g.s0Ptr[l];
      let cols: i32 = g.s1Ptr[l];
      let invC: f64 = 1.0 / (cols as f64);
      for (let r: i32 = 0; r < rows; r += 1) {
        let off: i32 = r * cols;
        let mean: f64 = 0.0;
        for (let c: i32 = 0; c < cols; c += 1) mean += tape[sl + off + c];
        mean *= invC;
        let v: f64 = 0.0;
        for (let c: i32 = 0; c < cols; c += 1) {
          let d: f64 = tape[sl + off + c] - mean;
          v += d * d;
        }
        let invStd: f64 = 1.0 / sqrtF64(v * invC + 1.0e-5);
        for (let c: i32 = 0; c < cols; c += 1) {
          tape[dst + off + c] = (tape[sl + off + c] - mean) * invStd;
        }
      }
    } else if (op == OP_WHERE) {
      let l: i32 = g.lhsPtr[i];
      let r: i32 = g.rhsPtr[i];
      let cnd: i32 = g.auxPtr[i];
      let sl: i32 = g.slotPtr[l];
      let sr: i32 = g.slotPtr[r];
      let sc: i32 = g.slotPtr[cnd];
      for (let e: i32 = 0; e < sz; e += 1) {
        tape[dst + e] = tape[sl + e] if tape[sc + e] > 0.0 else tape[sr + e];
      }
    } else if (op == OP_CONV2D) {
      let l: i32 = g.lhsPtr[i];
      let r: i32 = g.rhsPtr[i];
      let sl: i32 = g.slotPtr[l];
      let sr: i32 = g.slotPtr[r];
      let inW: i32 = g.s1Ptr[l];
      let kH: i32 = g.s0Ptr[r];
      let kW: i32 = g.s1Ptr[r];
      let outH: i32 = g.s0Ptr[i];
      let outW: i32 = g.s1Ptr[i];
      for (let oh: i32 = 0; oh < outH; oh += 1) {
        for (let ow: i32 = 0; ow < outW; ow += 1) {
          let acc: f64 = 0.0;
          for (let kh: i32 = 0; kh < kH; kh += 1) {
            for (let kw: i32 = 0; kw < kW; kw += 1) {
              acc += tape[sl + (oh + kh) * inW + (ow + kw)] * tape[sr + kh * kW + kw];
            }
          }
          tape[dst + oh * outW + ow] = acc;
        }
      }
    } else if (op == OP_MATMUL) {
      let l: i32 = g.lhsPtr[i];
      let r: i32 = g.rhsPtr[i];
      let sl: i32 = g.slotPtr[l];
      let sr: i32 = g.slotPtr[r];
      let m: i32 = g.s0Ptr[l];
      let k: i32 = g.s1Ptr[l];
      let cols: i32 = g.s1Ptr[r];
      for (let row: i32 = 0; row < m; row += 1) {
        for (let col: i32 = 0; col < cols; col += 1) {
          let acc: f64 = 0.0;
          for (let j: i32 = 0; j < k; j += 1) {
            acc += tape[sl + row * k + j] * tape[sr + j * cols + col];
          }
          tape[dst + row * cols + col] = acc;
        }
      }
    } else if (op == OP_CSR_MATVEC) {
      let l: i32 = g.lhsPtr[i];
      let sl: i32 = g.slotPtr[l];
      let xSz: i32 = g.s0Ptr[l] * g.s1Ptr[l];
      let csrPtr: usize = tgNodeCsrPtr(tgPtr, i);
      if (csrPtr != 0) {
        let m: CsrMatrix = (csrPtr as CsrMatrix);
        let rp: ptr<i32> = m.rowPtr as ptr<i32>;
        let ci: ptr<i32> = m.colIdx as ptr<i32>;
        let vp: ptr<f64> = m.valsPtr as ptr<f64>;
        for (let row: i32 = 0; row < m.rows; row += 1) {
          let acc: f64 = 0.0;
          let s: i32 = rp[row];
          let e: i32 = rp[row + 1];
          for (let k: i32 = s; k < e; k += 1) {
            let col: i32 = ci[k];
            if (col >= 0 && col < xSz) {
              acc += vp[k] * tape[sl + col];
            }
          }
          tape[dst + row] = acc;
        }
      }
    }
  }

  let outId: i32 = tgOutputNode(tgPtr);
  if (outId >= 0 && (outPtr as usize) != 0) {
    let outSlot: i32 = g.slotPtr[outId];
    let outSz: i32 = g.s0Ptr[outId] * g.s1Ptr[outId];
    for (let e: i32 = 0; e < outSz; e += 1) {
      outPtr[e] = tape[outSlot + e];
    }
  }
  return 0;
}

export function tgEvalDual(
  tgPtr: usize,
  inputsPtr: ptr<f64>,
  tangentsPtr: ptr<f64>,
  outValPtr: ptr<f64>,
  outDerPtr: ptr<f64>
): i32 {
  if (tgPtr == 0) return -1;
  let g: TensorGraph = (tgPtr as TensorGraph);
  let n: i32 = g.nodeCount;
  if (n <= 0) return -1;
  if (g.scratchDirty != 0 || g.scratchSlots <= 0 || (g.tapePtr as usize) == 0 || (g.tapeDerPtr as usize) == 0) {
    tgPlanScratch(tgPtr);
  }

  let tv: ptr<f64> = g.tapePtr;
  let td: ptr<f64> = g.tapeDerPtr;
  let hasIn: bool = (inputsPtr as usize) != 0;
  let hasTan: bool = (tangentsPtr as usize) != 0;

  for (let i: i32 = 0; i < n; i += 1) {
    let op: i32 = g.opPtr[i];
    let dst: i32 = g.slotPtr[i];
    let sz: i32 = g.s0Ptr[i] * g.s1Ptr[i];

    if (op == OP_CONST) {
      tv[dst] = g.valPtr[i];
      td[dst] = 0.0;
    } else if (op == OP_INPUT || op == OP_VAR) {
      let idx: i32 = g.lhsPtr[i];
      for (let e: i32 = 0; e < sz; e += 1) {
        tv[dst + e] = inputsPtr[idx + e] if hasIn else 0.0;
        td[dst + e] = tangentsPtr[idx + e] if hasTan else 0.0;
      }
    } else if (op == OP_DER) {
      let varNode: i32 = g.lhsPtr[i];
      let dVal: f64 = td[g.slotPtr[varNode]] if (varNode >= 0 && varNode < n) else 0.0;
      tv[dst] = 0.0;
      td[dst] = dVal;
    } else if (op == OP_ADD || op == OP_SUB || op == OP_MUL || op == OP_DIV || op == OP_EQ || op == OP_SOLVE) {
      let l: i32 = g.lhsPtr[i];
      let r: i32 = g.rhsPtr[i];
      let sl: i32 = g.slotPtr[l];
      let sr: i32 = g.slotPtr[r];
      let lsz: i32 = g.s0Ptr[l] * g.s1Ptr[l];
      let rsz: i32 = g.s0Ptr[r] * g.s1Ptr[r];
      for (let e: i32 = 0; e < sz; e += 1) {
        let li: i32 = sl + (e if lsz > 1 else 0);
        let ri: i32 = sr + (e if rsz > 1 else 0);
        let av: f64 = tv[li];
        let ad: f64 = td[li];
        let bv: f64 = tv[ri];
        let bd: f64 = td[ri];
        if (op == OP_ADD) {
          tv[dst + e] = av + bv;
          td[dst + e] = ad + bd;
        } else if (op == OP_SUB || op == OP_EQ) {
          tv[dst + e] = av - bv;
          td[dst + e] = ad - bd;
        } else if (op == OP_MUL) {
          tv[dst + e] = av * bv;
          td[dst + e] = ad * bv + av * bd;
        } else if (op == OP_DIV) {
          tv[dst + e] = av / bv;
          td[dst + e] = (ad * bv - av * bd) / (bv * bv);
        } else {
          // OP_SOLVE: a*x = b => x = b/a, dx = (db - da*x)/a
          let x: f64 = bv / av;
          tv[dst + e] = x;
          td[dst + e] = (bd - ad * x) / av;
        }
      }
    } else if (
      op == OP_NEG || op == OP_SIN || op == OP_COS || op == OP_EXP ||
      op == OP_LOG || op == OP_SQRT || op == OP_TANH || op == OP_SIGMOID || op == OP_RELU || op == OP_GELU
    ) {
      let l: i32 = g.lhsPtr[i];
      let sl: i32 = g.slotPtr[l];
      for (let e: i32 = 0; e < sz; e += 1) {
        let av: f64 = tv[sl + e];
        let ad: f64 = td[sl + e];
        if (op == OP_NEG) {
          tv[dst + e] = -av;
          td[dst + e] = -ad;
        } else if (op == OP_SIN) {
          tv[dst + e] = sinApprox(av);
          td[dst + e] = cosApprox(av) * ad;
        } else if (op == OP_COS) {
          tv[dst + e] = cosApprox(av);
          td[dst + e] = -sinApprox(av) * ad;
        } else if (op == OP_EXP) {
          let ev: f64 = expApprox(av);
          tv[dst + e] = ev;
          td[dst + e] = ev * ad;
        } else if (op == OP_LOG) {
          tv[dst + e] = logF64(av);
          td[dst + e] = ad / av;
        } else if (op == OP_SQRT) {
          let sv: f64 = sqrtF64(av);
          tv[dst + e] = sv;
          td[dst + e] = (0.5 / sv) * ad;
        } else if (op == OP_TANH) {
          let th: f64 = tanhF64(av);
          tv[dst + e] = th;
          td[dst + e] = (1.0 - th * th) * ad;
        } else if (op == OP_SIGMOID) {
          let sg: f64 = sigmoidF64(av);
          tv[dst + e] = sg;
          td[dst + e] = sg * (1.0 - sg) * ad;
        } else if (op == OP_RELU) {
          tv[dst + e] = av if av > 0.0 else 0.0;
          td[dst + e] = ad if av > 0.0 else 0.0;
        } else {
          let cdf: f64 = 0.5 * (1.0 + erfF64(av * 0.7071067811865475));
          let pdf: f64 = 0.3989422804014327 * expApprox(-0.5 * av * av);
          tv[dst + e] = av * cdf;
          td[dst + e] = (cdf + av * pdf) * ad;
        }
      }
    } else if (op == OP_SUM) {
      let l: i32 = g.lhsPtr[i];
      let sl: i32 = g.slotPtr[l];
      let lsz: i32 = g.s0Ptr[l] * g.s1Ptr[l];
      let accV: f64 = 0.0;
      let accD: f64 = 0.0;
      for (let e: i32 = 0; e < lsz; e += 1) {
        accV += tv[sl + e];
        accD += td[sl + e];
      }
      tv[dst] = accV;
      td[dst] = accD;
    } else if (op == OP_MATMUL) {
      let l: i32 = g.lhsPtr[i];
      let r: i32 = g.rhsPtr[i];
      let sl: i32 = g.slotPtr[l];
      let sr: i32 = g.slotPtr[r];
      let m: i32 = g.s0Ptr[l];
      let k: i32 = g.s1Ptr[l];
      let cols: i32 = g.s1Ptr[r];
      for (let row: i32 = 0; row < m; row += 1) {
        for (let col: i32 = 0; col < cols; col += 1) {
          let accV: f64 = 0.0;
          let accD: f64 = 0.0;
          for (let j: i32 = 0; j < k; j += 1) {
            let av: f64 = tv[sl + row * k + j];
            let ad: f64 = td[sl + row * k + j];
            let bv: f64 = tv[sr + j * cols + col];
            let bd: f64 = td[sr + j * cols + col];
            accV += av * bv;
            accD += ad * bv + av * bd;
          }
          tv[dst + row * cols + col] = accV;
          td[dst + row * cols + col] = accD;
        }
      }
    } else if (op == OP_CSR_MATVEC) {
      let l: i32 = g.lhsPtr[i];
      let sl: i32 = g.slotPtr[l];
      let xSz: i32 = g.s0Ptr[l] * g.s1Ptr[l];
      let csrPtr: usize = tgNodeCsrPtr(tgPtr, i);
      if (csrPtr != 0) {
        let m: CsrMatrix = (csrPtr as CsrMatrix);
        let rp: ptr<i32> = m.rowPtr as ptr<i32>;
        let ci: ptr<i32> = m.colIdx as ptr<i32>;
        let vp: ptr<f64> = m.valsPtr as ptr<f64>;
        for (let row: i32 = 0; row < m.rows; row += 1) {
          let accV: f64 = 0.0;
          let accD: f64 = 0.0;
          let s: i32 = rp[row];
          let e: i32 = rp[row + 1];
          for (let k: i32 = s; k < e; k += 1) {
            let col: i32 = ci[k];
            if (col >= 0 && col < xSz) {
              let w: f64 = vp[k];
              accV += w * tv[sl + col];
              accD += w * td[sl + col];
            }
          }
          tv[dst + row] = accV;
          td[dst + row] = accD;
        }
      }
    }
  }

  let outId: i32 = tgOutputNode(tgPtr);
  if (outId >= 0) {
    let outSlot: i32 = g.slotPtr[outId];
    let outSz: i32 = g.s0Ptr[outId] * g.s1Ptr[outId];
    if ((outValPtr as usize) != 0) {
      for (let e: i32 = 0; e < outSz; e += 1) outValPtr[e] = tv[outSlot + e];
    }
    if ((outDerPtr as usize) != 0) {
      for (let e: i32 = 0; e < outSz; e += 1) outDerPtr[e] = td[outSlot + e];
    }
  }
  return 0;
}
