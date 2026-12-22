// SPDX-License-Identifier: AGPL-3.0-or-later
// TensorGraph Compiler (constant folding, CSE, DCE, operator fusion, liveness scratch planning),
// Reverse/Forward AD transforms, vmap/scan, and cache-tiled matmul/transpose transforms.
import { alloc, scratchAlloc, scratchMark, scratchReset } from "../mem/arena";
import { cos, exp, log, sin, sqrt, tanh } from "../core/math";
import { erf } from "../math/dist";
import { CsrMatrix } from "../math/sparse";
import {
  OP_ADD,
  OP_CONST,
  OP_CONV2D,
  OP_COS,
  OP_CSR_MATVEC,
  OP_DER,
  OP_DIV,
  OP_EQ,
  OP_EXP,
  OP_GELU,
  OP_INPUT,
  OP_LAYERNORM,
  OP_LOG,
  OP_MATMUL,
  OP_MUL,
  OP_NEG,
  OP_REDUCE_MAX,
  OP_RELU,
  OP_SIGMOID,
  OP_SIN,
  OP_SOFTMAX,
  OP_SOLVE,
  OP_SQRT,
  OP_SUB,
  OP_SUM,
  OP_TANH,
  OP_VAR,
  OP_WHERE,
  TensorGraph,
  tgAdd,
  tgConst,
  tgConv2d,
  tgCos,
  tgCsrMatvec,
  tgDer,
  tgDiv,
  tgEq,
  tgEvalDual,
  tgEvalTape,
  tgExp,
  tgGelu,
  tgGrad,
  tgInputCount,
  tgInputShape,
  tgIsValid,
  tgLayerNorm,
  tgLog,
  tgMatmul,
  tgMul,
  tgNeg,
  tgNew,
  tgNodeCsrAddr,
  tgOutputNode,
  tgOutputSize,
  tgPlanScratch,
  tgReduceMax,
  tgRelu,
  tgSetNodeShape,
  tgSetOutput,
  tgSigmoid,
  tgSin,
  tgSoftmax,
  tgSolve,
  tgSqrt,
  tgSub,
  tgSum,
  tgTanh,
  tgVar,
  tgVjp,
  tgWhere,
} from "./tensor-graph";
import { Tensor, tensor2D, tensor4D, tensorGet2, tensorIsValid, tensorNull } from "./tensor";
import { TensorF32, tf322D, tf32IsValid, tf32Null } from "./tensor-f32";

export const TF_OP_FMA: i32 = 101; // s0 * s1 + s2
export const TF_OP_FNMA: i32 = 102; // s2 - s0 * s1
export const TF_OP_FMS: i32 = 103; // s0 * s1 - s2
export const TF_OP_MATMUL_RELU: i32 = 104; // max(0, matmul(s0, s1))
export const TF_OP_ADD_RELU: i32 = 105; // max(0, s0 + s1) (supports 2D broadcast)

const TF_INV_SQRT_2: f64 = 0.7071067811865475;
const TF_INV_SQRT_2PI: f64 = 0.3989422804014327;

function tfSigmoidVal(x: f64): f64 {
  return 1.0 / (1.0 + exp(-x));
}

export class TransformPlan {
  optGraph: TensorGraph;
  opPtr: i32*;
  dstPtr: i32*;
  s0Ptr: i32*;
  s1Ptr: i32*;
  s2Ptr: i32*;
  auxPtr: i32*;
  shape0Ptr: i32*;
  shape1Ptr: i32*;
  constPtr: f64*;
  instCount: i32;
  inputCount: i32;
  scratchSlots: i32;
  scratchPtr: f64*;
  outSlot: i32;
  outSize: i32;
  csrArr: usize*;
  csrCount: i32;
}

export function tfPlanIsValid(p: TransformPlan): bool {
  unsafe {
    return (p as usize) != 0;
  }
}

export function tfJvp(
  g: TensorGraph,
  primalsPtr: f64*,
  tangentsPtr: f64*,
  outValPtr: f64*,
  outTanPtr: f64*
): i32 {
  return tgEvalDual(g, primalsPtr, tangentsPtr, outValPtr, outTanPtr);
}

export function tfVjp(g: TensorGraph, primalsPtr: f64*, cotangent: f64, outGradsPtr: f64*): i32 {
  return tgVjp(g, primalsPtr, cotangent, outGradsPtr);
}

export function tfGrad(g: TensorGraph, primalsPtr: f64*, outGradsPtr: f64*): i32 {
  return tgGrad(g, primalsPtr, outGradsPtr);
}

// Batched map (vmap) evaluating a TensorGraph over `batchSize` independent input rows.
export function tfVmap(
  g: TensorGraph,
  batchSize: i32,
  batchInputsPtr: f64*,
  outBatchPtr: f64*
): i32 {
  if (!tgIsValid(g) || batchSize < 0) return -1;
  let inDim: i32 = tgInputCount(g);
  let outDim: i32 = tgOutputSize(g);
  if (outDim <= 0) return -1;
  tgPlanScratch(g);
  unsafe {
    let inBase: usize = batchInputsPtr as usize;
    let outBase: usize = outBatchPtr as usize;
    for (let b: i32 = 0; b < batchSize; b += 1) {
      let inSlice = (inBase + ((b * inDim) as usize) * 8) as f64*;
      let outSlice = (outBase + ((b * outDim) as usize) * 8) as f64*;
      if (tgEvalTape(g, inSlice, outSlice) != 0) return -1;
    }
  }
  return 0;
}

// Batched map (vmap) evaluating a compiled/fused TransformPlan over `batchSize` rows.
export function tfVmapPlan(
  plan: TransformPlan,
  batchSize: i32,
  batchInputsPtr: f64*,
  outBatchPtr: f64*
): i32 {
  if (!tfPlanIsValid(plan) || batchSize < 0) return -1;
  let inDim: i32 = plan.inputCount;
  let outDim: i32 = plan.outSize;
  if (outDim <= 0) return -1;
  unsafe {
    let inBase: usize = batchInputsPtr as usize;
    let outBase: usize = outBatchPtr as usize;
    for (let b: i32 = 0; b < batchSize; b += 1) {
      let inSlice = (inBase + ((b * inDim) as usize) * 8) as f64*;
      let outSlice = (outBase + ((b * outDim) as usize) * 8) as f64*;
      if (tfRun(plan, inSlice, outSlice) != 0) return -1;
    }
  }
  return 0;
}

@alloc(ManualScratch)
export function tfScan(
  stepG: TensorGraph,
  initState: f64,
  xsPtr: f64*,
  len: i32,
  outStatesPtr: f64*
): f64 {
  if (!tgIsValid(stepG) || len <= 0) return initState;
  tgPlanScratch(stepG);
  let savedPos: usize = scratchMark();
  let state: f64 = initState;
  unsafe {
    let stepIn = scratchAlloc(16) as f64*;
    let stepOut = scratchAlloc(8) as f64*;
    let hasOut: bool = (outStatesPtr as usize) != 0;
    let hasXs: bool = (xsPtr as usize) != 0;
    for (let t: i32 = 0; t < len; t += 1) {
      stepIn[0] = state;
      stepIn[1] = xsPtr[t] if hasXs else 0.0;
      tgEvalTape(stepG, stepIn, stepOut);
      state = stepOut[0];
      if (hasOut) outStatesPtr[t] = state;
    }
  }
  scratchReset(savedPos);
  return state;
}

