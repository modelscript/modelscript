// SPDX-License-Identifier: AGPL-3.0-or-later
// Lazy TensorGraph SoA Arena DAG with 2D broadcasting, liveness-based static scratch planning,
// forward-mode AD (dual tape), and reverse-mode AD (VJP / grad).
import { alloc, scratchAlloc, scratchMark, scratchReset } from "../mem/arena";
import { cos, exp, log, sin, sqrt, tanh } from "../core/math";
import { erf } from "../math/dist";
import { CsrMatrix } from "../math/sparse";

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

const INV_SQRT_2: f64 = 0.7071067811865475;
const INV_SQRT_2PI: f64 = 0.3989422804014327;

function tgSigmoidVal(x: f64): f64 {
  return 1.0 / (1.0 + exp(-x));
}

export class TensorGraph {
  opPtr: i32*;
  lhsPtr: i32*;
  rhsPtr: i32*;
  auxPtr: i32*;
  s0Ptr: i32*;
  s1Ptr: i32*;
  valPtr: f64*;
  slotPtr: i32*;
  nodeCount: i32;
  cap: i32;
  inputCount: i32;
  outputNode: i32;
  scratchSlots: i32;
  scratchDirty: i32;
  tapePtr: f64*;
  tapeDerPtr: f64*;
  tapeCap: i32;
  csrArr: usize*;
  csrCount: i32;
  csrCap: i32;
}

export function tgIsValid(g: TensorGraph): bool {
  unsafe {
    return (g as usize) != 0;
  }
}

export function tgNew(cap: i32): TensorGraph {
  let c: i32 = cap if cap > 0 else 128;
  let cUsize: usize = c as usize;
  let g = new TensorGraph();
  g.cap = c;
  g.nodeCount = 0;
  g.inputCount = 0;
  g.outputNode = -1;
  g.scratchSlots = 0;
  g.scratchDirty = 1;
  g.tapeCap = 0;
  g.csrCount = 0;
  g.csrCap = 0;
  unsafe {
    g.tapePtr = 0 as f64*;
    g.tapeDerPtr = 0 as f64*;
    g.csrArr = 0 as usize*;
    g.opPtr = alloc(cUsize * 4) as i32*;
    g.lhsPtr = alloc(cUsize * 4) as i32*;
    g.rhsPtr = alloc(cUsize * 4) as i32*;
    g.auxPtr = alloc(cUsize * 4) as i32*;
    g.s0Ptr = alloc(cUsize * 4) as i32*;
    g.s1Ptr = alloc(cUsize * 4) as i32*;
    g.valPtr = alloc(cUsize * 8) as f64*;
    g.slotPtr = alloc(cUsize * 4) as i32*;
  }
  return g;
}

function tgGrowIfNeeded(g: TensorGraph): void {
  if (g.nodeCount < g.cap) return;
  let newCap: i32 = g.cap * 2;
  let newUsize: usize = newCap as usize;
  unsafe {
    let nOp = alloc(newUsize * 4) as i32*;
    let nLhs = alloc(newUsize * 4) as i32*;
    let nRhs = alloc(newUsize * 4) as i32*;
    let nAux = alloc(newUsize * 4) as i32*;
    let nS0 = alloc(newUsize * 4) as i32*;
    let nS1 = alloc(newUsize * 4) as i32*;
    let nVal = alloc(newUsize * 8) as f64*;
    let nSlot = alloc(newUsize * 4) as i32*;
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
  }
  g.cap = newCap;
}

function tgAddNode(
  g: TensorGraph,
  op: i32,
  lhs: i32,
  rhs: i32,
  aux: i32,
  s0: i32,
  s1: i32,
  val: f64
): i32 {
  if (!tgIsValid(g)) return -1;
  tgGrowIfNeeded(g);
  let id: i32 = g.nodeCount;
  unsafe {
    g.opPtr[id] = op;
    g.lhsPtr[id] = lhs;
    g.rhsPtr[id] = rhs;
    g.auxPtr[id] = aux;
    g.s0Ptr[id] = s0;
    g.s1Ptr[id] = s1;
    g.valPtr[id] = val;
    g.slotPtr[id] = -1;
  }
  g.nodeCount = id + 1;
  g.scratchDirty = 1;
  return id;
}

export function tgConst(g: TensorGraph, val: f64): i32 {
  return tgAddNode(g, OP_CONST, -1, -1, 0, 1, 1, val);
}

export function tgInput(g: TensorGraph, idx: i32): i32 {
  if (!tgIsValid(g)) return -1;
  if (idx + 1 > g.inputCount) g.inputCount = idx + 1;
  return tgAddNode(g, OP_INPUT, idx, -1, 0, 1, 1, 0.0);
}

export function tgInputShape(g: TensorGraph, idx: i32, s0: i32, s1: i32): i32 {
  if (!tgIsValid(g)) return -1;
  let r0: i32 = s0 if s0 > 0 else 1;
  let r1: i32 = s1 if s1 > 0 else 1;
  let sz: i32 = r0 * r1;
  if (idx + sz > g.inputCount) g.inputCount = idx + sz;
  return tgAddNode(g, OP_INPUT, idx, -1, 0, r0, r1, 0.0);
}

export function tgVar(g: TensorGraph, idx: i32): i32 {
  if (!tgIsValid(g)) return -1;
  if (idx + 1 > g.inputCount) g.inputCount = idx + 1;
  return tgAddNode(g, OP_VAR, idx, -1, 0, 1, 1, 0.0);
}

export function tgDer(g: TensorGraph, varNode: i32): i32 {
  return tgAddNode(g, OP_DER, varNode, -1, 0, 1, 1, 0.0);
}

function tgInferBinS0(g: TensorGraph, a: i32, b: i32): i32 {
  let sa: i32 = 1;
  let sb: i32 = 1;
  unsafe {
    if (a >= 0 && a < g.nodeCount) sa = g.s0Ptr[a];
    if (b >= 0 && b < g.nodeCount) sb = g.s0Ptr[b];
  }
  return sa if sa > sb else sb;
}

function tgInferBinS1(g: TensorGraph, a: i32, b: i32): i32 {
  let sa: i32 = 1;
  let sb: i32 = 1;
  unsafe {
    if (a >= 0 && a < g.nodeCount) sa = g.s1Ptr[a];
    if (b >= 0 && b < g.nodeCount) sb = g.s1Ptr[b];
  }
  return sa if sa > sb else sb;
}