@alloc(ManualScratch)
export function tfScanGrad(
  stepG: TensorGraph,
  initState: f64,
  xsPtr: f64*,
  len: i32,
  dLossDState: f64,
  outDXsPtr: f64*
): f64 {
  if (!tgIsValid(stepG) || len <= 0) return dLossDState;
  tgPlanScratch(stepG);
  let savedPos: usize = scratchMark();
  let adjState: f64 = dLossDState;
  unsafe {
    let states = scratchAlloc((len as usize) * 8) as f64*;
    let stepIn = scratchAlloc(16) as f64*;
    let stepOut = scratchAlloc(8) as f64*;
    let stepGrad = scratchAlloc(16) as f64*;
    let hasXs: bool = (xsPtr as usize) != 0;
    let hasDXs: bool = (outDXsPtr as usize) != 0;
    let cur: f64 = initState;
    for (let t: i32 = 0; t < len; t += 1) {
      stepIn[0] = cur;
      stepIn[1] = xsPtr[t] if hasXs else 0.0;
      tgEvalTape(stepG, stepIn, stepOut);
      cur = stepOut[0];
      states[t] = cur;
    }
    let t: i32 = len - 1;
    while (t >= 0) {
      let prevState: f64 = states[t - 1] if t > 0 else initState;
      stepIn[0] = prevState;
      stepIn[1] = xsPtr[t] if hasXs else 0.0;
      tgVjp(stepG, stepIn, adjState, stepGrad);
      adjState = stepGrad[0];
      if (hasDXs) outDXsPtr[t] = stepGrad[1];
      t -= 1;
    }
  }
  scratchReset(savedPos);
  return adjState;
}

// --- Graph Optimization & Operator Fusion Helpers ---

function tfIsConstVal(opt: TensorGraph, id: i32, target: f64): bool {
  if (id < 0 || id >= opt.nodeCount) return false;
  unsafe {
    return opt.opPtr[id] == OP_CONST && opt.valPtr[id] == target;
  }
}

function tfIsScalarNode(opt: TensorGraph, id: i32): bool {
  if (id < 0 || id >= opt.nodeCount) return false;
  unsafe {
    return opt.s0Ptr[id] == 1 && opt.s1Ptr[id] == 1;
  }
}

function tfFindOptCse(
  opt: TensorGraph,
  op: i32,
  lhs: i32,
  rhs: i32,
  s0: i32,
  s1: i32,
  val: f64
): i32 {
  unsafe {
    for (let i: i32 = 0; i < opt.nodeCount; i += 1) {
      if (
        opt.opPtr[i] == op &&
        opt.lhsPtr[i] == lhs &&
        opt.rhsPtr[i] == rhs &&
        opt.s0Ptr[i] == s0 &&
        opt.s1Ptr[i] == s1 &&
        (op != OP_CONST || opt.valPtr[i] == val)
      ) {
        return i;
      }
    }
  }
  return -1;
}

function tfAddOptConst(opt: TensorGraph, val: f64): i32 {
  let found: i32 = tfFindOptCse(opt, OP_CONST, -1, -1, 1, 1, val);
  return found if found >= 0 else tgConst(opt, val);
}

function tfAddOptUn(opt: TensorGraph, op: i32, a: i32): i32 {
  let s0: i32 = 1;
  let s1: i32 = 1;
  unsafe {
    if (a >= 0 && a < opt.nodeCount) {
      s0 = opt.s0Ptr[a];
      s1 = opt.s1Ptr[a];
    }
  }
  let found: i32 = tfFindOptCse(opt, op, a, -1, s0, s1, 0.0);
  if (found >= 0) return found;
  if (op == OP_NEG) return tgNeg(opt, a);
  if (op == OP_SIN) return tgSin(opt, a);
  if (op == OP_COS) return tgCos(opt, a);
  if (op == OP_EXP) return tgExp(opt, a);
  if (op == OP_LOG) return tgLog(opt, a);
  if (op == OP_SQRT) return tgSqrt(opt, a);
  if (op == OP_TANH) return tgTanh(opt, a);
  if (op == OP_SIGMOID) return tgSigmoid(opt, a);
  if (op == OP_RELU) return tgRelu(opt, a);
  if (op == OP_GELU) return tgGelu(opt, a);
  if (op == OP_SOFTMAX) return tgSoftmax(opt, a);
  if (op == OP_LAYERNORM) return tgLayerNorm(opt, a);
  if (op == OP_REDUCE_MAX) return tgReduceMax(opt, a);
  return tgSum(opt, a);
}

function tfAddOptBin(opt: TensorGraph, op: i32, a: i32, b: i32): i32 {
  let s0: i32 = 1;
  let s1: i32 = 1;
  unsafe {
    if (op == OP_MATMUL) {
      if (a >= 0 && a < opt.nodeCount) s0 = opt.s0Ptr[a];
      if (b >= 0 && b < opt.nodeCount) s1 = opt.s1Ptr[b];
    } else {
      let sa0: i32 = opt.s0Ptr[a] if (a >= 0 && a < opt.nodeCount) else 1;
      let sb0: i32 = opt.s0Ptr[b] if (b >= 0 && b < opt.nodeCount) else 1;
      let sa1: i32 = opt.s1Ptr[a] if (a >= 0 && a < opt.nodeCount) else 1;
      let sb1: i32 = opt.s1Ptr[b] if (b >= 0 && b < opt.nodeCount) else 1;
      s0 = sa0 if sa0 > sb0 else sb0;
      s1 = sa1 if sa1 > sb1 else sb1;
    }
  }
  let found: i32 = tfFindOptCse(opt, op, a, b, s0, s1, 0.0);
  if (found >= 0) return found;
  if (op == OP_ADD) return tgAdd(opt, a, b);
  if (op == OP_SUB) return tgSub(opt, a, b);
  if (op == OP_MUL) return tgMul(opt, a, b);
  if (op == OP_DIV) return tgDiv(opt, a, b);
  if (op == OP_EQ) return tgEq(opt, a, b);
  if (op == OP_SOLVE) return tgSolve(opt, a, b);
  return tgMatmul(opt, a, b);
}

@alloc(ManualScratch)
function tfMarkReachable(opt: TensorGraph, root: i32, reach: i32*): void {
  if (root < 0 || root >= opt.nodeCount) return;
  let savedPos: usize = scratchMark();
  unsafe {
    let stk = scratchAlloc((opt.nodeCount as usize) * 4) as i32*;
    let sp: i32 = 0;
    stk[sp] = root;
    sp += 1;
    while (sp > 0) {
      sp -= 1;
      let id: i32 = stk[sp];
      if (id < 0 || id >= opt.nodeCount || reach[id] != 0) continue;
      reach[id] = 1;
      let op: i32 = opt.opPtr[id];
      if (op != OP_CONST && op != OP_INPUT && op != OP_VAR) {
        let l: i32 = opt.lhsPtr[id];
        let r: i32 = opt.rhsPtr[id];
        if (l >= 0 && l < opt.nodeCount && reach[l] == 0) {
          stk[sp] = l;
          sp += 1;
        }
        if (r >= 0 && r < opt.nodeCount && reach[r] == 0) {
          stk[sp] = r;
          sp += 1;
        }
        if (op == OP_WHERE) {
          let cnd: i32 = opt.auxPtr[id];
          if (cnd >= 0 && cnd < opt.nodeCount && reach[cnd] == 0) {
            stk[sp] = cnd;
            sp += 1;
          }
        }
      }
    }
  }
  scratchReset(savedPos);
}

@alloc(ManualScratch)
function tfPlanSchedule(plan: TransformPlan): void {
  let n: i32 = plan.instCount;
  if (n <= 0) {
    plan.scratchSlots = 0;
    plan.outSlot = 0;
    plan.outSize = 0;
    return;
  }
  let savedPos: usize = scratchMark();
  unsafe {
    let nUsize: usize = n as usize;
    let lastUse = scratchAlloc(nUsize * 4) as i32*;
    let totalElems: i32 = 0;
    for (let i: i32 = 0; i < n; i += 1) {
      lastUse[i] = i;
      let sz: i32 = plan.shape0Ptr[i] * plan.shape1Ptr[i];
      totalElems += sz if sz > 0 else 1;
    }

    for (let i: i32 = 0; i < n; i += 1) {
      let op: i32 = plan.opPtr[i];
      if (op == OP_CONST || op == OP_INPUT || op == OP_VAR) continue;
      let a: i32 = plan.s0Ptr[i];
      let b: i32 = plan.s1Ptr[i];
      let c: i32 = plan.s2Ptr[i];
      let sz: i32 = plan.shape0Ptr[i] * plan.shape1Ptr[i];
      let asz: i32 = (plan.shape0Ptr[a] * plan.shape1Ptr[a]) if (a >= 0 && a < n) else sz;
      let bsz: i32 = (plan.shape0Ptr[b] * plan.shape1Ptr[b]) if (b >= 0 && b < n) else sz;
      let nonAlias: bool =
        op == OP_MATMUL ||
        op == TF_OP_MATMUL_RELU ||
        op == TF_OP_ADD_RELU ||
        op == OP_SUM ||
        op == OP_REDUCE_MAX ||
        op == OP_SOFTMAX ||
        op == OP_LAYERNORM ||
        op == OP_CONV2D ||
        op == OP_CSR_MATVEC ||
        asz != sz ||
        bsz != sz;
      let useEnd: i32 = (i + 1) if nonAlias else i;
      if (a >= 0 && a < n && useEnd > lastUse[a]) lastUse[a] = useEnd;
      if (b >= 0 && b < n && useEnd > lastUse[b]) lastUse[b] = useEnd;
      if (c >= 0 && c < n && useEnd > lastUse[c]) lastUse[c] = useEnd;
    }
    lastUse[n - 1] = n + 1;

    let slotFreeAt = scratchAlloc(((totalElems if totalElems > 0 else 1) as usize) * 4) as i32*;
    let totalSlots: i32 = 0;
    for (let i: i32 = 0; i < n; i += 1) {
      let sz: i32 = plan.shape0Ptr[i] * plan.shape1Ptr[i];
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
        totalSlots += sz;
      }
      plan.dstPtr[i] = found;
      let die: i32 = lastUse[i];
      for (let k: i32 = 0; k < sz; k += 1) slotFreeAt[found + k] = die;
    }

    plan.scratchSlots = totalSlots;
    plan.outSlot = plan.dstPtr[n - 1];
    plan.outSize = plan.shape0Ptr[n - 1] * plan.shape1Ptr[n - 1];
    plan.scratchPtr = alloc(((totalSlots if totalSlots > 0 else 1) as usize) * 8) as f64*;
  }
  scratchReset(savedPos);
}