export function tgAdd(g: TensorGraph, a: i32, b: i32): i32 {
  return tgAddNode(g, OP_ADD, a, b, 0, tgInferBinS0(g, a, b), tgInferBinS1(g, a, b), 0.0);
}

export function tgSub(g: TensorGraph, a: i32, b: i32): i32 {
  return tgAddNode(g, OP_SUB, a, b, 0, tgInferBinS0(g, a, b), tgInferBinS1(g, a, b), 0.0);
}

export function tgMul(g: TensorGraph, a: i32, b: i32): i32 {
  return tgAddNode(g, OP_MUL, a, b, 0, tgInferBinS0(g, a, b), tgInferBinS1(g, a, b), 0.0);
}

export function tgDiv(g: TensorGraph, a: i32, b: i32): i32 {
  return tgAddNode(g, OP_DIV, a, b, 0, tgInferBinS0(g, a, b), tgInferBinS1(g, a, b), 0.0);
}

function tgUnarySameShape(g: TensorGraph, op: i32, a: i32): i32 {
  let s0: i32 = 1;
  let s1: i32 = 1;
  unsafe {
    if (a >= 0 && a < g.nodeCount) {
      s0 = g.s0Ptr[a];
      s1 = g.s1Ptr[a];
    }
  }
  return tgAddNode(g, op, a, -1, 0, s0, s1, 0.0);
}

export function tgNeg(g: TensorGraph, a: i32): i32 {
  return tgUnarySameShape(g, OP_NEG, a);
}
export function tgSin(g: TensorGraph, a: i32): i32 {
  return tgUnarySameShape(g, OP_SIN, a);
}
export function tgCos(g: TensorGraph, a: i32): i32 {
  return tgUnarySameShape(g, OP_COS, a);
}
export function tgExp(g: TensorGraph, a: i32): i32 {
  return tgUnarySameShape(g, OP_EXP, a);
}
export function tgLog(g: TensorGraph, a: i32): i32 {
  return tgUnarySameShape(g, OP_LOG, a);
}
export function tgSqrt(g: TensorGraph, a: i32): i32 {
  return tgUnarySameShape(g, OP_SQRT, a);
}
export function tgTanh(g: TensorGraph, a: i32): i32 {
  return tgUnarySameShape(g, OP_TANH, a);
}
export function tgSigmoid(g: TensorGraph, a: i32): i32 {
  return tgUnarySameShape(g, OP_SIGMOID, a);
}
export function tgRelu(g: TensorGraph, a: i32): i32 {
  return tgUnarySameShape(g, OP_RELU, a);
}
export function tgGelu(g: TensorGraph, a: i32): i32 {
  return tgUnarySameShape(g, OP_GELU, a);
}
export function tgSoftmax(g: TensorGraph, a: i32): i32 {
  return tgUnarySameShape(g, OP_SOFTMAX, a);
}
export function tgLayerNorm(g: TensorGraph, a: i32): i32 {
  return tgUnarySameShape(g, OP_LAYERNORM, a);
}
export function tgReduceMax(g: TensorGraph, a: i32): i32 {
  return tgAddNode(g, OP_REDUCE_MAX, a, -1, 0, 1, 1, 0.0);
}

export function tgWhere(g: TensorGraph, cond: i32, a: i32, b: i32): i32 {
  let s0: i32 = 1;
  let s1: i32 = 1;
  unsafe {
    if (a >= 0 && a < g.nodeCount) {
      s0 = g.s0Ptr[a];
      s1 = g.s1Ptr[a];
    }
  }
  return tgAddNode(g, OP_WHERE, a, b, cond, s0, s1, 0.0);
}

export function tgConv2d(g: TensorGraph, x: i32, w: i32): i32 {
  let inH: i32 = 1;
  let inW: i32 = 1;
  let kH: i32 = 1;
  let kW: i32 = 1;
  unsafe {
    if (x >= 0 && x < g.nodeCount) {
      inH = g.s0Ptr[x];
      inW = g.s1Ptr[x];
    }
    if (w >= 0 && w < g.nodeCount) {
      kH = g.s0Ptr[w];
      kW = g.s1Ptr[w];
    }
  }
  let outH: i32 = inH - kH + 1;
  let outW: i32 = inW - kW + 1;
  return tgAddNode(g, OP_CONV2D, x, w, 0, outH if outH > 0 else 1, outW if outW > 0 else 1, 0.0);
}

export function tgMatmul(g: TensorGraph, a: i32, b: i32): i32 {
  let m: i32 = 1;
  let n: i32 = 1;
  unsafe {
    if (a >= 0 && a < g.nodeCount) m = g.s0Ptr[a];
    if (b >= 0 && b < g.nodeCount) n = g.s1Ptr[b];
  }
  return tgAddNode(g, OP_MATMUL, a, b, 0, m, n, 0.0);
}

export function tgSum(g: TensorGraph, a: i32): i32 {
  return tgAddNode(g, OP_SUM, a, -1, 0, 1, 1, 0.0);
}

export function tgEq(g: TensorGraph, lhs: i32, rhs: i32): i32 {
  return tgAddNode(g, OP_EQ, lhs, rhs, 0, tgInferBinS0(g, lhs, rhs), tgInferBinS1(g, lhs, rhs), 0.0);
}

export function tgSolve(g: TensorGraph, a: i32, b: i32): i32 {
  return tgAddNode(g, OP_SOLVE, a, b, 0, tgInferBinS0(g, a, b), tgInferBinS1(g, a, b), 0.0);
}

function tgAddCsrRef(g: TensorGraph, csrAddr: usize): i32 {
  if (g.csrCount >= g.csrCap) {
    let newCap: i32 = (g.csrCap * 2) if g.csrCap > 0 else 8;
    unsafe {
      let nArr = alloc((newCap as usize) * sizeof(usize)) as usize*;
      for (let i: i32 = 0; i < g.csrCount; i += 1) nArr[i] = g.csrArr[i];
      g.csrArr = nArr;
    }
    g.csrCap = newCap;
  }
  let idx: i32 = g.csrCount;
  unsafe {
    g.csrArr[idx] = csrAddr;
  }
  g.csrCount = idx + 1;
  return idx;
}

export function tgNodeCsrAddr(g: TensorGraph, nodeId: i32): usize {
  if (!tgIsValid(g) || nodeId < 0 || nodeId >= g.nodeCount) return 0;
  unsafe {
    if (g.opPtr[nodeId] != OP_CSR_MATVEC) return 0;
    let idx: i32 = g.auxPtr[nodeId];
    if (idx < 0 || idx >= g.csrCount || (g.csrArr as usize) == 0) return 0;
    return g.csrArr[idx];
  }
}