// Compile a TensorGraph into a fused, CSE/DCE-optimized TransformPlan with static scratch reuse.
@alloc(ManualScratch)
export function tfCompile(src: TensorGraph): TransformPlan {
  if (!tgIsValid(src) || src.nodeCount <= 0) {
    unsafe {
      return 0 as TransformPlan;
    }
  }
  let n: i32 = src.nodeCount;
  let opt = tgNew(n + 8);
  let savedPos: usize = scratchMark();
  let plan = new TransformPlan();

  unsafe {
    let remap = scratchAlloc((n as usize) * 4) as i32*;

    // Pass 1: Constant folding + algebraic identities + CSE.
    for (let i: i32 = 0; i < n; i += 1) {
      let op: i32 = src.opPtr[i];
      let l: i32 = src.lhsPtr[i];
      let r: i32 = src.rhsPtr[i];
      let rl: i32 =
        remap[l] if (op != OP_CONST && op != OP_INPUT && op != OP_VAR && l >= 0) else l;
      let rr: i32 =
        remap[r] if (op != OP_CONST && op != OP_INPUT && op != OP_VAR && r >= 0) else r;
      let mapped: i32 = -1;

      if (op == OP_CONST) {
        mapped = tfAddOptConst(opt, src.valPtr[i]);
      } else if (op == OP_INPUT) {
        let s0: i32 = src.s0Ptr[i];
        let s1: i32 = src.s1Ptr[i];
        let found: i32 = tfFindOptCse(opt, OP_INPUT, l, -1, s0, s1, 0.0);
        mapped = found if found >= 0 else tgInputShape(opt, l, s0, s1);
      } else if (op == OP_VAR) {
        let found: i32 = tfFindOptCse(opt, OP_VAR, l, -1, 1, 1, 0.0);
        mapped = found if found >= 0 else tgVar(opt, l);
      } else if (op == OP_DER) {
        mapped = tgDer(opt, rl);
      } else if (op == OP_NEG) {
        if (opt.opPtr[rl] == OP_CONST) mapped = tfAddOptConst(opt, -opt.valPtr[rl]);
        else if (opt.opPtr[rl] == OP_NEG) mapped = opt.lhsPtr[rl];
        else mapped = tfAddOptUn(opt, OP_NEG, rl);
      } else if (op == OP_SIN || op == OP_COS || op == OP_EXP) {
        if (opt.opPtr[rl] == OP_CONST) {
          let v: f64 = opt.valPtr[rl];
          let fv: f64 = sin(v) if op == OP_SIN else (cos(v) if op == OP_COS else exp(v));
          mapped = tfAddOptConst(opt, fv);
        } else {
          mapped = tfAddOptUn(opt, op, rl);
        }
      } else if (
        op == OP_LOG ||
        op == OP_SQRT ||
        op == OP_TANH ||
        op == OP_SIGMOID ||
        op == OP_RELU ||
        op == OP_GELU ||
        op == OP_SOFTMAX ||
        op == OP_LAYERNORM ||
        op == OP_REDUCE_MAX
      ) {
        mapped = tfAddOptUn(opt, op, rl);
      } else if (op == OP_WHERE) {
        let rcnd: i32 = remap[src.auxPtr[i]] if src.auxPtr[i] >= 0 else -1;
        mapped = tgWhere(opt, rcnd, rl, rr);
      } else if (op == OP_CONV2D) {
        mapped = tgConv2d(opt, rl, rr);
      } else if (op == OP_SUM) {
        if (opt.opPtr[rl] == OP_CONST) mapped = rl;
        else mapped = tfAddOptUn(opt, OP_SUM, rl);
      } else if (op == OP_ADD) {
        if (opt.opPtr[rl] == OP_CONST && opt.opPtr[rr] == OP_CONST) {
          mapped = tfAddOptConst(opt, opt.valPtr[rl] + opt.valPtr[rr]);
        } else if (tfIsConstVal(opt, rl, 0.0) && tfIsScalarNode(opt, rr)) {
          mapped = rr;
        } else if (tfIsConstVal(opt, rr, 0.0) && tfIsScalarNode(opt, rl)) {
          mapped = rl;
        } else {
          mapped = tfAddOptBin(opt, OP_ADD, rl, rr);
        }
      } else if (op == OP_SUB || op == OP_EQ) {
        if (opt.opPtr[rl] == OP_CONST && opt.opPtr[rr] == OP_CONST) {
          mapped = tfAddOptConst(opt, opt.valPtr[rl] - opt.valPtr[rr]);
        } else if (op == OP_SUB && tfIsConstVal(opt, rr, 0.0) && tfIsScalarNode(opt, rl)) {
          mapped = rl;
        } else if (op == OP_SUB && tfIsConstVal(opt, rl, 0.0) && tfIsScalarNode(opt, rr)) {
          mapped = tfAddOptUn(opt, OP_NEG, rr);
        } else if (rl == rr && tfIsScalarNode(opt, rl)) {
          mapped = tfAddOptConst(opt, 0.0);
        } else {
          mapped = tfAddOptBin(opt, op, rl, rr);
        }
      } else if (op == OP_MUL) {
        if (opt.opPtr[rl] == OP_CONST && opt.opPtr[rr] == OP_CONST) {
          mapped = tfAddOptConst(opt, opt.valPtr[rl] * opt.valPtr[rr]);
        } else if (
          (tfIsConstVal(opt, rl, 0.0) || tfIsConstVal(opt, rr, 0.0)) &&
          tfIsScalarNode(opt, rl) &&
          tfIsScalarNode(opt, rr)
        ) {
          mapped = tfAddOptConst(opt, 0.0);
        } else if (tfIsConstVal(opt, rl, 1.0) && tfIsScalarNode(opt, rr)) {
          mapped = rr;
        } else if (tfIsConstVal(opt, rr, 1.0) && tfIsScalarNode(opt, rl)) {
          mapped = rl;
        } else if (tfIsConstVal(opt, rl, -1.0) && tfIsScalarNode(opt, rr)) {
          mapped = tfAddOptUn(opt, OP_NEG, rr);
        } else if (tfIsConstVal(opt, rr, -1.0) && tfIsScalarNode(opt, rl)) {
          mapped = tfAddOptUn(opt, OP_NEG, rl);
        } else {
          mapped = tfAddOptBin(opt, OP_MUL, rl, rr);
        }
      } else if (op == OP_DIV) {
        if (opt.opPtr[rl] == OP_CONST && opt.opPtr[rr] == OP_CONST) {
          mapped = tfAddOptConst(opt, opt.valPtr[rl] / opt.valPtr[rr]);
        } else if (tfIsConstVal(opt, rr, 1.0) && tfIsScalarNode(opt, rl)) {
          mapped = rl;
        } else if (tfIsConstVal(opt, rr, -1.0) && tfIsScalarNode(opt, rl)) {
          mapped = tfAddOptUn(opt, OP_NEG, rl);
        } else if (rl == rr && tfIsScalarNode(opt, rl) && !tfIsConstVal(opt, rl, 0.0)) {
          mapped = tfAddOptConst(opt, 1.0);
        } else {
          mapped = tfAddOptBin(opt, OP_DIV, rl, rr);
        }
      } else if (op == OP_SOLVE) {
        if (opt.opPtr[rl] == OP_CONST && opt.opPtr[rr] == OP_CONST) {
          mapped = tfAddOptConst(opt, opt.valPtr[rr] / opt.valPtr[rl]);
        } else {
          mapped = tfAddOptBin(opt, OP_SOLVE, rl, rr);
        }
      } else if (op == OP_MATMUL) {
        mapped = tfAddOptBin(opt, OP_MATMUL, rl, rr);
      } else if (op == OP_CSR_MATVEC) {
        let csrAddr: usize = tgNodeCsrAddr(src, i);
        if (csrAddr != 0) {
          let found: i32 = -1;
          for (let ci: i32 = 0; ci < opt.nodeCount; ci += 1) {
            if (
              opt.opPtr[ci] == OP_CSR_MATVEC &&
              opt.lhsPtr[ci] == rl &&
              tgNodeCsrAddr(opt, ci) == csrAddr
            ) {
              found = ci;
              break;
            }
          }
          mapped = found if found >= 0 else tgCsrMatvec(opt, csrAddr as CsrMatrix, rl);
        }
      }

      if (mapped >= 0 && (src.s0Ptr[i] != 1 || src.s1Ptr[i] != 1)) {
        if (opt.opPtr[mapped] != OP_CONST) {
          tgSetNodeShape(opt, mapped, src.s0Ptr[i], src.s1Ptr[i]);
        }
      }
      remap[i] = mapped;
    }

    let srcOut: i32 = tgOutputNode(src);
    let optOut: i32 = remap[srcOut] if (srcOut >= 0 && srcOut < n) else (opt.nodeCount - 1);
    tgSetOutput(opt, optOut);

    // Pass 2: Dead Code Elimination + Reference Counting for Fusion.
    let optN: i32 = opt.nodeCount;
    let optUsize: usize = optN as usize;
    let reach = scratchAlloc(optUsize * 4) as i32*;
    tfMarkReachable(opt, optOut, reach);

    let uses = scratchAlloc(optUsize * 4) as i32*;
    for (let i: i32 = 0; i < optN; i += 1) {
      if (reach[i] == 0) continue;
      let op: i32 = opt.opPtr[i];
      if (op != OP_CONST && op != OP_INPUT && op != OP_VAR) {
        let l: i32 = opt.lhsPtr[i];
        let r: i32 = opt.rhsPtr[i];
        if (l >= 0 && l < optN) uses[l] += 1;
        if (r >= 0 && r < optN) uses[r] += 1;
        if (op == OP_WHERE) {
          let cnd: i32 = opt.auxPtr[i];
          if (cnd >= 0 && cnd < optN) uses[cnd] += 1;
        }
      }
    }

    // Pass 3: Detect fusable patterns: FMA/FNMA/FMS, MATMUL+RELU, ADD+RELU.
    let fusedSkip = scratchAlloc(optUsize * 4) as i32*;
    let instTotal: i32 = 0;
    let csrTotal: i32 = 0;
    for (let i: i32 = 0; i < optN; i += 1) {
      if (reach[i] == 0) continue;
      let op: i32 = opt.opPtr[i];
      if (op == OP_ADD && tfIsScalarNode(opt, i)) {
        let l: i32 = opt.lhsPtr[i];
        let r: i32 = opt.rhsPtr[i];
        if (l >= 0 && opt.opPtr[l] == OP_MUL && uses[l] == 1 && tfIsScalarNode(opt, l)) {
          fusedSkip[l] = 1;
        } else if (r >= 0 && opt.opPtr[r] == OP_MUL && uses[r] == 1 && tfIsScalarNode(opt, r)) {
          fusedSkip[r] = 1;
        }
      } else if (op == OP_SUB && tfIsScalarNode(opt, i)) {
        let l: i32 = opt.lhsPtr[i];
        let r: i32 = opt.rhsPtr[i];
        if (r >= 0 && opt.opPtr[r] == OP_MUL && uses[r] == 1 && tfIsScalarNode(opt, r)) {
          fusedSkip[r] = 1;
        } else if (l >= 0 && opt.opPtr[l] == OP_MUL && uses[l] == 1 && tfIsScalarNode(opt, l)) {
          fusedSkip[l] = 1;
        }
      } else if (op == OP_RELU) {
        let l: i32 = opt.lhsPtr[i];
        if (l >= 0 && opt.opPtr[l] == OP_MATMUL && uses[l] == 1) {
          fusedSkip[l] = 1;
        } else if (l >= 0 && opt.opPtr[l] == OP_ADD && uses[l] == 1) {
          fusedSkip[l] = 1;
        }
      }
      if (op == OP_CSR_MATVEC) csrTotal += 1;
    }
    for (let i: i32 = 0; i < optN; i += 1) {
      if (reach[i] != 0 && fusedSkip[i] == 0) instTotal += 1;
    }

    let instCap: i32 = instTotal if instTotal > 0 else 1;
    let instCapU: usize = instCap as usize;
    plan.optGraph = opt;
    plan.instCount = instCap;
    plan.opPtr = alloc(instCapU * 4) as i32*;
    plan.dstPtr = alloc(instCapU * 4) as i32*;
    plan.s0Ptr = alloc(instCapU * 4) as i32*;
    plan.s1Ptr = alloc(instCapU * 4) as i32*;
    plan.s2Ptr = alloc(instCapU * 4) as i32*;
    plan.auxPtr = alloc(instCapU * 4) as i32*;
    plan.shape0Ptr = alloc(instCapU * 4) as i32*;
    plan.shape1Ptr = alloc(instCapU * 4) as i32*;
    plan.constPtr = alloc(instCapU * 8) as f64*;
    plan.inputCount = src.inputCount;
    plan.csrCount = csrTotal;
    plan.csrArr = (alloc((csrTotal as usize) * sizeof(usize)) as usize*) if csrTotal > 0 else (0 as usize*);

    let optToInst = scratchAlloc(optUsize * 4) as i32*;
    let pc: i32 = 0;
    let csrIdx: i32 = 0;
    for (let i: i32 = 0; i < optN; i += 1) {
      optToInst[i] = -1;
      if (reach[i] == 0 || fusedSkip[i] != 0) continue;
      let op: i32 = opt.opPtr[i];
      let l: i32 = opt.lhsPtr[i];
      let r: i32 = opt.rhsPtr[i];
      plan.shape0Ptr[pc] = opt.s0Ptr[i];
      plan.shape1Ptr[pc] = opt.s1Ptr[i];
      plan.s0Ptr[pc] = -1;
      plan.s1Ptr[pc] = -1;
      plan.s2Ptr[pc] = -1;
      plan.auxPtr[pc] = 0;
      plan.constPtr[pc] = opt.valPtr[i];

      if (op == OP_CONST) {
        plan.opPtr[pc] = OP_CONST;
      } else if (op == OP_INPUT || op == OP_VAR) {
        plan.opPtr[pc] = op;
        plan.s0Ptr[pc] = l;
      } else if (op == OP_ADD && l >= 0 && fusedSkip[l] != 0 && opt.opPtr[l] == OP_MUL) {
        plan.opPtr[pc] = TF_OP_FMA;
        plan.s0Ptr[pc] = optToInst[opt.lhsPtr[l]];
        plan.s1Ptr[pc] = optToInst[opt.rhsPtr[l]];
        plan.s2Ptr[pc] = optToInst[r];
      } else if (op == OP_ADD && r >= 0 && fusedSkip[r] != 0 && opt.opPtr[r] == OP_MUL) {
        plan.opPtr[pc] = TF_OP_FMA;
        plan.s0Ptr[pc] = optToInst[opt.lhsPtr[r]];
        plan.s1Ptr[pc] = optToInst[opt.rhsPtr[r]];
        plan.s2Ptr[pc] = optToInst[l];
      } else if (op == OP_SUB && r >= 0 && fusedSkip[r] != 0 && opt.opPtr[r] == OP_MUL) {
        plan.opPtr[pc] = TF_OP_FNMA;
        plan.s0Ptr[pc] = optToInst[opt.lhsPtr[r]];
        plan.s1Ptr[pc] = optToInst[opt.rhsPtr[r]];
        plan.s2Ptr[pc] = optToInst[l];
      } else if (op == OP_SUB && l >= 0 && fusedSkip[l] != 0 && opt.opPtr[l] == OP_MUL) {
        plan.opPtr[pc] = TF_OP_FMS;
        plan.s0Ptr[pc] = optToInst[opt.lhsPtr[l]];
        plan.s1Ptr[pc] = optToInst[opt.rhsPtr[l]];
        plan.s2Ptr[pc] = optToInst[r];
      } else if (op == OP_RELU && l >= 0 && fusedSkip[l] != 0 && opt.opPtr[l] == OP_MATMUL) {
        let ml: i32 = opt.lhsPtr[l];
        let mr: i32 = opt.rhsPtr[l];
        plan.opPtr[pc] = TF_OP_MATMUL_RELU;
        plan.s0Ptr[pc] = optToInst[ml];
        plan.s1Ptr[pc] = optToInst[mr];
        plan.auxPtr[pc] = opt.s1Ptr[ml];
      } else if (op == OP_RELU && l >= 0 && fusedSkip[l] != 0 && opt.opPtr[l] == OP_ADD) {
        plan.opPtr[pc] = TF_OP_ADD_RELU;
        plan.s0Ptr[pc] = optToInst[opt.lhsPtr[l]];
        plan.s1Ptr[pc] = optToInst[opt.rhsPtr[l]];
      } else {
        plan.opPtr[pc] = op;
        plan.s0Ptr[pc] = optToInst[l] if l >= 0 else -1;
        plan.s1Ptr[pc] = optToInst[r] if r >= 0 else -1;
        if (op == OP_MATMUL && l >= 0) {
          plan.auxPtr[pc] = opt.s1Ptr[l];
        } else if ((op == OP_SUM || op == OP_REDUCE_MAX) && l >= 0) {
          plan.auxPtr[pc] = opt.s0Ptr[l] * opt.s1Ptr[l];
        } else if (op == OP_WHERE) {
          plan.s2Ptr[pc] = optToInst[opt.auxPtr[i]] if opt.auxPtr[i] >= 0 else -1;
        } else if (op == OP_CONV2D && l >= 0 && r >= 0) {
          plan.auxPtr[pc] = (opt.s0Ptr[r] << 8) | opt.s1Ptr[r];
          plan.s2Ptr[pc] = opt.s1Ptr[l];
        } else if (op == OP_CSR_MATVEC) {
          plan.auxPtr[pc] = csrIdx;
          plan.csrArr[csrIdx] = tgNodeCsrAddr(opt, i);
          csrIdx += 1;
        }
      }
      optToInst[i] = pc;
      pc += 1;
    }
    plan.instCount = pc;
  }
  scratchReset(savedPos);
  tfPlanSchedule(plan);
  return plan;
}