export function tgCsrMatvec(g: TensorGraph, mat: CsrMatrix, xNode: i32): i32 {
  if (!tgIsValid(g)) return -1;
  let csrAddr: usize = 0;
  unsafe {
    csrAddr = mat as usize;
  }
  if (csrAddr == 0) return -1;
  let rows: i32 = (mat.rows as i32) if mat.rows > 0 else 1;
  let csrIdx: i32 = tgAddCsrRef(g, csrAddr);
  return tgAddNode(g, OP_CSR_MATVEC, xNode, -1, csrIdx, rows, 1, 0.0);
}

export function tgSetNodeShape(g: TensorGraph, nodeId: i32, s0: i32, s1: i32): void {
  if (!tgIsValid(g) || nodeId < 0 || nodeId >= g.nodeCount) return;
  unsafe {
    g.s0Ptr[nodeId] = s0 if s0 > 0 else 1;
    g.s1Ptr[nodeId] = s1 if s1 > 0 else 1;
  }
  g.scratchDirty = 1;
}

export function tgSetOutput(g: TensorGraph, nodeId: i32): void {
  if (!tgIsValid(g)) return;
  g.outputNode = nodeId;
  g.scratchDirty = 1;
}

export function tgNodeCount(g: TensorGraph): i32 {
  return g.nodeCount if tgIsValid(g) else 0;
}

export function tgInputCount(g: TensorGraph): i32 {
  return g.inputCount if tgIsValid(g) else 0;
}

export function tgOutputNode(g: TensorGraph): i32 {
  if (!tgIsValid(g)) return -1;
  return g.outputNode if g.outputNode >= 0 else (g.nodeCount - 1);
}

export function tgOutputSize(g: TensorGraph): i32 {
  if (!tgIsValid(g)) return 0;
  let outId: i32 = tgOutputNode(g);
  if (outId < 0 || outId >= g.nodeCount) return 0;
  unsafe {
    return g.s0Ptr[outId] * g.s1Ptr[outId];
  }
}

// Liveness-based static scratch buffer planner.
@alloc(ManualScratch)
export function tgPlanScratch(g: TensorGraph): i32 {
  if (!tgIsValid(g)) return 0;
  let n: i32 = g.nodeCount;
  if (n <= 0) {
    g.scratchSlots = 0;
    g.scratchDirty = 0;
    return 0;
  }

  let savedPos: usize = scratchMark();
  let totalSlots: i32 = 0;

  unsafe {
    let nUsize: usize = n as usize;
    let lastUse = scratchAlloc(nUsize * 4) as i32*;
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
        let sz: i32 = g.s0Ptr[i] * g.s1Ptr[i];
        let lsz: i32 = (g.s0Ptr[l] * g.s1Ptr[l]) if (l >= 0 && l < n) else sz;
        let rsz: i32 = (g.s0Ptr[r] * g.s1Ptr[r]) if (r >= 0 && r < n) else sz;
        let nonAlias: bool =
          op == OP_MATMUL ||
          op == OP_SUM ||
          op == OP_CSR_MATVEC ||
          op == OP_SOFTMAX ||
          op == OP_LAYERNORM ||
          op == OP_REDUCE_MAX ||
          op == OP_CONV2D ||
          lsz != sz ||
          rsz != sz;
        let useEnd: i32 = (i + 1) if nonAlias else i;
        if (l >= 0 && l < n && useEnd > lastUse[l]) lastUse[l] = useEnd;
        if (r >= 0 && r < n && useEnd > lastUse[r]) lastUse[r] = useEnd;
        if (op == OP_WHERE) {
          let cnd: i32 = g.auxPtr[i];
          if (cnd >= 0 && cnd < n && useEnd > lastUse[cnd]) lastUse[cnd] = useEnd;
        }
      }
    }

    let outId: i32 = tgOutputNode(g);
    if (outId >= 0 && outId < n) {
      lastUse[outId] = n + 1;
    }

    let allocSlots: usize = (totalElems if totalElems > 0 else 1) as usize;
    let slotFreeAt = scratchAlloc(allocSlots * 4) as i32*;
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

    g.scratchSlots = totalSlots;
    g.scratchDirty = 0;
    if (totalSlots > g.tapeCap) {
      g.tapePtr = alloc((totalSlots as usize) * 8) as f64*;
      g.tapeDerPtr = alloc((totalSlots as usize) * 8) as f64*;
      g.tapeCap = totalSlots;
    }
  }
  scratchReset(savedPos);
  return totalSlots;
}

export function tgEvalTape(g: TensorGraph, inputsPtr: f64*, outPtr: f64*): i32 {
  if (!tgIsValid(g)) return -1;
  let n: i32 = g.nodeCount;
  if (n <= 0) return -1;
  unsafe {
    if (g.scratchDirty != 0 || g.scratchSlots <= 0 || (g.tapePtr as usize) == 0) {
      tgPlanScratch(g);
    }

    let tape: f64* = g.tapePtr;
    let hasInputs: bool = (inputsPtr as usize) != 0;

    for (let i: i32 = 0; i < n; i += 1) {
      let op: i32 = g.opPtr[i];
      let dst: i32 = g.slotPtr[i];
      let outR: i32 = g.s0Ptr[i];
      let outC: i32 = g.s1Ptr[i];
      let sz: i32 = outR * outC;

      if (op == OP_CONST) {
        tape[dst] = g.valPtr[i];
      } else if (op == OP_INPUT || op == OP_VAR) {
        let idx: i32 = g.lhsPtr[i];
        for (let e: i32 = 0; e < sz; e += 1) {
          tape[dst + e] = inputsPtr[idx + e] if hasInputs else 0.0;
        }
      } else if (op == OP_DER) {
        tape[dst] = 0.0;
      } else if (
        op == OP_ADD || op == OP_SUB || op == OP_MUL || op == OP_DIV || op == OP_EQ || op == OP_SOLVE
      ) {
        let l: i32 = g.lhsPtr[i];
        let r: i32 = g.rhsPtr[i];
        let sl: i32 = g.slotPtr[l];
        let sr: i32 = g.slotPtr[r];
        let lR: i32 = g.s0Ptr[l];
        let lC: i32 = g.s1Ptr[l];
        let rR: i32 = g.s0Ptr[r];
        let rC: i32 = g.s1Ptr[r];
        for (let row: i32 = 0; row < outR; row += 1) {
          let lr: i32 = row if lR > 1 else 0;
          let rr: i32 = row if rR > 1 else 0;
          for (let col: i32 = 0; col < outC; col += 1) {
            let lc: i32 = col if lC > 1 else 0;
            let rc: i32 = col if rC > 1 else 0;
            let lv: f64 = tape[sl + lr * lC + lc];
            let rv: f64 = tape[sr + rr * rC + rc];
            let di: i32 = dst + row * outC + col;
            if (op == OP_ADD) tape[di] = lv + rv;
            else if (op == OP_SUB || op == OP_EQ) tape[di] = lv - rv;
            else if (op == OP_MUL) tape[di] = lv * rv;
            else if (op == OP_DIV) tape[di] = lv / rv;
            else tape[di] = rv / lv;
          }
        }
      } else if (
        op == OP_NEG ||
        op == OP_SIN ||
        op == OP_COS ||
        op == OP_EXP ||
        op == OP_LOG ||
        op == OP_SQRT ||
        op == OP_TANH ||
        op == OP_SIGMOID ||
        op == OP_RELU ||
        op == OP_GELU
      ) {
        let l: i32 = g.lhsPtr[i];
        let sl: i32 = g.slotPtr[l];
        for (let e: i32 = 0; e < sz; e += 1) {
          let lv: f64 = tape[sl + e];
          if (op == OP_NEG) tape[dst + e] = -lv;
          else if (op == OP_SIN) tape[dst + e] = sin(lv);
          else if (op == OP_COS) tape[dst + e] = cos(lv);
          else if (op == OP_EXP) tape[dst + e] = exp(lv);
          else if (op == OP_LOG) tape[dst + e] = log(lv);
          else if (op == OP_SQRT) tape[dst + e] = sqrt(lv);
          else if (op == OP_TANH) tape[dst + e] = tanh(lv);
          else if (op == OP_SIGMOID) tape[dst + e] = tgSigmoidVal(lv);
          else if (op == OP_RELU) tape[dst + e] = lv if lv > 0.0 else 0.0;
          else tape[dst + e] = 0.5 * lv * (1.0 + erf(lv * INV_SQRT_2));
        }
      } else if (op == OP_SUM) {
        let l: i32 = g.lhsPtr[i];
        let sl: i32 = g.slotPtr[l];
        let lsz: i32 = g.s0Ptr[l] * g.s1Ptr[l];
        let acc: f64 = 0.0;
        for (let e: i32 = 0; e < lsz; e += 1) acc += tape[sl + e];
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
            let ev: f64 = exp(tape[sl + off + c] - mx);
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
          let invStd: f64 = 1.0 / sqrt(v * invC + 1e-5);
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
        for (let oh: i32 = 0; oh < outR; oh += 1) {
          for (let ow: i32 = 0; ow < outC; ow += 1) {
            let acc: f64 = 0.0;
            for (let kh: i32 = 0; kh < kH; kh += 1) {
              for (let kw: i32 = 0; kw < kW; kw += 1) {
                acc += tape[sl + (oh + kh) * inW + (ow + kw)] * tape[sr + kh * kW + kw];
              }
            }
            tape[dst + oh * outC + ow] = acc;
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
        let csrAddr: usize = tgNodeCsrAddr(g, i);
        if (csrAddr != 0) {
          let mat: CsrMatrix = csrAddr as CsrMatrix;
          for (let row: isize = 0; row < mat.rows; row += 1) {
            let acc: f64 = 0.0;
            let s: isize = mat.rowPtr[row];
            let e: isize = mat.rowPtr[row + 1];
            for (let k: isize = s; k < e; k += 1) {
              let col: i32 = mat.colIdx[k] as i32;
              if (col >= 0 && col < xSz) acc += mat.values[k] * tape[sl + col];
            }
            tape[dst + (row as i32)] = acc;
          }
        }
      }
    }

    let outId: i32 = tgOutputNode(g);
    if (outId >= 0 && (outPtr as usize) != 0) {
      let outSlot: i32 = g.slotPtr[outId];
      let outSz: i32 = g.s0Ptr[outId] * g.s1Ptr[outId];
      for (let e: i32 = 0; e < outSz; e += 1) outPtr[e] = tape[outSlot + e];
    }
  }
  return 0;
}

// Forward-mode automatic differentiation (dual numbers / JVP).
export function tgEvalDual(
  g: TensorGraph,
  inputsPtr: f64*,
  tangentsPtr: f64*,
  outValPtr: f64*,
  outDerPtr: f64*
): i32 {
  if (!tgIsValid(g)) return -1;
  let n: i32 = g.nodeCount;
  if (n <= 0) return -1;
  unsafe {
    if (
      g.scratchDirty != 0 ||
      g.scratchSlots <= 0 ||
      (g.tapePtr as usize) == 0 ||
      (g.tapeDerPtr as usize) == 0
    ) {
      tgPlanScratch(g);
    }

    let tv: f64* = g.tapePtr;
    let td: f64* = g.tapeDerPtr;
    let hasIn: bool = (inputsPtr as usize) != 0;
    let hasTan: bool = (tangentsPtr as usize) != 0;

    for (let i: i32 = 0; i < n; i += 1) {
      let op: i32 = g.opPtr[i];
      let dst: i32 = g.slotPtr[i];
      let outR: i32 = g.s0Ptr[i];
      let outC: i32 = g.s1Ptr[i];
      let sz: i32 = outR * outC;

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
      } else if (
        op == OP_ADD || op == OP_SUB || op == OP_MUL || op == OP_DIV || op == OP_EQ || op == OP_SOLVE
      ) {
        let l: i32 = g.lhsPtr[i];
        let r: i32 = g.rhsPtr[i];
        let sl: i32 = g.slotPtr[l];
        let sr: i32 = g.slotPtr[r];
        let lR: i32 = g.s0Ptr[l];
        let lC: i32 = g.s1Ptr[l];
        let rR: i32 = g.s0Ptr[r];
        let rC: i32 = g.s1Ptr[r];
        for (let row: i32 = 0; row < outR; row += 1) {
          let lr: i32 = row if lR > 1 else 0;
          let rr: i32 = row if rR > 1 else 0;
          for (let col: i32 = 0; col < outC; col += 1) {
            let lc: i32 = col if lC > 1 else 0;
            let rc: i32 = col if rC > 1 else 0;
            let li: i32 = sl + lr * lC + lc;
            let ri: i32 = sr + rr * rC + rc;
            let di: i32 = dst + row * outC + col;
            let av: f64 = tv[li];
            let ad: f64 = td[li];
            let bv: f64 = tv[ri];
            let bd: f64 = td[ri];
            if (op == OP_ADD) {
              tv[di] = av + bv;
              td[di] = ad + bd;
            } else if (op == OP_SUB || op == OP_EQ) {
              tv[di] = av - bv;
              td[di] = ad - bd;
            } else if (op == OP_MUL) {
              tv[di] = av * bv;
              td[di] = ad * bv + av * bd;
            } else if (op == OP_DIV) {
              tv[di] = av / bv;
              td[di] = (ad * bv - av * bd) / (bv * bv);
            } else {
              let x: f64 = bv / av;
              tv[di] = x;
              td[di] = (bd - ad * x) / av;
            }
          }
        }
      } else if (
        op == OP_NEG ||
        op == OP_SIN ||
        op == OP_COS ||
        op == OP_EXP ||
        op == OP_LOG ||
        op == OP_SQRT ||
        op == OP_TANH ||
        op == OP_SIGMOID ||
        op == OP_RELU ||
        op == OP_GELU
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
            tv[dst + e] = sin(av);
            td[dst + e] = cos(av) * ad;
          } else if (op == OP_COS) {
            tv[dst + e] = cos(av);
            td[dst + e] = -sin(av) * ad;
          } else if (op == OP_EXP) {
            let ev: f64 = exp(av);
            tv[dst + e] = ev;
            td[dst + e] = ev * ad;
          } else if (op == OP_LOG) {
            tv[dst + e] = log(av);
            td[dst + e] = ad / av;
          } else if (op == OP_SQRT) {
            let sv: f64 = sqrt(av);
            tv[dst + e] = sv;
            td[dst + e] = (0.5 / sv) * ad;
          } else if (op == OP_TANH) {
            let th: f64 = tanh(av);
            tv[dst + e] = th;
            td[dst + e] = (1.0 - th * th) * ad;
          } else if (op == OP_SIGMOID) {
            let sg: f64 = tgSigmoidVal(av);
            tv[dst + e] = sg;
            td[dst + e] = sg * (1.0 - sg) * ad;
          } else if (op == OP_RELU) {
            tv[dst + e] = av if av > 0.0 else 0.0;
            td[dst + e] = ad if av > 0.0 else 0.0;
          } else {
            let cdf: f64 = 0.5 * (1.0 + erf(av * INV_SQRT_2));
            let pdf: f64 = INV_SQRT_2PI * exp(-0.5 * av * av);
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
        let csrAddr: usize = tgNodeCsrAddr(g, i);
        if (csrAddr != 0) {
          let mat: CsrMatrix = csrAddr as CsrMatrix;
          for (let row: isize = 0; row < mat.rows; row += 1) {
            let accV: f64 = 0.0;
            let accD: f64 = 0.0;
            let s: isize = mat.rowPtr[row];
            let e: isize = mat.rowPtr[row + 1];
            for (let k: isize = s; k < e; k += 1) {
              let col: i32 = mat.colIdx[k] as i32;
              if (col >= 0 && col < xSz) {
                let w: f64 = mat.values[k];
                accV += w * tv[sl + col];
                accD += w * td[sl + col];
              }
            }
            tv[dst + (row as i32)] = accV;
            td[dst + (row as i32)] = accD;
          }
        }
      }
    }

    let outId: i32 = tgOutputNode(g);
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
  }
  return 0;
}

// Reverse-mode vector-Jacobian product (VJP) over TensorGraph with full 2D broadcast adjoints.
@alloc(ManualScratch)
export function tgVjp(g: TensorGraph, primalsPtr: f64*, cotangent: f64, outGradsPtr: f64*): i32 {
  if (!tgIsValid(g)) return -1;
  let n: i32 = g.nodeCount;
  if (n <= 0) return -1;

  let savedPos: usize = scratchMark();
  unsafe {
    let fwdOff = scratchAlloc((n as usize) * 4) as i32*;
    let totalElems: i32 = 0;
    for (let i: i32 = 0; i < n; i += 1) {
      fwdOff[i] = totalElems;
      let sz: i32 = g.s0Ptr[i] * g.s1Ptr[i];
      totalElems += sz if sz > 0 else 1;
    }

    let fwd = scratchAlloc((totalElems as usize) * 8) as f64*;
    let adj = scratchAlloc((totalElems as usize) * 8) as f64*;
    let hasIn: bool = (primalsPtr as usize) != 0;

    // Forward pass recording all primal intermediates.
    for (let i: i32 = 0; i < n; i += 1) {
      let op: i32 = g.opPtr[i];
      let dst: i32 = fwdOff[i];
      let outR: i32 = g.s0Ptr[i];
      let outC: i32 = g.s1Ptr[i];
      let sz: i32 = outR * outC;

      if (op == OP_CONST) {
        fwd[dst] = g.valPtr[i];
      } else if (op == OP_INPUT || op == OP_VAR) {
        let idx: i32 = g.lhsPtr[i];
        for (let e: i32 = 0; e < sz; e += 1) {
          fwd[dst + e] = primalsPtr[idx + e] if hasIn else 0.0;
        }
      } else if (op == OP_DER) {
        fwd[dst] = 0.0;
      } else if (
        op == OP_ADD || op == OP_SUB || op == OP_MUL || op == OP_DIV || op == OP_EQ || op == OP_SOLVE
      ) {
        let l: i32 = g.lhsPtr[i];
        let r: i32 = g.rhsPtr[i];
        let sl: i32 = fwdOff[l];
        let sr: i32 = fwdOff[r];
        let lR: i32 = g.s0Ptr[l];
        let lC: i32 = g.s1Ptr[l];
        let rR: i32 = g.s0Ptr[r];
        let rC: i32 = g.s1Ptr[r];
        for (let row: i32 = 0; row < outR; row += 1) {
          let lr: i32 = row if lR > 1 else 0;
          let rr: i32 = row if rR > 1 else 0;
          for (let col: i32 = 0; col < outC; col += 1) {
            let lc: i32 = col if lC > 1 else 0;
            let rc: i32 = col if rC > 1 else 0;
            let lv: f64 = fwd[sl + lr * lC + lc];
            let rv: f64 = fwd[sr + rr * rC + rc];
            let di: i32 = dst + row * outC + col;
            if (op == OP_ADD) fwd[di] = lv + rv;
            else if (op == OP_SUB || op == OP_EQ) fwd[di] = lv - rv;
            else if (op == OP_MUL) fwd[di] = lv * rv;
            else if (op == OP_DIV) fwd[di] = lv / rv;
            else fwd[di] = rv / lv;
          }
        }
      } else if (
        op == OP_NEG ||
        op == OP_SIN ||
        op == OP_COS ||
        op == OP_EXP ||
        op == OP_LOG ||
        op == OP_SQRT ||
        op == OP_TANH ||
        op == OP_SIGMOID ||
        op == OP_RELU ||
        op == OP_GELU
      ) {
        let l: i32 = g.lhsPtr[i];
        let sl: i32 = fwdOff[l];
        for (let e: i32 = 0; e < sz; e += 1) {
          let lv: f64 = fwd[sl + e];
          if (op == OP_NEG) fwd[dst + e] = -lv;
          else if (op == OP_SIN) fwd[dst + e] = sin(lv);
          else if (op == OP_COS) fwd[dst + e] = cos(lv);
          else if (op == OP_EXP) fwd[dst + e] = exp(lv);
          else if (op == OP_LOG) fwd[dst + e] = log(lv);
          else if (op == OP_SQRT) fwd[dst + e] = sqrt(lv);
          else if (op == OP_TANH) fwd[dst + e] = tanh(lv);
          else if (op == OP_SIGMOID) fwd[dst + e] = tgSigmoidVal(lv);
          else if (op == OP_RELU) fwd[dst + e] = lv if lv > 0.0 else 0.0;
          else fwd[dst + e] = 0.5 * lv * (1.0 + erf(lv * INV_SQRT_2));
        }
      } else if (op == OP_SUM) {
        let l: i32 = g.lhsPtr[i];
        let sl: i32 = fwdOff[l];
        let lsz: i32 = g.s0Ptr[l] * g.s1Ptr[l];
        let acc: f64 = 0.0;
        for (let e: i32 = 0; e < lsz; e += 1) acc += fwd[sl + e];
        fwd[dst] = acc;
      } else if (op == OP_REDUCE_MAX) {
        let l: i32 = g.lhsPtr[i];
        let sl: i32 = fwdOff[l];
        let lsz: i32 = g.s0Ptr[l] * g.s1Ptr[l];
        let mx: f64 = fwd[sl] if lsz > 0 else 0.0;
        for (let e: i32 = 1; e < lsz; e += 1) {
          if (fwd[sl + e] > mx) mx = fwd[sl + e];
        }
        fwd[dst] = mx;
      } else if (op == OP_SOFTMAX) {
        let l: i32 = g.lhsPtr[i];
        let sl: i32 = fwdOff[l];
        let rows: i32 = g.s0Ptr[l];
        let cols: i32 = g.s1Ptr[l];
        for (let r: i32 = 0; r < rows; r += 1) {
          let off: i32 = r * cols;
          let mx: f64 = fwd[sl + off];
          for (let c: i32 = 1; c < cols; c += 1) {
            if (fwd[sl + off + c] > mx) mx = fwd[sl + off + c];
          }
          let sumE: f64 = 0.0;
          for (let c: i32 = 0; c < cols; c += 1) {
            let ev: f64 = exp(fwd[sl + off + c] - mx);
            fwd[dst + off + c] = ev;
            sumE += ev;
          }
          for (let c: i32 = 0; c < cols; c += 1) fwd[dst + off + c] /= sumE;
        }
      } else if (op == OP_LAYERNORM) {
        let l: i32 = g.lhsPtr[i];
        let sl: i32 = fwdOff[l];
        let rows: i32 = g.s0Ptr[l];
        let cols: i32 = g.s1Ptr[l];
        let invC: f64 = 1.0 / (cols as f64);
        for (let r: i32 = 0; r < rows; r += 1) {
          let off: i32 = r * cols;
          let mean: f64 = 0.0;
          for (let c: i32 = 0; c < cols; c += 1) mean += fwd[sl + off + c];
          mean *= invC;
          let v: f64 = 0.0;
          for (let c: i32 = 0; c < cols; c += 1) {
            let d: f64 = fwd[sl + off + c] - mean;
            v += d * d;
          }
          let invStd: f64 = 1.0 / sqrt(v * invC + 1e-5);
          for (let c: i32 = 0; c < cols; c += 1) {
            fwd[dst + off + c] = (fwd[sl + off + c] - mean) * invStd;
          }
        }
      } else if (op == OP_WHERE) {
        let l: i32 = g.lhsPtr[i];
        let r: i32 = g.rhsPtr[i];
        let cnd: i32 = g.auxPtr[i];
        let sl: i32 = fwdOff[l];
        let sr: i32 = fwdOff[r];
        let sc: i32 = fwdOff[cnd];
        for (let e: i32 = 0; e < sz; e += 1) {
          fwd[dst + e] = fwd[sl + e] if fwd[sc + e] > 0.0 else fwd[sr + e];
        }
      } else if (op == OP_CONV2D) {
        let l: i32 = g.lhsPtr[i];
        let r: i32 = g.rhsPtr[i];
        let sl: i32 = fwdOff[l];
        let sr: i32 = fwdOff[r];
        let inW: i32 = g.s1Ptr[l];
        let kH: i32 = g.s0Ptr[r];
        let kW: i32 = g.s1Ptr[r];
        for (let oh: i32 = 0; oh < outR; oh += 1) {
          for (let ow: i32 = 0; ow < outC; ow += 1) {
            let acc: f64 = 0.0;
            for (let kh: i32 = 0; kh < kH; kh += 1) {
              for (let kw: i32 = 0; kw < kW; kw += 1) {
                acc += fwd[sl + (oh + kh) * inW + (ow + kw)] * fwd[sr + kh * kW + kw];
              }
            }
            fwd[dst + oh * outC + ow] = acc;
          }
        }
      } else if (op == OP_MATMUL) {
        let l: i32 = g.lhsPtr[i];
        let r: i32 = g.rhsPtr[i];
        let sl: i32 = fwdOff[l];
        let sr: i32 = fwdOff[r];
        let m: i32 = g.s0Ptr[l];
        let k: i32 = g.s1Ptr[l];
        let cols: i32 = g.s1Ptr[r];
        for (let row: i32 = 0; row < m; row += 1) {
          for (let col: i32 = 0; col < cols; col += 1) {
            let acc: f64 = 0.0;
            for (let j: i32 = 0; j < k; j += 1) {
              acc += fwd[sl + row * k + j] * fwd[sr + j * cols + col];
            }
            fwd[dst + row * cols + col] = acc;
          }
        }
      } else if (op == OP_CSR_MATVEC) {
        let l: i32 = g.lhsPtr[i];
        let sl: i32 = fwdOff[l];
        let xSz: i32 = g.s0Ptr[l] * g.s1Ptr[l];
        let csrAddr: usize = tgNodeCsrAddr(g, i);
        if (csrAddr != 0) {
          let mat: CsrMatrix = csrAddr as CsrMatrix;
          for (let row: isize = 0; row < mat.rows; row += 1) {
            let acc: f64 = 0.0;
            let s: isize = mat.rowPtr[row];
            let e: isize = mat.rowPtr[row + 1];
            for (let k: isize = s; k < e; k += 1) {
              let col: i32 = mat.colIdx[k] as i32;
              if (col >= 0 && col < xSz) acc += mat.values[k] * fwd[sl + col];
            }
            fwd[dst + (row as i32)] = acc;
          }
        }
      }
    }

    let hasOutGrads: bool = (outGradsPtr as usize) != 0;
    if (hasOutGrads) {
      for (let k: i32 = 0; k < g.inputCount; k += 1) outGradsPtr[k] = 0.0;
    }

    let outId: i32 = tgOutputNode(g);
    if (outId >= 0 && outId < n) {
      let outOff: i32 = fwdOff[outId];
      let outSz: i32 = g.s0Ptr[outId] * g.s1Ptr[outId];
      for (let e: i32 = 0; e < outSz; e += 1) adj[outOff + e] = cotangent;
    }

    // Backward reverse pass.
    let i: i32 = n - 1;
    while (i >= 0) {
      let op: i32 = g.opPtr[i];
      let dst: i32 = fwdOff[i];
      let outR: i32 = g.s0Ptr[i];
      let outC: i32 = g.s1Ptr[i];
      let sz: i32 = outR * outC;

      if (op == OP_INPUT || op == OP_VAR) {
        if (hasOutGrads) {
          let idx: i32 = g.lhsPtr[i];
          for (let e: i32 = 0; e < sz; e += 1) outGradsPtr[idx + e] += adj[dst + e];
        }
      } else if (op == OP_DER) {
        let varNode: i32 = g.lhsPtr[i];
        if (varNode >= 0 && varNode < n) adj[fwdOff[varNode]] += adj[dst];
      } else if (
        op == OP_ADD || op == OP_SUB || op == OP_MUL || op == OP_DIV || op == OP_EQ || op == OP_SOLVE
      ) {
        let l: i32 = g.lhsPtr[i];
        let r: i32 = g.rhsPtr[i];
        let sl: i32 = fwdOff[l];
        let sr: i32 = fwdOff[r];
        let lR: i32 = g.s0Ptr[l];
        let lC: i32 = g.s1Ptr[l];
        let rR: i32 = g.s0Ptr[r];
        let rC: i32 = g.s1Ptr[r];
        for (let row: i32 = 0; row < outR; row += 1) {
          let lr: i32 = row if lR > 1 else 0;
          let rr: i32 = row if rR > 1 else 0;
          for (let col: i32 = 0; col < outC; col += 1) {
            let di: i32 = dst + row * outC + col;
            let cot: f64 = adj[di];
            if (cot == 0.0) continue;
            let lc: i32 = col if lC > 1 else 0;
            let rc: i32 = col if rC > 1 else 0;
            let li: i32 = sl + lr * lC + lc;
            let ri: i32 = sr + rr * rC + rc;
            if (op == OP_ADD) {
              adj[li] += cot;
              adj[ri] += cot;
            } else if (op == OP_SUB || op == OP_EQ) {
              adj[li] += cot;
              adj[ri] -= cot;
            } else if (op == OP_MUL) {
              adj[li] += cot * fwd[ri];
              adj[ri] += cot * fwd[li];
            } else if (op == OP_DIV) {
              let a: f64 = fwd[li];
              let b: f64 = fwd[ri];
              adj[li] += cot / b;
              adj[ri] -= (cot * a) / (b * b);
            } else {
              let a: f64 = fwd[li];
              let x: f64 = fwd[di];
              let db: f64 = cot / a;
              adj[ri] += db;
              adj[li] -= db * x;
            }
          }
        }
      } else if (
        op == OP_NEG ||
        op == OP_SIN ||
        op == OP_COS ||
        op == OP_EXP ||
        op == OP_LOG ||
        op == OP_SQRT ||
        op == OP_TANH ||
        op == OP_SIGMOID ||
        op == OP_RELU ||
        op == OP_GELU
      ) {
        let l: i32 = g.lhsPtr[i];
        let sl: i32 = fwdOff[l];
        for (let e: i32 = 0; e < sz; e += 1) {
          let cot: f64 = adj[dst + e];
          if (cot == 0.0) continue;
          let x: f64 = fwd[sl + e];
          if (op == OP_NEG) {
            adj[sl + e] -= cot;
          } else if (op == OP_SIN) {
            adj[sl + e] += cot * cos(x);
          } else if (op == OP_COS) {
            adj[sl + e] -= cot * sin(x);
          } else if (op == OP_EXP) {
            adj[sl + e] += cot * fwd[dst + e];
          } else if (op == OP_LOG) {
            adj[sl + e] += cot / x;
          } else if (op == OP_SQRT) {
            adj[sl + e] += cot * (0.5 / fwd[dst + e]);
          } else if (op == OP_TANH) {
            let th: f64 = fwd[dst + e];
            adj[sl + e] += cot * (1.0 - th * th);
          } else if (op == OP_SIGMOID) {
            let sg: f64 = fwd[dst + e];
            adj[sl + e] += cot * sg * (1.0 - sg);
          } else if (op == OP_RELU) {
            if (x > 0.0) adj[sl + e] += cot;
          } else {
            let cdf: f64 = 0.5 * (1.0 + erf(x * INV_SQRT_2));
            let pdf: f64 = INV_SQRT_2PI * exp(-0.5 * x * x);
            adj[sl + e] += cot * (cdf + x * pdf);
          }
        }
      } else if (op == OP_SUM) {
        let cot: f64 = adj[dst];
        if (cot != 0.0) {
          let l: i32 = g.lhsPtr[i];
          let sl: i32 = fwdOff[l];
          let lsz: i32 = g.s0Ptr[l] * g.s1Ptr[l];
          for (let e: i32 = 0; e < lsz; e += 1) adj[sl + e] += cot;
        }
      } else if (op == OP_REDUCE_MAX) {
        let cot: f64 = adj[dst];
        if (cot != 0.0) {
          let l: i32 = g.lhsPtr[i];
          let sl: i32 = fwdOff[l];
          let lsz: i32 = g.s0Ptr[l] * g.s1Ptr[l];
          let mx: f64 = fwd[dst];
          for (let e: i32 = 0; e < lsz; e += 1) {
            if (fwd[sl + e] == mx) {
              adj[sl + e] += cot;
              break;
            }
          }
        }
      } else if (op == OP_SOFTMAX) {
        let l: i32 = g.lhsPtr[i];
        let sl: i32 = fwdOff[l];
        let rows: i32 = g.s0Ptr[l];
        let cols: i32 = g.s1Ptr[l];
        for (let r: i32 = 0; r < rows; r += 1) {
          let off: i32 = r * cols;
          let dot: f64 = 0.0;
          for (let c: i32 = 0; c < cols; c += 1) dot += adj[dst + off + c] * fwd[dst + off + c];
          for (let c: i32 = 0; c < cols; c += 1) {
            adj[sl + off + c] += fwd[dst + off + c] * (adj[dst + off + c] - dot);
          }
        }
      } else if (op == OP_LAYERNORM) {
        let l: i32 = g.lhsPtr[i];
        let sl: i32 = fwdOff[l];
        let rows: i32 = g.s0Ptr[l];
        let cols: i32 = g.s1Ptr[l];
        let invC: f64 = 1.0 / (cols as f64);
        for (let r: i32 = 0; r < rows; r += 1) {
          let off: i32 = r * cols;
          let mean: f64 = 0.0;
          for (let c: i32 = 0; c < cols; c += 1) mean += fwd[sl + off + c];
          mean *= invC;
          let v: f64 = 0.0;
          for (let c: i32 = 0; c < cols; c += 1) {
            let d: f64 = fwd[sl + off + c] - mean;
            v += d * d;
          }
          let invStd: f64 = 1.0 / sqrt(v * invC + 1e-5);
          let sumDy: f64 = 0.0;
          let sumDyXh: f64 = 0.0;
          for (let c: i32 = 0; c < cols; c += 1) {
            let dy: f64 = adj[dst + off + c];
            sumDy += dy;
            sumDyXh += dy * fwd[dst + off + c];
          }
          for (let c: i32 = 0; c < cols; c += 1) {
            adj[sl + off + c] +=
              invStd * (adj[dst + off + c] - invC * (sumDy + fwd[dst + off + c] * sumDyXh));
          }
        }
      } else if (op == OP_WHERE) {
        let l: i32 = g.lhsPtr[i];
        let r: i32 = g.rhsPtr[i];
        let cnd: i32 = g.auxPtr[i];
        let sl: i32 = fwdOff[l];
        let sr: i32 = fwdOff[r];
        let sc: i32 = fwdOff[cnd];
        for (let e: i32 = 0; e < sz; e += 1) {
          if (fwd[sc + e] > 0.0) adj[sl + e] += adj[dst + e];
          else adj[sr + e] += adj[dst + e];
        }
      } else if (op == OP_CONV2D) {
        let l: i32 = g.lhsPtr[i];
        let r: i32 = g.rhsPtr[i];
        let sl: i32 = fwdOff[l];
        let sr: i32 = fwdOff[r];
        let inW: i32 = g.s1Ptr[l];
        let kH: i32 = g.s0Ptr[r];
        let kW: i32 = g.s1Ptr[r];
        for (let oh: i32 = 0; oh < outR; oh += 1) {
          for (let ow: i32 = 0; ow < outC; ow += 1) {
            let cot: f64 = adj[dst + oh * outC + ow];
            if (cot == 0.0) continue;
            for (let kh: i32 = 0; kh < kH; kh += 1) {
              for (let kw: i32 = 0; kw < kW; kw += 1) {
                let xIdx: i32 = sl + (oh + kh) * inW + (ow + kw);
                let wIdx: i32 = sr + kh * kW + kw;
                adj[xIdx] += cot * fwd[wIdx];
                adj[wIdx] += cot * fwd[xIdx];
              }
            }
          }
        }
      } else if (op == OP_MATMUL) {
        let l: i32 = g.lhsPtr[i];
        let r: i32 = g.rhsPtr[i];
        let sl: i32 = fwdOff[l];
        let sr: i32 = fwdOff[r];
        let m: i32 = g.s0Ptr[l];
        let k: i32 = g.s1Ptr[l];
        let cols: i32 = g.s1Ptr[r];
        for (let row: i32 = 0; row < m; row += 1) {
          for (let col: i32 = 0; col < cols; col += 1) {
            let cot: f64 = adj[dst + row * cols + col];
            if (cot == 0.0) continue;
            for (let j: i32 = 0; j < k; j += 1) {
              adj[sl + row * k + j] += cot * fwd[sr + j * cols + col];
              adj[sr + j * cols + col] += fwd[sl + row * k + j] * cot;
            }
          }
        }
      } else if (op == OP_CSR_MATVEC) {
        let l: i32 = g.lhsPtr[i];
        let sl: i32 = fwdOff[l];
        let xSz: i32 = g.s0Ptr[l] * g.s1Ptr[l];
        let csrAddr: usize = tgNodeCsrAddr(g, i);
        if (csrAddr != 0) {
          let mat: CsrMatrix = csrAddr as CsrMatrix;
          for (let row: isize = 0; row < mat.rows; row += 1) {
            let cot: f64 = adj[dst + (row as i32)];
            if (cot == 0.0) continue;
            let s: isize = mat.rowPtr[row];
            let e: isize = mat.rowPtr[row + 1];
            for (let k: isize = s; k < e; k += 1) {
              let col: i32 = mat.colIdx[k] as i32;
              if (col >= 0 && col < xSz) adj[sl + col] += mat.values[k] * cot;
            }
          }
        }
      }

      i -= 1;
    }
  }
  scratchReset(savedPos);
  return 0;
}

export function tgGrad(g: TensorGraph, primalsPtr: f64*, outGradsPtr: f64*): i32 {
  return tgVjp(g, primalsPtr, 1.0, outGradsPtr);
}