export function tfInstCount(plan: TransformPlan): i32 {
  return plan.instCount if tfPlanIsValid(plan) else 0;
}

export function tfScratchSlots(plan: TransformPlan): i32 {
  return plan.scratchSlots if tfPlanIsValid(plan) else 0;
}

// Execute a compiled/fused TransformPlan with 2D broadcasting support.
export function tfRun(plan: TransformPlan, inputsPtr: f64*, outPtr: f64*): i32 {
  if (!tfPlanIsValid(plan) || plan.instCount <= 0) return -1;
  let n: i32 = plan.instCount;
  unsafe {
    let tape: f64* = plan.scratchPtr;
    let hasIn: bool = (inputsPtr as usize) != 0;

    for (let i: i32 = 0; i < n; i += 1) {
      let op: i32 = plan.opPtr[i];
      let dst: i32 = plan.dstPtr[i];
      let a: i32 = plan.s0Ptr[i];
      let b: i32 = plan.s1Ptr[i];
      let c: i32 = plan.s2Ptr[i];
      let outR: i32 = plan.shape0Ptr[i];
      let outC: i32 = plan.shape1Ptr[i];
      let sz: i32 = outR * outC;

      if (op == OP_CONST) {
        tape[dst] = plan.constPtr[i];
      } else if (op == OP_INPUT || op == OP_VAR) {
        for (let e: i32 = 0; e < sz; e += 1) {
          tape[dst + e] = inputsPtr[a + e] if hasIn else 0.0;
        }
      } else if (op == OP_DER) {
        tape[dst] = 0.0;
      } else if (op == TF_OP_FMA) {
        tape[dst] = tape[plan.dstPtr[a]] * tape[plan.dstPtr[b]] + tape[plan.dstPtr[c]];
      } else if (op == TF_OP_FNMA) {
        tape[dst] = tape[plan.dstPtr[c]] - tape[plan.dstPtr[a]] * tape[plan.dstPtr[b]];
      } else if (op == TF_OP_FMS) {
        tape[dst] = tape[plan.dstPtr[a]] * tape[plan.dstPtr[b]] - tape[plan.dstPtr[c]];
      } else if (
        op == OP_ADD ||
        op == OP_SUB ||
        op == OP_MUL ||
        op == OP_DIV ||
        op == OP_EQ ||
        op == OP_SOLVE ||
        op == TF_OP_ADD_RELU
      ) {
        let sa: i32 = plan.dstPtr[a];
        let sb: i32 = plan.dstPtr[b];
        let aR: i32 = plan.shape0Ptr[a];
        let aC: i32 = plan.shape1Ptr[a];
        let bR: i32 = plan.shape0Ptr[b];
        let bC: i32 = plan.shape1Ptr[b];
        for (let row: i32 = 0; row < outR; row += 1) {
          let ar: i32 = row if aR > 1 else 0;
          let br: i32 = row if bR > 1 else 0;
          for (let col: i32 = 0; col < outC; col += 1) {
            let ac: i32 = col if aC > 1 else 0;
            let bc: i32 = col if bC > 1 else 0;
            let av: f64 = tape[sa + ar * aC + ac];
            let bv: f64 = tape[sb + br * bC + bc];
            let di: i32 = dst + row * outC + col;
            if (op == OP_ADD) tape[di] = av + bv;
            else if (op == OP_SUB || op == OP_EQ) tape[di] = av - bv;
            else if (op == OP_MUL) tape[di] = av * bv;
            else if (op == OP_DIV) tape[di] = av / bv;
            else if (op == OP_SOLVE) tape[di] = bv / av;
            else {
              let s: f64 = av + bv;
              tape[di] = s if s > 0.0 else 0.0;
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
        let sa: i32 = plan.dstPtr[a];
        for (let e: i32 = 0; e < sz; e += 1) {
          let av: f64 = tape[sa + e];
          if (op == OP_NEG) tape[dst + e] = -av;
          else if (op == OP_SIN) tape[dst + e] = sin(av);
          else if (op == OP_COS) tape[dst + e] = cos(av);
          else if (op == OP_EXP) tape[dst + e] = exp(av);
          else if (op == OP_LOG) tape[dst + e] = log(av);
          else if (op == OP_SQRT) tape[dst + e] = sqrt(av);
          else if (op == OP_TANH) tape[dst + e] = tanh(av);
          else if (op == OP_SIGMOID) tape[dst + e] = tfSigmoidVal(av);
          else if (op == OP_RELU) tape[dst + e] = av if av > 0.0 else 0.0;
          else tape[dst + e] = 0.5 * av * (1.0 + erf(av * TF_INV_SQRT_2));
        }
      } else if (op == OP_SUM) {
        let sa: i32 = plan.dstPtr[a];
        let lsz: i32 = plan.auxPtr[i];
        let acc: f64 = 0.0;
        for (let e: i32 = 0; e < lsz; e += 1) acc += tape[sa + e];
        tape[dst] = acc;
      } else if (op == OP_REDUCE_MAX) {
        let sa: i32 = plan.dstPtr[a];
        let lsz: i32 = plan.auxPtr[i];
        let mx: f64 = tape[sa] if lsz > 0 else 0.0;
        for (let e: i32 = 1; e < lsz; e += 1) {
          if (tape[sa + e] > mx) mx = tape[sa + e];
        }
        tape[dst] = mx;
      } else if (op == OP_MATMUL || op == TF_OP_MATMUL_RELU) {
        let sa: i32 = plan.dstPtr[a];
        let sb: i32 = plan.dstPtr[b];
        let k: i32 = plan.auxPtr[i];
        for (let row: i32 = 0; row < outR; row += 1) {
          for (let col: i32 = 0; col < outC; col += 1) {
            let acc: f64 = 0.0;
            for (let j: i32 = 0; j < k; j += 1) {
              acc += tape[sa + row * k + j] * tape[sb + j * outC + col];
            }
            if (op == TF_OP_MATMUL_RELU && acc < 0.0) acc = 0.0;
            tape[dst + row * outC + col] = acc;
          }
        }
      } else if (op == OP_CONV2D) {
        let sa: i32 = plan.dstPtr[a];
        let sb: i32 = plan.dstPtr[b];
        let inW: i32 = c;
        let kH: i32 = (plan.auxPtr[i] >> 8) & 255;
        let kW: i32 = plan.auxPtr[i] & 255;
        for (let oh: i32 = 0; oh < outR; oh += 1) {
          for (let ow: i32 = 0; ow < outC; ow += 1) {
            let acc: f64 = 0.0;
            for (let kh: i32 = 0; kh < kH; kh += 1) {
              for (let kw: i32 = 0; kw < kW; kw += 1) {
                acc += tape[sa + (oh + kh) * inW + (ow + kw)] * tape[sb + kh * kW + kw];
              }
            }
            tape[dst + oh * outC + ow] = acc;
          }
        }
      } else if (op == OP_CSR_MATVEC) {
        let sa: i32 = plan.dstPtr[a];
        let xSz: i32 = plan.shape0Ptr[a] * plan.shape1Ptr[a];
        let csrAddr: usize = plan.csrArr[plan.auxPtr[i]];
        if (csrAddr != 0) {
          let mat: CsrMatrix = csrAddr as CsrMatrix;
          for (let row: isize = 0; row < mat.rows; row += 1) {
            let acc: f64 = 0.0;
            let s: isize = mat.rowPtr[row];
            let e: isize = mat.rowPtr[row + 1];
            for (let k: isize = s; k < e; k += 1) {
              let col: i32 = mat.colIdx[k] as i32;
              if (col >= 0 && col < xSz) acc += mat.values[k] * tape[sa + col];
            }
            tape[dst + (row as i32)] = acc;
          }
        }
      }
    }

    if ((outPtr as usize) != 0) {
      for (let e: i32 = 0; e < plan.outSize; e += 1) outPtr[e] = tape[plan.outSlot + e];
    }
  }
  return 0;
}

// Reverse-mode AD directly on a compiled/fused TransformPlan.
@alloc(ManualScratch)
export function tfRunGrad(plan: TransformPlan, primalsPtr: f64*, outGradsPtr: f64*): i32 {
  if (!tfPlanIsValid(plan) || plan.instCount <= 0) return -1;
  let n: i32 = plan.instCount;
  let savedPos: usize = scratchMark();
  unsafe {
    let fwdOff = scratchAlloc((n as usize) * 4) as i32*;
    let totalElems: i32 = 0;
    for (let i: i32 = 0; i < n; i += 1) {
      fwdOff[i] = totalElems;
      let sz: i32 = plan.shape0Ptr[i] * plan.shape1Ptr[i];
      totalElems += sz if sz > 0 else 1;
    }
    let fwd = scratchAlloc((totalElems as usize) * 8) as f64*;
    let adj = scratchAlloc((totalElems as usize) * 8) as f64*;
    let hasIn: bool = (primalsPtr as usize) != 0;

    // Forward recording pass.
    for (let i: i32 = 0; i < n; i += 1) {
      let op: i32 = plan.opPtr[i];
      let dst: i32 = fwdOff[i];
      let a: i32 = plan.s0Ptr[i];
      let b: i32 = plan.s1Ptr[i];
      let c: i32 = plan.s2Ptr[i];
      let outR: i32 = plan.shape0Ptr[i];
      let outC: i32 = plan.shape1Ptr[i];
      let sz: i32 = outR * outC;

      if (op == OP_CONST) {
        fwd[dst] = plan.constPtr[i];
      } else if (op == OP_INPUT || op == OP_VAR) {
        for (let e: i32 = 0; e < sz; e += 1) fwd[dst + e] = primalsPtr[a + e] if hasIn else 0.0;
      } else if (op == TF_OP_FMA) {
        fwd[dst] = fwd[fwdOff[a]] * fwd[fwdOff[b]] + fwd[fwdOff[c]];
      } else if (op == TF_OP_FNMA) {
        fwd[dst] = fwd[fwdOff[c]] - fwd[fwdOff[a]] * fwd[fwdOff[b]];
      } else if (op == TF_OP_FMS) {
        fwd[dst] = fwd[fwdOff[a]] * fwd[fwdOff[b]] - fwd[fwdOff[c]];
      } else if (
        op == OP_ADD ||
        op == OP_SUB ||
        op == OP_MUL ||
        op == OP_DIV ||
        op == OP_EQ ||
        op == OP_SOLVE ||
        op == TF_OP_ADD_RELU
      ) {
        let sa: i32 = fwdOff[a];
        let sb: i32 = fwdOff[b];
        let aR: i32 = plan.shape0Ptr[a];
        let aC: i32 = plan.shape1Ptr[a];
        let bR: i32 = plan.shape0Ptr[b];
        let bC: i32 = plan.shape1Ptr[b];
        for (let row: i32 = 0; row < outR; row += 1) {
          let ar: i32 = row if aR > 1 else 0;
          let br: i32 = row if bR > 1 else 0;
          for (let col: i32 = 0; col < outC; col += 1) {
            let ac: i32 = col if aC > 1 else 0;
            let bc: i32 = col if bC > 1 else 0;
            let av: f64 = fwd[sa + ar * aC + ac];
            let bv: f64 = fwd[sb + br * bC + bc];
            let di: i32 = dst + row * outC + col;
            if (op == OP_ADD) fwd[di] = av + bv;
            else if (op == OP_SUB || op == OP_EQ) fwd[di] = av - bv;
            else if (op == OP_MUL) fwd[di] = av * bv;
            else if (op == OP_DIV) fwd[di] = av / bv;
            else if (op == OP_SOLVE) fwd[di] = bv / av;
            else {
              let s: f64 = av + bv;
              fwd[di] = s if s > 0.0 else 0.0;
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
        let sa: i32 = fwdOff[a];
        for (let e: i32 = 0; e < sz; e += 1) {
          let av: f64 = fwd[sa + e];
          if (op == OP_NEG) fwd[dst + e] = -av;
          else if (op == OP_SIN) fwd[dst + e] = sin(av);
          else if (op == OP_COS) fwd[dst + e] = cos(av);
          else if (op == OP_EXP) fwd[dst + e] = exp(av);
          else if (op == OP_LOG) fwd[dst + e] = log(av);
          else if (op == OP_SQRT) fwd[dst + e] = sqrt(av);
          else if (op == OP_TANH) fwd[dst + e] = tanh(av);
          else if (op == OP_SIGMOID) fwd[dst + e] = tfSigmoidVal(av);
          else if (op == OP_RELU) fwd[dst + e] = av if av > 0.0 else 0.0;
          else fwd[dst + e] = 0.5 * av * (1.0 + erf(av * TF_INV_SQRT_2));
        }
      } else if (op == OP_SUM) {
        let sa: i32 = fwdOff[a];
        let lsz: i32 = plan.auxPtr[i];
        let acc: f64 = 0.0;
        for (let e: i32 = 0; e < lsz; e += 1) acc += fwd[sa + e];
        fwd[dst] = acc;
      } else if (op == OP_MATMUL || op == TF_OP_MATMUL_RELU) {
        let sa: i32 = fwdOff[a];
        let sb: i32 = fwdOff[b];
        let k: i32 = plan.auxPtr[i];
        for (let row: i32 = 0; row < outR; row += 1) {
          for (let col: i32 = 0; col < outC; col += 1) {
            let acc: f64 = 0.0;
            for (let j: i32 = 0; j < k; j += 1) {
              acc += fwd[sa + row * k + j] * fwd[sb + j * outC + col];
            }
            if (op == TF_OP_MATMUL_RELU && acc < 0.0) acc = 0.0;
            fwd[dst + row * outC + col] = acc;
          }
        }
      }
    }

    for (let k: i32 = 0; k < plan.inputCount; k += 1) outGradsPtr[k] = 0.0;
    let outOff: i32 = fwdOff[n - 1];
    for (let e: i32 = 0; e < plan.outSize; e += 1) adj[outOff + e] = 1.0;

    // Reverse adjoint pass.
    let i: i32 = n - 1;
    while (i >= 0) {
      let op: i32 = plan.opPtr[i];
      let dst: i32 = fwdOff[i];
      let a: i32 = plan.s0Ptr[i];
      let b: i32 = plan.s1Ptr[i];
      let c: i32 = plan.s2Ptr[i];
      let outR: i32 = plan.shape0Ptr[i];
      let outC: i32 = plan.shape1Ptr[i];
      let sz: i32 = outR * outC;

      if (op == OP_INPUT || op == OP_VAR) {
        for (let e: i32 = 0; e < sz; e += 1) outGradsPtr[a + e] += adj[dst + e];
      } else if (op == TF_OP_FMA) {
        let cot: f64 = adj[dst];
        adj[fwdOff[a]] += cot * fwd[fwdOff[b]];
        adj[fwdOff[b]] += cot * fwd[fwdOff[a]];
        adj[fwdOff[c]] += cot;
      } else if (op == TF_OP_FNMA) {
        let cot: f64 = adj[dst];
        adj[fwdOff[c]] += cot;
        adj[fwdOff[a]] -= cot * fwd[fwdOff[b]];
        adj[fwdOff[b]] -= cot * fwd[fwdOff[a]];
      } else if (op == TF_OP_FMS) {
        let cot: f64 = adj[dst];
        adj[fwdOff[a]] += cot * fwd[fwdOff[b]];
        adj[fwdOff[b]] += cot * fwd[fwdOff[a]];
        adj[fwdOff[c]] -= cot;
      } else if (
        op == OP_ADD ||
        op == OP_SUB ||
        op == OP_MUL ||
        op == OP_DIV ||
        op == OP_EQ ||
        op == OP_SOLVE ||
        op == TF_OP_ADD_RELU
      ) {
        let sa: i32 = fwdOff[a];
        let sb: i32 = fwdOff[b];
        let aR: i32 = plan.shape0Ptr[a];
        let aC: i32 = plan.shape1Ptr[a];
        let bR: i32 = plan.shape0Ptr[b];
        let bC: i32 = plan.shape1Ptr[b];
        for (let row: i32 = 0; row < outR; row += 1) {
          let ar: i32 = row if aR > 1 else 0;
          let br: i32 = row if bR > 1 else 0;
          for (let col: i32 = 0; col < outC; col += 1) {
            let di: i32 = dst + row * outC + col;
            let cot: f64 = adj[di];
            if (cot == 0.0) continue;
            let ac: i32 = col if aC > 1 else 0;
            let bc: i32 = col if bC > 1 else 0;
            let ai: i32 = sa + ar * aC + ac;
            let bi: i32 = sb + br * bC + bc;
            if (op == OP_ADD) {
              adj[ai] += cot;
              adj[bi] += cot;
            } else if (op == TF_OP_ADD_RELU) {
              if (fwd[di] > 0.0) {
                adj[ai] += cot;
                adj[bi] += cot;
              }
            } else if (op == OP_SUB || op == OP_EQ) {
              adj[ai] += cot;
              adj[bi] -= cot;
            } else if (op == OP_MUL) {
              adj[ai] += cot * fwd[bi];
              adj[bi] += cot * fwd[ai];
            } else if (op == OP_DIV) {
              let av: f64 = fwd[ai];
              let bv: f64 = fwd[bi];
              adj[ai] += cot / bv;
              adj[bi] -= (cot * av) / (bv * bv);
            } else {
              let av: f64 = fwd[ai];
              let x: f64 = fwd[di];
              let db: f64 = cot / av;
              adj[bi] += db;
              adj[ai] -= db * x;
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
        let sa: i32 = fwdOff[a];
        for (let e: i32 = 0; e < sz; e += 1) {
          let cot: f64 = adj[dst + e];
          if (cot == 0.0) continue;
          let x: f64 = fwd[sa + e];
          if (op == OP_NEG) adj[sa + e] -= cot;
          else if (op == OP_SIN) adj[sa + e] += cot * cos(x);
          else if (op == OP_COS) adj[sa + e] -= cot * sin(x);
          else if (op == OP_EXP) adj[sa + e] += cot * fwd[dst + e];
          else if (op == OP_LOG) adj[sa + e] += cot / x;
          else if (op == OP_SQRT) adj[sa + e] += cot * (0.5 / fwd[dst + e]);
          else if (op == OP_TANH) {
            let th: f64 = fwd[dst + e];
            adj[sa + e] += cot * (1.0 - th * th);
          } else if (op == OP_SIGMOID) {
            let sg: f64 = fwd[dst + e];
            adj[sa + e] += cot * sg * (1.0 - sg);
          } else if (op == OP_RELU) {
            if (x > 0.0) adj[sa + e] += cot;
          } else {
            let cdf: f64 = 0.5 * (1.0 + erf(x * TF_INV_SQRT_2));
            let pdf: f64 = TF_INV_SQRT_2PI * exp(-0.5 * x * x);
            adj[sa + e] += cot * (cdf + x * pdf);
          }
        }
      } else if (op == OP_SUM) {
        let cot: f64 = adj[dst];
        if (cot != 0.0) {
          let sa: i32 = fwdOff[a];
          let lsz: i32 = plan.auxPtr[i];
          for (let e: i32 = 0; e < lsz; e += 1) adj[sa + e] += cot;
        }
      } else if (op == OP_MATMUL || op == TF_OP_MATMUL_RELU) {
        let sa: i32 = fwdOff[a];
        let sb: i32 = fwdOff[b];
        let k: i32 = plan.auxPtr[i];
        for (let row: i32 = 0; row < outR; row += 1) {
          for (let col: i32 = 0; col < outC; col += 1) {
            let di: i32 = dst + row * outC + col;
            if (op == TF_OP_MATMUL_RELU && fwd[di] <= 0.0) continue;
            let cot: f64 = adj[di];
            if (cot == 0.0) continue;
            for (let j: i32 = 0; j < k; j += 1) {
              adj[sa + row * k + j] += cot * fwd[sb + j * outC + col];
              adj[sb + j * outC + col] += fwd[sa + row * k + j] * cot;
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

// --- Cache-Tiled MatMul & Transpose Transforms ---

export function matmulTiledF64(
  m: i32,
  k: i32,
  n: i32,
  a: f64*,
  b: f64*,
  c: f64*,
  tileSize: i32
): void {
  if (m <= 0 || k <= 0 || n <= 0) return;
  let ts: i32 = tileSize if tileSize > 0 else 16;
  unsafe {
    for (let i: i32 = 0; i < m * n; i += 1) c[i] = 0.0;
    for (let ii: i32 = 0; ii < m; ii += ts) {
      let iEnd: i32 = (ii + ts) if (ii + ts < m) else m;
      for (let kk: i32 = 0; kk < k; kk += ts) {
        let kEnd: i32 = (kk + ts) if (kk + ts < k) else k;
        for (let jj: i32 = 0; jj < n; jj += ts) {
          let jEnd: i32 = (jj + ts) if (jj + ts < n) else n;
          for (let i: i32 = ii; i < iEnd; i += 1) {
            for (let p: i32 = kk; p < kEnd; p += 1) {
              let aip: f64 = a[i * k + p];
              let cOff: i32 = i * n;
              let bOff: i32 = p * n;
              for (let j: i32 = jj; j < jEnd; j += 1) {
                c[cOff + j] += aip * b[bOff + j];
              }
            }
          }
        }
      }
    }
  }
}

export function matmulTiledF32(
  m: i32,
  k: i32,
  n: i32,
  a: f32*,
  b: f32*,
  c: f32*,
  tileSize: i32
): void {
  if (m <= 0 || k <= 0 || n <= 0) return;
  let ts: i32 = tileSize if tileSize > 0 else 16;
  unsafe {
    for (let i: i32 = 0; i < m * n; i += 1) c[i] = 0.0f32;
    for (let ii: i32 = 0; ii < m; ii += ts) {
      let iEnd: i32 = (ii + ts) if (ii + ts < m) else m;
      for (let kk: i32 = 0; kk < k; kk += ts) {
        let kEnd: i32 = (kk + ts) if (kk + ts < k) else k;
        for (let jj: i32 = 0; jj < n; jj += ts) {
          let jEnd: i32 = (jj + ts) if (jj + ts < n) else n;
          for (let i: i32 = ii; i < iEnd; i += 1) {
            for (let p: i32 = kk; p < kEnd; p += 1) {
              let aip: f32 = a[i * k + p];
              let cOff: i32 = i * n;
              let bOff: i32 = p * n;
              for (let j: i32 = jj; j < jEnd; j += 1) {
                c[cOff + j] += aip * b[bOff + j];
              }
            }
          }
        }
      }
    }
  }
}

export function transposeTiledF64(
  rows: i32,
  cols: i32,
  src: f64*,
  dst: f64*,
  tileSize: i32
): void {
  if (rows <= 0 || cols <= 0) return;
  let ts: i32 = tileSize if tileSize > 0 else 16;
  unsafe {
    for (let ii: i32 = 0; ii < rows; ii += ts) {
      let iEnd: i32 = (ii + ts) if (ii + ts < rows) else rows;
      for (let jj: i32 = 0; jj < cols; jj += ts) {
        let jEnd: i32 = (jj + ts) if (jj + ts < cols) else cols;
        for (let i: i32 = ii; i < iEnd; i += 1) {
          for (let j: i32 = jj; j < jEnd; j += 1) {
            dst[j * rows + i] = src[i * cols + j];
          }
        }
      }
    }
  }
}

export function transposeTiledF32(
  rows: i32,
  cols: i32,
  src: f32*,
  dst: f32*,
  tileSize: i32
): void {
  if (rows <= 0 || cols <= 0) return;
  let ts: i32 = tileSize if tileSize > 0 else 16;
  unsafe {
    for (let ii: i32 = 0; ii < rows; ii += ts) {
      let iEnd: i32 = (ii + ts) if (ii + ts < rows) else rows;
      for (let jj: i32 = 0; jj < cols; jj += ts) {
        let jEnd: i32 = (jj + ts) if (jj + ts < cols) else cols;
        for (let i: i32 = ii; i < iEnd; i += 1) {
          for (let j: i32 = jj; j < jEnd; j += 1) {
            dst[j * rows + i] = src[i * cols + j];
          }
        }
      }
    }
  }
}

export function tensorMatmulTiled(a: Tensor, b: Tensor, tileSize: i32): Tensor {
  if (!tensorIsValid(a) || !tensorIsValid(b) || a.rank != 2 || b.rank != 2 || a.s1 != b.s0) {
    return tensorNull();
  }
  let out = tensor2D(a.s0, b.s1);
  matmulTiledF64(a.s0, a.s1, b.s1, a.data, b.data, out.data, tileSize);
  return out;
}

export function tensorTransposeTiled(a: Tensor, tileSize: i32): Tensor {
  if (!tensorIsValid(a) || a.rank != 2) return tensorNull();
  let out = tensor2D(a.s1, a.s0);
  transposeTiledF64(a.s0, a.s1, a.data, out.data, tileSize);
  return out;
}

export function tf32MatmulTiled(a: TensorF32, b: TensorF32, tileSize: i32): TensorF32 {
  if (!tf32IsValid(a) || !tf32IsValid(b) || a.rank != 2 || b.rank != 2 || a.s1 != b.s0) {
    return tf32Null();
  }
  let out = tf322D(a.s0, b.s1);
  matmulTiledF32(a.s0, a.s1, b.s1, a.data, b.data, out.data, tileSize);
  return out;
}

export function tf32TransposeTiled(a: TensorF32, tileSize: i32): TensorF32 {
  if (!tf32IsValid(a) || a.rank != 2) return tf32Null();
  let out = tf322D(a.s1, a.s0);
  transposeTiledF32(a.s0, a.s1, a.data, out.data, tileSize);
  return out;
}

// Pack a 2D tensor (H, W) into a 4D zero-padded tiled layout (ceil(H/th), ceil(W/tw), th, tw).
export function tensorTile2D(t: Tensor, tileH: i32, tileW: i32): Tensor {
  if (!tensorIsValid(t) || t.rank != 2 || tileH <= 0 || tileW <= 0) return tensorNull();
  let h: i32 = t.s0;
  let w: i32 = t.s1;
  let gridH: i32 = (h + tileH - 1) / tileH;
  let gridW: i32 = (w + tileW - 1) / tileW;
  let out = tensor4D(gridH, gridW, tileH, tileW);
  unsafe {
    for (let r: i32 = 0; r < h; r += 1) {
      let tr: i32 = r / tileH;
      let lr: i32 = r - tr * tileH;
      for (let c: i32 = 0; c < w; c += 1) {
        let tc: i32 = c / tileW;
        let lc: i32 = c - tc * tileW;
        let off: i32 = ((tr * gridW + tc) * tileH + lr) * tileW + lc;
        out.data[off] = tensorGet2(t, r, c);
      }
    }
  }
  return out;
}

// Unpack a 4D tiled layout (gridH, gridW, tileH, tileW) back into a 2D tensor (origH, origW).
export function tensorUntile2D(tiled: Tensor, origH: i32, origW: i32): Tensor {
  if (!tensorIsValid(tiled) || tiled.rank != 4 || origH <= 0 || origW <= 0) return tensorNull();
  let gridW: i32 = tiled.s1;
  let tileH: i32 = tiled.s2;
  let tileW: i32 = tiled.s3;
  let out = tensor2D(origH, origW);
  unsafe {
    for (let r: i32 = 0; r < origH; r += 1) {
      let tr: i32 = r / tileH;
      let lr: i32 = r - tr * tileH;
      for (let c: i32 = 0; c < origW; c += 1) {
        let tc: i32 = c / tileW;
        let lc: i32 = c - tc * tileW;
        let off: i32 = ((tr * gridW + tc) * tileH + lr) * tileW + lc;
        out.data[r * origW + c] = tiled.data[off];
      }
    }
  }
  return out;
}
