// SPDX-License-Identifier: AGPL-3.0-or-later
// Vendor-Neutral Composable Tensor Transforms, Graph-Colored Sparse Jacobian, & GPU Emitters:
// tfJvp, tfVjp, tfGrad, tfVmap, tfScan, tfScanGrad, tfCompile, tfInstCount, tfScratchSlots,
// tfRun, tfEmitWgsl, tfEmitSpirv, and tfSparseJacobian.
import { stdAlloc, stdArenaInit, stdArenaMark, stdArenaReset } from "../alloc/arena";
import { StdBuf, stdBufByte, stdBufI32, stdBufLen, stdBufNew, stdBufPatch32, stdBufStr, stdBufU32 } from "../text/buf";
import { colorGraphAddEdge, colorGraphNew, colorGraphSolve } from "../graph/coloring";
import { cosApprox, expApprox, sinApprox } from "../math/ad/dual-unboxed";
import { erfF64, logF64, sigmoidF64, sqrtF64, tanhF64 } from "../math/elementary";
import { CsrMatrix } from "../math/sparse-matrix";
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
  tgInputCount,
  tgInputShape,
  tgLayerNorm,
  tgLog,
  tgMatmul,
  tgMul,
  tgNeg,
  tgNew,
  tgNodeCsrPtr,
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
  tgWhere,
} from "./tensor-graph";

export const TF_OP_FMA: i32 = 101;   // s0 * s1 + s2
export const TF_OP_FNMA: i32 = 102;  // s2 - s0 * s1
export const TF_OP_FMS: i32 = 103;   // s0 * s1 - s2
export const TF_OP_MATMUL_RELU: i32 = 104; // max(0, matmul(s0, s1))

struct PlanCsrRef {
  csrPtr: usize;
}

export struct TransformPlan {
  optTgPtr: usize;
  instCount: i32;
  opPtr: ptr<i32>;
  dstPtr: ptr<i32>;
  s0Ptr: ptr<i32>;
  s1Ptr: ptr<i32>;
  s2Ptr: ptr<i32>;
  auxPtr: ptr<i32>;
  shape0Ptr: ptr<i32>;
  shape1Ptr: ptr<i32>;
  constPtr: ptr<f64>;
  scratchPtr: ptr<f64>;
  scratchSlots: i32;
  outSlot: i32;
  outSize: i32;
  inputCount: i32;
  csrArrPtr: usize;
  csrCount: i32;
}

function planGetCsr(plan: TransformPlan, idx: i32): usize {
  if (idx < 0 || idx >= plan.csrCount || plan.csrArrPtr == 0) return 0;
  return ((plan.csrArrPtr + ((idx * sizeof(PlanCsrRef)) as usize)) as PlanCsrRef).csrPtr;
}

function planSetCsr(plan: TransformPlan, idx: i32, csrPtr: usize): void {
  if (idx < 0 || idx >= plan.csrCount || plan.csrArrPtr == 0) return;
  ((plan.csrArrPtr + ((idx * sizeof(PlanCsrRef)) as usize)) as PlanCsrRef).csrPtr = csrPtr;
}

export function tfJvp(
  tgPtr: usize,
  primalsPtr: ptr<f64>,
  tangentsPtr: ptr<f64>,
  outValPtr: ptr<f64>,
  outTanPtr: ptr<f64>
): i32 {
  return tgEvalDual(tgPtr, primalsPtr, tangentsPtr, outValPtr, outTanPtr);
}

// Reverse-mode VJP over TensorGraph (including OP_SOLVE implicit differentiation and OP_CSR_MATVEC).
export function tfVjp(
  tgPtr: usize,
  primalsPtr: ptr<f64>,
  cotangent: f64,
  outGradsPtr: ptr<f64>
): i32 {
  if (tgPtr == 0) return -1;
  let g: TensorGraph = (tgPtr as TensorGraph);
  let n: i32 = g.nodeCount;
  if (n <= 0) return -1;

  stdArenaInit(32);
  let mark: usize = stdArenaMark();

  let fwdOff: ptr<i32> = stdAlloc(n * 4) as ptr<i32>;
  let totalElems: i32 = 0;
  for (let i: i32 = 0; i < n; i += 1) {
    fwdOff[i] = totalElems;
    let sz: i32 = g.s0Ptr[i] * g.s1Ptr[i];
    totalElems += sz if sz > 0 else 1;
  }

  let fwd: ptr<f64> = stdAlloc(totalElems * 8) as ptr<f64>;
  let adj: ptr<f64> = stdAlloc(totalElems * 8) as ptr<f64>;

  let hasIn: bool = (primalsPtr as usize) != 0;

  // Forward pass recording all primal intermediates
  for (let i: i32 = 0; i < n; i += 1) {
    let op: i32 = g.opPtr[i];
    let dst: i32 = fwdOff[i];
    let sz: i32 = g.s0Ptr[i] * g.s1Ptr[i];

    if (op == OP_CONST) {
      fwd[dst] = g.valPtr[i];
    } else if (op == OP_INPUT || op == OP_VAR) {
      let idx: i32 = g.lhsPtr[i];
      for (let e: i32 = 0; e < sz; e += 1) {
        fwd[dst + e] = primalsPtr[idx + e] if hasIn else 0.0;
      }
    } else if (op == OP_DER) {
      fwd[dst] = 0.0;
    } else if (op == OP_ADD || op == OP_SUB || op == OP_MUL || op == OP_DIV || op == OP_EQ || op == OP_SOLVE) {
      let l: i32 = g.lhsPtr[i];
      let r: i32 = g.rhsPtr[i];
      let sl: i32 = fwdOff[l];
      let sr: i32 = fwdOff[r];
      let lsz: i32 = g.s0Ptr[l] * g.s1Ptr[l];
      let rsz: i32 = g.s0Ptr[r] * g.s1Ptr[r];
      for (let e: i32 = 0; e < sz; e += 1) {
        let lv: f64 = fwd[sl + (e if lsz > 1 else 0)];
        let rv: f64 = fwd[sr + (e if rsz > 1 else 0)];
        if (op == OP_ADD) fwd[dst + e] = lv + rv;
        else if (op == OP_SUB || op == OP_EQ) fwd[dst + e] = lv - rv;
        else if (op == OP_MUL) fwd[dst + e] = lv * rv;
        else if (op == OP_DIV) fwd[dst + e] = lv / rv;
        else fwd[dst + e] = rv / lv;
      }
    } else if (
      op == OP_NEG || op == OP_SIN || op == OP_COS || op == OP_EXP ||
      op == OP_LOG || op == OP_SQRT || op == OP_TANH || op == OP_SIGMOID || op == OP_RELU || op == OP_GELU
    ) {
      let l: i32 = g.lhsPtr[i];
      let sl: i32 = fwdOff[l];
      for (let e: i32 = 0; e < sz; e += 1) {
        let lv: f64 = fwd[sl + e];
        if (op == OP_NEG) fwd[dst + e] = -lv;
        else if (op == OP_SIN) fwd[dst + e] = sinApprox(lv);
        else if (op == OP_COS) fwd[dst + e] = cosApprox(lv);
        else if (op == OP_EXP) fwd[dst + e] = expApprox(lv);
        else if (op == OP_LOG) fwd[dst + e] = logF64(lv);
        else if (op == OP_SQRT) fwd[dst + e] = sqrtF64(lv);
        else if (op == OP_TANH) fwd[dst + e] = tanhF64(lv);
        else if (op == OP_SIGMOID) fwd[dst + e] = sigmoidF64(lv);
        else if (op == OP_RELU) fwd[dst + e] = lv if lv > 0.0 else 0.0;
        else fwd[dst + e] = 0.5 * lv * (1.0 + erfF64(lv * 0.7071067811865475));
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
          let ev: f64 = expApprox(fwd[sl + off + c] - mx);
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
        let invStd: f64 = 1.0 / sqrtF64(v * invC + 1.0e-5);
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
      let outH: i32 = g.s0Ptr[i];
      let outW: i32 = g.s1Ptr[i];
      for (let oh: i32 = 0; oh < outH; oh += 1) {
        for (let ow: i32 = 0; ow < outW; ow += 1) {
          let acc: f64 = 0.0;
          for (let kh: i32 = 0; kh < kH; kh += 1) {
            for (let kw: i32 = 0; kw < kW; kw += 1) {
              acc += fwd[sl + (oh + kh) * inW + (ow + kw)] * fwd[sr + kh * kW + kw];
            }
          }
          fwd[dst + oh * outW + ow] = acc;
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
              acc += vp[k] * fwd[sl + col];
            }
          }
          fwd[dst + row] = acc;
        }
      }
    }
  }

  let hasOutGrads: bool = (outGradsPtr as usize) != 0;
  if (hasOutGrads) {
    for (let k: i32 = 0; k < g.inputCount; k += 1) {
      outGradsPtr[k] = 0.0;
    }
  }

  let outId: i32 = tgOutputNode(tgPtr);
  if (outId >= 0 && outId < n) {
    let outOff: i32 = fwdOff[outId];
    let outSz: i32 = g.s0Ptr[outId] * g.s1Ptr[outId];
    for (let e: i32 = 0; e < outSz; e += 1) {
      adj[outOff + e] = cotangent;
    }
  }

  // Backward reverse pass
  let i: i32 = n - 1;
  while (i >= 0) {
    let op: i32 = g.opPtr[i];
    let dst: i32 = fwdOff[i];
    let sz: i32 = g.s0Ptr[i] * g.s1Ptr[i];

    if (op == OP_INPUT || op == OP_VAR) {
      if (hasOutGrads) {
        let idx: i32 = g.lhsPtr[i];
        for (let e: i32 = 0; e < sz; e += 1) {
          outGradsPtr[idx + e] = outGradsPtr[idx + e] + adj[dst + e];
        }
      }
    } else if (op == OP_DER) {
      let varNode: i32 = g.lhsPtr[i];
      if (varNode >= 0 && varNode < n) {
        adj[fwdOff[varNode]] = adj[fwdOff[varNode]] + adj[dst];
      }
    } else if (op == OP_ADD || op == OP_SUB || op == OP_MUL || op == OP_DIV || op == OP_EQ || op == OP_SOLVE) {
      let l: i32 = g.lhsPtr[i];
      let r: i32 = g.rhsPtr[i];
      let sl: i32 = fwdOff[l];
      let sr: i32 = fwdOff[r];
      let lsz: i32 = g.s0Ptr[l] * g.s1Ptr[l];
      let rsz: i32 = g.s0Ptr[r] * g.s1Ptr[r];
      for (let e: i32 = 0; e < sz; e += 1) {
        let cot: f64 = adj[dst + e];
        if (cot == 0.0) continue;
        let li: i32 = sl + (e if lsz > 1 else 0);
        let ri: i32 = sr + (e if rsz > 1 else 0);
        if (op == OP_ADD) {
          adj[li] = adj[li] + cot;
          adj[ri] = adj[ri] + cot;
        } else if (op == OP_SUB || op == OP_EQ) {
          adj[li] = adj[li] + cot;
          adj[ri] = adj[ri] - cot;
        } else if (op == OP_MUL) {
          adj[li] = adj[li] + cot * fwd[ri];
          adj[ri] = adj[ri] + cot * fwd[li];
        } else if (op == OP_DIV) {
          let a: f64 = fwd[li];
          let b: f64 = fwd[ri];
          adj[li] = adj[li] + cot / b;
          adj[ri] = adj[ri] - (cot * a) / (b * b);
        } else {
          let a: f64 = fwd[li];
          let x: f64 = fwd[dst + e];
          let db: f64 = cot / a;
          let da: f64 = -db * x;
          adj[ri] = adj[ri] + db;
          adj[li] = adj[li] + da;
        }
      }
    } else if (
      op == OP_NEG || op == OP_SIN || op == OP_COS || op == OP_EXP ||
      op == OP_LOG || op == OP_SQRT || op == OP_TANH || op == OP_SIGMOID || op == OP_RELU || op == OP_GELU
    ) {
      let l: i32 = g.lhsPtr[i];
      let sl: i32 = fwdOff[l];
      for (let e: i32 = 0; e < sz; e += 1) {
        let cot: f64 = adj[dst + e];
        if (cot == 0.0) continue;
        let x: f64 = fwd[sl + e];
        if (op == OP_NEG) {
          adj[sl + e] = adj[sl + e] - cot;
        } else if (op == OP_SIN) {
          adj[sl + e] = adj[sl + e] + cot * cosApprox(x);
        } else if (op == OP_COS) {
          adj[sl + e] = adj[sl + e] - cot * sinApprox(x);
        } else if (op == OP_EXP) {
          adj[sl + e] = adj[sl + e] + cot * fwd[dst + e];
        } else if (op == OP_LOG) {
          adj[sl + e] = adj[sl + e] + cot / x;
        } else if (op == OP_SQRT) {
          adj[sl + e] = adj[sl + e] + cot * (0.5 / fwd[dst + e]);
        } else if (op == OP_TANH) {
          let th: f64 = fwd[dst + e];
          adj[sl + e] = adj[sl + e] + cot * (1.0 - th * th);
        } else if (op == OP_SIGMOID) {
          let sg: f64 = fwd[dst + e];
          adj[sl + e] = adj[sl + e] + cot * sg * (1.0 - sg);
        } else if (op == OP_RELU) {
          if (x > 0.0) adj[sl + e] = adj[sl + e] + cot;
        } else {
          let cdf: f64 = 0.5 * (1.0 + erfF64(x * 0.7071067811865475));
          let pdf: f64 = 0.3989422804014327 * expApprox(-0.5 * x * x);
          adj[sl + e] = adj[sl + e] + cot * (cdf + x * pdf);
        }
      }
    } else if (op == OP_SUM) {
      let cot: f64 = adj[dst];
      if (cot != 0.0) {
        let l: i32 = g.lhsPtr[i];
        let sl: i32 = fwdOff[l];
        let lsz: i32 = g.s0Ptr[l] * g.s1Ptr[l];
        for (let e: i32 = 0; e < lsz; e += 1) {
          adj[sl + e] = adj[sl + e] + cot;
        }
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
            adj[sl + e] = adj[sl + e] + cot;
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
          adj[sl + off + c] = adj[sl + off + c] + fwd[dst + off + c] * (adj[dst + off + c] - dot);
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
        let invStd: f64 = 1.0 / sqrtF64(v * invC + 1.0e-5);
        let sumDy: f64 = 0.0;
        let sumDyXh: f64 = 0.0;
        for (let c: i32 = 0; c < cols; c += 1) {
          let dy: f64 = adj[dst + off + c];
          sumDy += dy;
          sumDyXh += dy * fwd[dst + off + c];
        }
        for (let c: i32 = 0; c < cols; c += 1) {
          adj[sl + off + c] += invStd * (adj[dst + off + c] - invC * (sumDy + fwd[dst + off + c] * sumDyXh));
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
      let outH: i32 = g.s0Ptr[i];
      let outW: i32 = g.s1Ptr[i];
      for (let oh: i32 = 0; oh < outH; oh += 1) {
        for (let ow: i32 = 0; ow < outW; ow += 1) {
          let cot: f64 = adj[dst + oh * outW + ow];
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
            adj[sl + row * k + j] = adj[sl + row * k + j] + cot * fwd[sr + j * cols + col];
            adj[sr + j * cols + col] = adj[sr + j * cols + col] + fwd[sl + row * k + j] * cot;
          }
        }
      }
    } else if (op == OP_CSR_MATVEC) {
      let l: i32 = g.lhsPtr[i];
      let sl: i32 = fwdOff[l];
      let xSz: i32 = g.s0Ptr[l] * g.s1Ptr[l];
      let csrPtr: usize = tgNodeCsrPtr(tgPtr, i);
      if (csrPtr != 0) {
        let m: CsrMatrix = (csrPtr as CsrMatrix);
        let rp: ptr<i32> = m.rowPtr as ptr<i32>;
        let ci: ptr<i32> = m.colIdx as ptr<i32>;
        let vp: ptr<f64> = m.valsPtr as ptr<f64>;
        for (let row: i32 = 0; row < m.rows; row += 1) {
          let cot: f64 = adj[dst + row];
          if (cot == 0.0) continue;
          let s: i32 = rp[row];
          let e: i32 = rp[row + 1];
          for (let k: i32 = s; k < e; k += 1) {
            let col: i32 = ci[k];
            if (col >= 0 && col < xSz) {
              adj[sl + col] = adj[sl + col] + vp[k] * cot;
            }
          }
        }
      }
    }

    i -= 1;
  }

  stdArenaReset(mark);
  return 0;
}

export function tfGrad(tgPtr: usize, primalsPtr: ptr<f64>, outGradsPtr: ptr<f64>): i32 {
  return tfVjp(tgPtr, primalsPtr, 1.0, outGradsPtr);
}

// Exact Forward-over-Reverse Hessian-Vector Product H(x)*v over TensorGraph.
// Zero finite-difference error; propagates dual primals and dual adjoints.
export function tfHvpExact(
  tgPtr: usize,
  primalsPtr: ptr<f64>,
  vecPtr: ptr<f64>,
  outHvpPtr: ptr<f64>
): i32 {
  if (tgPtr == 0) return -1;
  let g: TensorGraph = (tgPtr as TensorGraph);
  let n: i32 = g.nodeCount;
  if (n <= 0) return -1;

  stdArenaInit(32);
  let mark: usize = stdArenaMark();
  let fwdOff: ptr<i32> = stdAlloc(n * 4) as ptr<i32>;
  let totalElems: i32 = 0;
  for (let i: i32 = 0; i < n; i += 1) {
    fwdOff[i] = totalElems;
    let sz: i32 = g.s0Ptr[i] * g.s1Ptr[i];
    totalElems += sz if sz > 0 else 1;
  }

  let fv: ptr<f64> = stdAlloc(totalElems * 8) as ptr<f64>;
  let fd: ptr<f64> = stdAlloc(totalElems * 8) as ptr<f64>;
  let av: ptr<f64> = stdAlloc(totalElems * 8) as ptr<f64>;
  let ad: ptr<f64> = stdAlloc(totalElems * 8) as ptr<f64>;
  for (let k: i32 = 0; k < totalElems; k += 1) {
    av[k] = 0.0;
    ad[k] = 0.0;
  }

  let hasP: bool = (primalsPtr as usize) != 0;
  let hasV: bool = (vecPtr as usize) != 0;

  // Forward pass (primal + tangent)
  for (let i: i32 = 0; i < n; i += 1) {
    let op: i32 = g.opPtr[i];
    let dst: i32 = fwdOff[i];
    let sz: i32 = g.s0Ptr[i] * g.s1Ptr[i];
    if (op == OP_CONST) {
      fv[dst] = g.valPtr[i];
      fd[dst] = 0.0;
    } else if (op == OP_INPUT || op == OP_VAR) {
      let idx: i32 = g.lhsPtr[i];
      for (let e: i32 = 0; e < sz; e += 1) {
        fv[dst + e] = primalsPtr[idx + e] if hasP else 0.0;
        fd[dst + e] = vecPtr[idx + e] if hasV else 0.0;
      }
    } else if (op == OP_ADD || op == OP_SUB || op == OP_MUL || op == OP_DIV) {
      let l: i32 = g.lhsPtr[i];
      let r: i32 = g.rhsPtr[i];
      let sl: i32 = fwdOff[l];
      let sr: i32 = fwdOff[r];
      let lsz: i32 = g.s0Ptr[l] * g.s1Ptr[l];
      let rsz: i32 = g.s0Ptr[r] * g.s1Ptr[r];
      for (let e: i32 = 0; e < sz; e += 1) {
        let li: i32 = sl + (e if lsz > 1 else 0);
        let ri: i32 = sr + (e if rsz > 1 else 0);
        let x: f64 = fv[li]; let dx: f64 = fd[li];
        let y: f64 = fv[ri]; let dy: f64 = fd[ri];
        if (op == OP_ADD) { fv[dst + e] = x + y; fd[dst + e] = dx + dy; }
        else if (op == OP_SUB) { fv[dst + e] = x - y; fd[dst + e] = dx - dy; }
        else if (op == OP_MUL) { fv[dst + e] = x * y; fd[dst + e] = dx * y + x * dy; }
        else { fv[dst + e] = x / y; fd[dst + e] = (dx * y - x * dy) / (y * y); }
      }
    } else if (op == OP_NEG || op == OP_SIN || op == OP_COS || op == OP_EXP || op == OP_LOG || op == OP_SQRT || op == OP_TANH || op == OP_SIGMOID || op == OP_RELU) {
      let l: i32 = g.lhsPtr[i];
      let sl: i32 = fwdOff[l];
      for (let e: i32 = 0; e < sz; e += 1) {
        let x: f64 = fv[sl + e]; let dx: f64 = fd[sl + e];
        if (op == OP_NEG) { fv[dst + e] = -x; fd[dst + e] = -dx; }
        else if (op == OP_SIN) { fv[dst + e] = sinApprox(x); fd[dst + e] = cosApprox(x) * dx; }
        else if (op == OP_COS) { fv[dst + e] = cosApprox(x); fd[dst + e] = -sinApprox(x) * dx; }
        else if (op == OP_EXP) { let ex: f64 = expApprox(x); fv[dst + e] = ex; fd[dst + e] = ex * dx; }
        else if (op == OP_LOG) { fv[dst + e] = logF64(x); fd[dst + e] = dx / x; }
        else if (op == OP_SQRT) { let s: f64 = sqrtF64(x); fv[dst + e] = s; fd[dst + e] = (0.5 / s) * dx; }
        else if (op == OP_TANH) { let th: f64 = tanhF64(x); fv[dst + e] = th; fd[dst + e] = (1.0 - th * th) * dx; }
        else if (op == OP_SIGMOID) { let sg: f64 = sigmoidF64(x); fv[dst + e] = sg; fd[dst + e] = sg * (1.0 - sg) * dx; }
        else { fv[dst + e] = x if x > 0.0 else 0.0; fd[dst + e] = dx if x > 0.0 else 0.0; }
      }
    } else if (op == OP_SUM) {
      let l: i32 = g.lhsPtr[i];
      let sl: i32 = fwdOff[l];
      let lsz: i32 = g.s0Ptr[l] * g.s1Ptr[l];
      let sv: f64 = 0.0; let sd: f64 = 0.0;
      for (let e: i32 = 0; e < lsz; e += 1) { sv += fv[sl + e]; sd += fd[sl + e]; }
      fv[dst] = sv; fd[dst] = sd;
    }
  }

  let hasOut: bool = (outHvpPtr as usize) != 0;
  if (hasOut) {
    for (let k: i32 = 0; k < g.inputCount; k += 1) outHvpPtr[k] = 0.0;
  }
  let outId: i32 = tgOutputNode(tgPtr);
  if (outId >= 0 && outId < n) av[fwdOff[outId]] = 1.0;

  // Backward pass (dual adjoints)
  let i: i32 = n - 1;
  while (i >= 0) {
    let op: i32 = g.opPtr[i];
    let dst: i32 = fwdOff[i];
    let sz: i32 = g.s0Ptr[i] * g.s1Ptr[i];
    if (op == OP_INPUT || op == OP_VAR) {
      if (hasOut) {
        let idx: i32 = g.lhsPtr[i];
        for (let e: i32 = 0; e < sz; e += 1) outHvpPtr[idx + e] += ad[dst + e];
      }
    } else if (op == OP_ADD || op == OP_SUB || op == OP_MUL || op == OP_DIV) {
      let l: i32 = g.lhsPtr[i]; let r: i32 = g.rhsPtr[i];
      let sl: i32 = fwdOff[l]; let sr: i32 = fwdOff[r];
      let lsz: i32 = g.s0Ptr[l] * g.s1Ptr[l]; let rsz: i32 = g.s0Ptr[r] * g.s1Ptr[r];
      for (let e: i32 = 0; e < sz; e += 1) {
        let li: i32 = sl + (e if lsz > 1 else 0); let ri: i32 = sr + (e if rsz > 1 else 0);
        let cv: f64 = av[dst + e]; let cd: f64 = ad[dst + e];
        if (op == OP_ADD) {
          av[li] += cv; ad[li] += cd;
          av[ri] += cv; ad[ri] += cd;
        } else if (op == OP_SUB) {
          av[li] += cv; ad[li] += cd;
          av[ri] -= cv; ad[ri] -= cd;
        } else if (op == OP_MUL) {
          let x: f64 = fv[li]; let dx: f64 = fd[li];
          let y: f64 = fv[ri]; let dy: f64 = fd[ri];
          av[li] += cv * y; ad[li] += cd * y + cv * dy;
          av[ri] += cv * x; ad[ri] += cd * x + cv * dx;
        } else {
          let x: f64 = fv[li]; let dx: f64 = fd[li];
          let y: f64 = fv[ri]; let dy: f64 = fd[ri];
          let invY: f64 = 1.0 / y;
          let invY2: f64 = invY * invY;
          av[li] += cv * invY;
          ad[li] += cd * invY - cv * dy * invY2;
          av[ri] -= cv * x * invY2;
          ad[ri] -= (cd * x + cv * dx) * invY2 - 2.0 * cv * x * dy * invY2 * invY;
        }
      }
    } else if (op == OP_NEG || op == OP_SIN || op == OP_COS || op == OP_EXP || op == OP_LOG || op == OP_SQRT || op == OP_TANH || op == OP_SIGMOID || op == OP_RELU) {
      let l: i32 = g.lhsPtr[i]; let sl: i32 = fwdOff[l];
      for (let e: i32 = 0; e < sz; e += 1) {
        let cv: f64 = av[dst + e]; let cd: f64 = ad[dst + e];
        let x: f64 = fv[sl + e]; let dx: f64 = fd[sl + e];
        let f1: f64 = 0.0; let f2: f64 = 0.0;
        if (op == OP_NEG) { f1 = -1.0; f2 = 0.0; }
        else if (op == OP_SIN) { f1 = cosApprox(x); f2 = -sinApprox(x); }
        else if (op == OP_COS) { f1 = -sinApprox(x); f2 = -cosApprox(x); }
        else if (op == OP_EXP) { let ex: f64 = fv[dst + e]; f1 = ex; f2 = ex; }
        else if (op == OP_LOG) { f1 = 1.0 / x; f2 = -1.0 / (x * x); }
        else if (op == OP_SQRT) { let s: f64 = fv[dst + e]; f1 = 0.5 / s; f2 = -0.25 / (s * x); }
        else if (op == OP_TANH) { let th: f64 = fv[dst + e]; f1 = 1.0 - th * th; f2 = -2.0 * th * f1; }
        else if (op == OP_SIGMOID) { let sg: f64 = fv[dst + e]; f1 = sg * (1.0 - sg); f2 = f1 * (1.0 - 2.0 * sg); }
        else { f1 = 1.0 if x > 0.0 else 0.0; f2 = 0.0; }
        av[sl + e] += cv * f1;
        ad[sl + e] += cd * f1 + cv * f2 * dx;
      }
    } else if (op == OP_SUM) {
      let l: i32 = g.lhsPtr[i]; let sl: i32 = fwdOff[l];
      let lsz: i32 = g.s0Ptr[l] * g.s1Ptr[l];
      let cv: f64 = av[dst]; let cd: f64 = ad[dst];
      for (let e: i32 = 0; e < lsz; e += 1) { av[sl + e] += cv; ad[sl + e] += cd; }
    }
    i -= 1;
  }
  stdArenaReset(mark);
  return 0;
}

// Graph-colored Sparse Hessian over TensorGraph using exact forward-over-reverse tfHvpExact.
// `adjMask` is an n x n u8 sparsity matrix (1 where H_{ij} may be nonzero).
// Evaluates only `numColors` HVP passes and writes dense `outHess` (n x n).
export function tfSparseHessian(
  tgPtr: usize,
  primalsPtr: ptr<f64>,
  adjMask: ptr<u8>,
  outHess: ptr<f64>
): i32 {
  if (tgPtr == 0) return -1;
  let n: i32 = tgInputCount(tgPtr);
  if (n <= 0) return -1;

  stdArenaInit(32);
  let mark: usize = stdArenaMark();

  let cg: usize = colorGraphNew(n);
  for (let i: i32 = 0; i < n; i += 1) {
    for (let j: i32 = i + 1; j < n; j += 1) {
      if (adjMask[i * n + j] != (0u8) || adjMask[j * n + i] != (0u8)) {
        colorGraphAddEdge(cg, i, j);
      }
    }
  }
  let colorsPtr: ptr<i32> = stdAlloc(n * 4) as ptr<i32>;
  let spillsPtr: ptr<i32> = stdAlloc(n * 4) as ptr<i32>;
  let numColors: i32 = 1;
  while (numColors <= n) {
    if (colorGraphSolve(cg, numColors, colorsPtr, spillsPtr) == 0) break;
    numColors += 1;
  }

  for (let k: i32 = 0; k < n * n; k += 1) outHess[k] = 0.0;
  let seed: ptr<f64> = stdAlloc(n * 8) as ptr<f64>;
  let hvpCol: ptr<f64> = stdAlloc(n * 8) as ptr<f64>;

  for (let c: i32 = 0; c < numColors; c += 1) {
    for (let j: i32 = 0; j < n; j += 1) {
      seed[j] = 1.0 if colorsPtr[j] == c else 0.0;
    }
    if (tfHvpExact(tgPtr, primalsPtr, seed, hvpCol) != 0) {
      stdArenaReset(mark);
      return -1;
    }
    for (let i: i32 = 0; i < n; i += 1) {
      for (let j: i32 = 0; j < n; j += 1) {
        if (colorsPtr[j] == c && (adjMask[i * n + j] != (0u8) || i == j)) {
          outHess[i * n + j] = hvpCol[i];
        }
      }
    }
  }

  stdArenaReset(mark);
  return numColors;
}

export function tfVmap(
  tgPtr: usize,
  batchSize: i32,
  batchInputsPtr: ptr<f64>,
  outBatchPtr: ptr<f64>
): i32 {
  if (tgPtr == 0 || batchSize < 0) return -1;
  let inDim: i32 = tgInputCount(tgPtr);
  let outDim: i32 = tgOutputSize(tgPtr);
  if (outDim <= 0) return -1;
  tgPlanScratch(tgPtr);

  let inBase: usize = batchInputsPtr as usize;
  let outBase: usize = outBatchPtr as usize;
  for (let b: i32 = 0; b < batchSize; b += 1) {
    let inSlice: ptr<f64> = (inBase + ((b * inDim * 8) as usize)) as ptr<f64>;
    let outSlice: ptr<f64> = (outBase + ((b * outDim * 8) as usize)) as ptr<f64>;
    if (tgEvalTape(tgPtr, inSlice, outSlice) != 0) return -1;
  }
  return 0;
}

export function tfScan(
  stepTgPtr: usize,
  initState: f64,
  xsPtr: ptr<f64>,
  len: i32,
  outStatesPtr: ptr<f64>
): f64 {
  if (stepTgPtr == 0 || len <= 0) return initState;
  tgPlanScratch(stepTgPtr);
  stdArenaInit(32);
  let mark: usize = stdArenaMark();
  let stepIn: ptr<f64> = stdAlloc(16) as ptr<f64>;
  let stepOut: ptr<f64> = stdAlloc(8) as ptr<f64>;

  let state: f64 = initState;
  let hasOut: bool = (outStatesPtr as usize) != 0;
  let hasXs: bool = (xsPtr as usize) != 0;
  for (let t: i32 = 0; t < len; t += 1) {
    stepIn[0] = state;
    stepIn[1] = xsPtr[t] if hasXs else 0.0;
    tgEvalTape(stepTgPtr, stepIn, stepOut);
    state = stepOut[0];
    if (hasOut) outStatesPtr[t] = state;
  }

  stdArenaReset(mark);
  return state;
}

function isqrtI32(n: i32): i32 {
  if (n <= 1) return n;
  let r: i32 = 1;
  while ((r + 1) * (r + 1) <= n) {
    r += 1;
  }
  return r;
}

// Checkpointed reverse-mode AD over scan: O(sqrt(T)) checkpoint storage.
export function tfScanGrad(
  stepTgPtr: usize,
  initState: f64,
  xsPtr: ptr<f64>,
  len: i32,
  dLossDState: f64,
  outDInitPtr: ptr<f64>,
  outDXsPtr: ptr<f64>
): void {
  if (len <= 0 || stepTgPtr == 0) {
    if ((outDInitPtr as usize) != 0) outDInitPtr[0] = dLossDState;
    return;
  }
  tgPlanScratch(stepTgPtr);

  stdArenaInit(32);
  let mark: usize = stdArenaMark();

  let stride: i32 = 1 if len <= 4 else isqrtI32(len);
  let numCkpts: i32 = (len + stride - 1) / stride;
  let ckpts: ptr<f64> = stdAlloc(numCkpts * 8) as ptr<f64>;
  let localStates: ptr<f64> = stdAlloc(stride * 8) as ptr<f64>;
  let stepIn: ptr<f64> = stdAlloc(16) as ptr<f64>;
  let stepOut: ptr<f64> = stdAlloc(8) as ptr<f64>;
  let stepGrads: ptr<f64> = stdAlloc(16) as ptr<f64>;

  let state: f64 = initState;
  let hasXs: bool = (xsPtr as usize) != 0;
  for (let t: i32 = 0; t < len; t += 1) {
    if ((t % stride) == 0) {
      ckpts[t / stride] = state;
    }
    stepIn[0] = state;
    stepIn[1] = xsPtr[t] if hasXs else 0.0;
    tgEvalTape(stepTgPtr, stepIn, stepOut);
    state = stepOut[0];
  }

  let adjCarry: f64 = dLossDState;
  let hasDXs: bool = (outDXsPtr as usize) != 0;
  let c: i32 = numCkpts - 1;
  while (c >= 0) {
    let tStart: i32 = c * stride;
    let tEnd: i32 = tStart + stride;
    if (tEnd > len) tEnd = len;
    let blockLen: i32 = tEnd - tStart;

    let s: f64 = ckpts[c];
    for (let k: i32 = 0; k < blockLen; k += 1) {
      localStates[k] = s;
      stepIn[0] = s;
      stepIn[1] = xsPtr[tStart + k] if hasXs else 0.0;
      tgEvalTape(stepTgPtr, stepIn, stepOut);
      s = stepOut[0];
    }

    let k: i32 = blockLen - 1;
    while (k >= 0) {
      let t: i32 = tStart + k;
      stepIn[0] = localStates[k];
      stepIn[1] = xsPtr[t] if hasXs else 0.0;
      tfVjp(stepTgPtr, stepIn, adjCarry, stepGrads);
      if (hasDXs) outDXsPtr[t] = stepGrads[1];
      adjCarry = stepGrads[0];
      k -= 1;
    }

    c -= 1;
  }

  if ((outDInitPtr as usize) != 0) {
    outDInitPtr[0] = adjCarry;
  }
  stdArenaReset(mark);
}

// ---- Plan Compilation: Algebraic Simplification + CSE + DCE + FMA Fusion + Scratch Planning ----

function findOptCse(optTg: TensorGraph, op: i32, lhs: i32, rhs: i32, s0: i32, s1: i32, val: f64): i32 {
  for (let i: i32 = 0; i < optTg.nodeCount; i += 1) {
    if (
      optTg.opPtr[i] == op &&
      optTg.lhsPtr[i] == lhs &&
      optTg.rhsPtr[i] == rhs &&
      optTg.s0Ptr[i] == s0 &&
      optTg.s1Ptr[i] == s1
    ) {
      if (op != OP_CONST || optTg.valPtr[i] == val) {
        return i;
      }
    }
  }
  return -1;
}

function addOptConstCse(optPtr: usize, val: f64): i32 {
  let g: TensorGraph = (optPtr as TensorGraph);
  let found: i32 = findOptCse(g, OP_CONST, -1, -1, 1, 1, val);
  return found if found >= 0 else tgConst(optPtr, val);
}

function addOptBinCse(optPtr: usize, op: i32, a: i32, b: i32): i32 {
  let g: TensorGraph = (optPtr as TensorGraph);
  let lhs: i32 = a;
  let rhs: i32 = b;
  if ((op == OP_ADD || op == OP_MUL) && rhs < lhs) {
    lhs = b;
    rhs = a;
  }
  let s0: i32 = g.s0Ptr[lhs] if g.s0Ptr[lhs] > g.s0Ptr[rhs] else g.s0Ptr[rhs];
  let s1: i32 = g.s1Ptr[lhs] if g.s1Ptr[lhs] > g.s1Ptr[rhs] else g.s1Ptr[rhs];
  let found: i32 = findOptCse(g, op, lhs, rhs, s0, s1, 0.0);
  if (found >= 0) return found;
  if (op == OP_ADD) return tgAdd(optPtr, lhs, rhs);
  if (op == OP_SUB) return tgSub(optPtr, lhs, rhs);
  if (op == OP_MUL) return tgMul(optPtr, lhs, rhs);
  if (op == OP_DIV) return tgDiv(optPtr, lhs, rhs);
  if (op == OP_EQ) return tgEq(optPtr, lhs, rhs);
  if (op == OP_MATMUL) return tgMatmul(optPtr, lhs, rhs);
  return tgSolve(optPtr, lhs, rhs);
}

function addOptUnCse(optPtr: usize, op: i32, a: i32): i32 {
  let g: TensorGraph = (optPtr as TensorGraph);
  let s0: i32 = 1 if op == OP_SUM else g.s0Ptr[a];
  let s1: i32 = 1 if op == OP_SUM else g.s1Ptr[a];
  let found: i32 = findOptCse(g, op, a, -1, s0, s1, 0.0);
  if (found >= 0) return found;
  if (op == OP_NEG) return tgNeg(optPtr, a);
  if (op == OP_SIN) return tgSin(optPtr, a);
  if (op == OP_COS) return tgCos(optPtr, a);
  if (op == OP_EXP) return tgExp(optPtr, a);
  if (op == OP_LOG) return tgLog(optPtr, a);
  if (op == OP_SQRT) return tgSqrt(optPtr, a);
  if (op == OP_TANH) return tgTanh(optPtr, a);
  if (op == OP_SIGMOID) return tgSigmoid(optPtr, a);
  if (op == OP_RELU) return tgRelu(optPtr, a);
  if (op == OP_GELU) return tgGelu(optPtr, a);
  if (op == OP_SOFTMAX) return tgSoftmax(optPtr, a);
  if (op == OP_LAYERNORM) return tgLayerNorm(optPtr, a);
  if (op == OP_REDUCE_MAX) return tgReduceMax(optPtr, a);
  return tgSum(optPtr, a);
}

function isConstVal(g: TensorGraph, id: i32, target: f64): bool {
  if (id < 0 || id >= g.nodeCount) return false;
  return g.opPtr[id] == OP_CONST && g.valPtr[id] == target;
}

function isScalarNode(g: TensorGraph, id: i32): bool {
  if (id < 0 || id >= g.nodeCount) return false;
  return g.s0Ptr[id] == 1 && g.s1Ptr[id] == 1;
}

function markReachable(g: TensorGraph, id: i32, reach: ptr<i32>): void {
  if (id < 0 || id >= g.nodeCount) return;
  if (reach[id] != 0) return;
  reach[id] = 1;
  let op: i32 = g.opPtr[id];
  if (op != OP_CONST && op != OP_INPUT && op != OP_VAR) {
    markReachable(g, g.lhsPtr[id], reach);
    markReachable(g, g.rhsPtr[id], reach);
    if (op == OP_WHERE) markReachable(g, g.auxPtr[id], reach);
  }
}

function planScratch(plan: TransformPlan): void {
  let n: i32 = plan.instCount;
  if (n <= 0) {
    plan.scratchSlots = 0;
    return;
  }
  stdArenaInit(32);
  let mark: usize = stdArenaMark();
  let lastUse: ptr<i32> = stdAlloc(n * 4) as ptr<i32>;
  let totalElems: i32 = 0;
  for (let i: i32 = 0; i < n; i += 1) {
    lastUse[i] = i;
    totalElems += plan.shape0Ptr[i] * plan.shape1Ptr[i];
  }
  for (let i: i32 = 0; i < n; i += 1) {
    let op: i32 = plan.opPtr[i];
    if (op != OP_CONST && op != OP_INPUT && op != OP_VAR) {
      let useEnd: i32 = (i + 1) if (op == OP_MATMUL || op == OP_SUM || op == OP_CSR_MATVEC) else i;
      let a: i32 = plan.s0Ptr[i];
      let b: i32 = plan.s1Ptr[i];
      let c: i32 = plan.s2Ptr[i];
      if (a >= 0 && a < n && useEnd > lastUse[a]) lastUse[a] = useEnd;
      if (b >= 0 && b < n && useEnd > lastUse[b]) lastUse[b] = useEnd;
      if (c >= 0 && c < n && useEnd > lastUse[c]) lastUse[c] = useEnd;
    }
  }
  lastUse[n - 1] = n + 1;

  let slotFreeAt: ptr<i32> = stdAlloc((totalElems if totalElems > 0 else 1) * 4) as ptr<i32>;
  let totalSlots: i32 = 0;
  let instSlot: ptr<i32> = stdAlloc(n * 4) as ptr<i32>;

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
      totalSlots = totalSlots + sz;
    }
    instSlot[i] = found;
    let die: i32 = lastUse[i];
    for (let k: i32 = 0; k < sz; k += 1) {
      slotFreeAt[found + k] = die;
    }
  }

  for (let i: i32 = 0; i < n; i += 1) {
    plan.dstPtr[i] = instSlot[i];
    let op: i32 = plan.opPtr[i];
    if (op != OP_CONST && op != OP_INPUT && op != OP_VAR) {
      if (plan.s0Ptr[i] >= 0) plan.s0Ptr[i] = instSlot[plan.s0Ptr[i]];
      if (plan.s1Ptr[i] >= 0) plan.s1Ptr[i] = instSlot[plan.s1Ptr[i]];
      if (plan.s2Ptr[i] >= 0) plan.s2Ptr[i] = instSlot[plan.s2Ptr[i]];
    }
  }

  plan.scratchSlots = totalSlots;
  plan.outSlot = instSlot[n - 1];
  plan.outSize = plan.shape0Ptr[n - 1] * plan.shape1Ptr[n - 1];
  stdArenaReset(mark);
  plan.scratchPtr = stdAlloc((totalSlots if totalSlots > 0 else 1) * 8) as ptr<f64>;
}

export function tfCompile(tgPtr: usize): usize {
  if (tgPtr == 0) return 0;
  let src: TensorGraph = (tgPtr as TensorGraph);
  let n: i32 = src.nodeCount;
  if (n <= 0) return 0;

  let optPtr: usize = tgNew(n + 8);
  let opt: TensorGraph = (optPtr as TensorGraph);
  let remap: ptr<i32> = stdAlloc(n * 4) as ptr<i32>;

  // Pass 1: Constant folding + Algebraic identities + CSE
  for (let i: i32 = 0; i < n; i += 1) {
    let op: i32 = src.opPtr[i];
    let l: i32 = src.lhsPtr[i];
    let r: i32 = src.rhsPtr[i];
    let rl: i32 = remap[l] if (op != OP_CONST && op != OP_INPUT && op != OP_VAR && l >= 0) else l;
    let rr: i32 = remap[r] if (op != OP_CONST && op != OP_INPUT && op != OP_VAR && r >= 0) else r;
    let mapped: i32 = -1;

    if (op == OP_CONST) {
      mapped = addOptConstCse(optPtr, src.valPtr[i]);
    } else if (op == OP_INPUT) {
      let idx: i32 = src.lhsPtr[i];
      let s0: i32 = src.s0Ptr[i];
      let s1: i32 = src.s1Ptr[i];
      let found: i32 = findOptCse(opt, OP_INPUT, idx, -1, s0, s1, 0.0);
      mapped = found if found >= 0 else tgInputShape(optPtr, idx, s0, s1);
    } else if (op == OP_VAR) {
      let idx: i32 = src.lhsPtr[i];
      let found: i32 = findOptCse(opt, OP_VAR, idx, -1, 1, 1, 0.0);
      mapped = found if found >= 0 else tgVar(optPtr, idx);
    } else if (op == OP_DER) {
      mapped = tgDer(optPtr, rl);
    } else if (op == OP_NEG) {
      if (opt.opPtr[rl] == OP_CONST) {
        mapped = addOptConstCse(optPtr, -opt.valPtr[rl]);
      } else if (opt.opPtr[rl] == OP_NEG) {
        mapped = opt.lhsPtr[rl];
      } else {
        mapped = addOptUnCse(optPtr, OP_NEG, rl);
      }
    } else if (op == OP_SIN || op == OP_COS || op == OP_EXP) {
      if (opt.opPtr[rl] == OP_CONST) {
        let v: f64 = opt.valPtr[rl];
        let fv: f64 = sinApprox(v) if op == OP_SIN else (cosApprox(v) if op == OP_COS else expApprox(v));
        mapped = addOptConstCse(optPtr, fv);
      } else {
        mapped = addOptUnCse(optPtr, op, rl);
      }
    } else if (
      op == OP_LOG || op == OP_SQRT || op == OP_TANH || op == OP_SIGMOID || op == OP_RELU || op == OP_GELU ||
      op == OP_SOFTMAX || op == OP_LAYERNORM || op == OP_REDUCE_MAX
    ) {
      mapped = addOptUnCse(optPtr, op, rl);
    } else if (op == OP_WHERE) {
      let rcnd: i32 = remap[src.auxPtr[i]] if src.auxPtr[i] >= 0 else -1;
      mapped = tgWhere(optPtr, rcnd, rl, rr);
    } else if (op == OP_CONV2D) {
      mapped = tgConv2d(optPtr, rl, rr);
    } else if (op == OP_SUM) {
      if (opt.opPtr[rl] == OP_CONST) {
        mapped = rl;
      } else {
        mapped = addOptUnCse(optPtr, OP_SUM, rl);
      }
    } else if (op == OP_ADD) {
      if (opt.opPtr[rl] == OP_CONST && opt.opPtr[rr] == OP_CONST) {
        mapped = addOptConstCse(optPtr, opt.valPtr[rl] + opt.valPtr[rr]);
      } else if (isConstVal(opt, rl, 0.0) && isScalarNode(opt, rr)) {
        mapped = rr;
      } else if (isConstVal(opt, rr, 0.0) && isScalarNode(opt, rl)) {
        mapped = rl;
      } else {
        mapped = addOptBinCse(optPtr, OP_ADD, rl, rr);
      }
    } else if (op == OP_SUB || op == OP_EQ) {
      if (opt.opPtr[rl] == OP_CONST && opt.opPtr[rr] == OP_CONST) {
        mapped = addOptConstCse(optPtr, opt.valPtr[rl] - opt.valPtr[rr]);
      } else if (op == OP_SUB && isConstVal(opt, rr, 0.0) && isScalarNode(opt, rl)) {
        mapped = rl;
      } else if (op == OP_SUB && isConstVal(opt, rl, 0.0) && isScalarNode(opt, rr)) {
        mapped = addOptUnCse(optPtr, OP_NEG, rr);
      } else if (rl == rr && isScalarNode(opt, rl)) {
        mapped = addOptConstCse(optPtr, 0.0);
      } else {
        mapped = addOptBinCse(optPtr, op, rl, rr);
      }
    } else if (op == OP_MUL) {
      if (opt.opPtr[rl] == OP_CONST && opt.opPtr[rr] == OP_CONST) {
        mapped = addOptConstCse(optPtr, opt.valPtr[rl] * opt.valPtr[rr]);
      } else if ((isConstVal(opt, rl, 0.0) || isConstVal(opt, rr, 0.0)) && isScalarNode(opt, rl) && isScalarNode(opt, rr)) {
        mapped = addOptConstCse(optPtr, 0.0);
      } else if (isConstVal(opt, rl, 1.0) && isScalarNode(opt, rr)) {
        mapped = rr;
      } else if (isConstVal(opt, rr, 1.0) && isScalarNode(opt, rl)) {
        mapped = rl;
      } else if (isConstVal(opt, rl, -1.0) && isScalarNode(opt, rr)) {
        mapped = addOptUnCse(optPtr, OP_NEG, rr);
      } else if (isConstVal(opt, rr, -1.0) && isScalarNode(opt, rl)) {
        mapped = addOptUnCse(optPtr, OP_NEG, rl);
      } else {
        mapped = addOptBinCse(optPtr, OP_MUL, rl, rr);
      }
    } else if (op == OP_DIV) {
      if (opt.opPtr[rl] == OP_CONST && opt.opPtr[rr] == OP_CONST) {
        mapped = addOptConstCse(optPtr, opt.valPtr[rl] / opt.valPtr[rr]);
      } else if (isConstVal(opt, rr, 1.0) && isScalarNode(opt, rl)) {
        mapped = rl;
      } else if (isConstVal(opt, rr, -1.0) && isScalarNode(opt, rl)) {
        mapped = addOptUnCse(optPtr, OP_NEG, rl);
      } else if (isConstVal(opt, rl, 0.0) && isScalarNode(opt, rl) && isScalarNode(opt, rr) && !isConstVal(opt, rr, 0.0)) {
        mapped = addOptConstCse(optPtr, 0.0);
      } else if (rl == rr && isScalarNode(opt, rl) && !isConstVal(opt, rl, 0.0)) {
        mapped = addOptConstCse(optPtr, 1.0);
      } else {
        mapped = addOptBinCse(optPtr, OP_DIV, rl, rr);
      }
    } else if (op == OP_SOLVE) {
      if (opt.opPtr[rl] == OP_CONST && opt.opPtr[rr] == OP_CONST) {
        mapped = addOptConstCse(optPtr, opt.valPtr[rr] / opt.valPtr[rl]);
      } else {
        mapped = addOptBinCse(optPtr, OP_SOLVE, rl, rr);
      }
    } else if (op == OP_MATMUL) {
      mapped = addOptBinCse(optPtr, OP_MATMUL, rl, rr);
    } else if (op == OP_CSR_MATVEC) {
      let csrPtr: usize = tgNodeCsrPtr(tgPtr, i);
      if (csrPtr != 0) {
        let found: i32 = -1;
        for (let ci: i32 = 0; ci < opt.nodeCount; ci += 1) {
          if (opt.opPtr[ci] == OP_CSR_MATVEC && opt.lhsPtr[ci] == rl && tgNodeCsrPtr(optPtr, ci) == csrPtr) {
            found = ci;
            break;
          }
        }
        mapped = found if found >= 0 else tgCsrMatvec(optPtr, csrPtr, rl);
      }
    }

    if (mapped >= 0) {
      if (src.s0Ptr[i] != 1 || src.s1Ptr[i] != 1) {
        if (opt.opPtr[mapped] != OP_CONST) {
          tgSetNodeShape(optPtr, mapped, src.s0Ptr[i], src.s1Ptr[i]);
        }
      }
    }
    remap[i] = mapped;
  }

  let srcOut: i32 = tgOutputNode(tgPtr);
  let optOut: i32 = remap[srcOut] if (srcOut >= 0 && srcOut < n) else (opt.nodeCount - 1);
  tgSetOutput(optPtr, optOut);

  // Pass 2: Dead Code Elimination + Reference Counting for FMA Fusion
  let optN: i32 = opt.nodeCount;
  let reach: ptr<i32> = stdAlloc(optN * 4) as ptr<i32>;
  markReachable(opt, optOut, reach);

  let uses: ptr<i32> = stdAlloc(optN * 4) as ptr<i32>;
  for (let i: i32 = 0; i < optN; i += 1) {
    if (reach[i] == 0) continue;
    let op: i32 = opt.opPtr[i];
    if (op != OP_CONST && op != OP_INPUT && op != OP_VAR) {
      let l: i32 = opt.lhsPtr[i];
      let r: i32 = opt.rhsPtr[i];
      if (l >= 0 && l < optN) uses[l] = uses[l] + 1;
      if (r >= 0 && r < optN) uses[r] = uses[r] + 1;
    }
  }

  let fusedMul: ptr<i32> = stdAlloc(optN * 4) as ptr<i32>;
  let dceCount: i32 = 0;
  for (let i: i32 = 0; i < optN; i += 1) {
    if (reach[i] == 0) continue;
    let op: i32 = opt.opPtr[i];
    if (op == OP_ADD && isScalarNode(opt, i)) {
      let l: i32 = opt.lhsPtr[i];
      let r: i32 = opt.rhsPtr[i];
      if (l >= 0 && opt.opPtr[l] == OP_MUL && uses[l] == 1 && isScalarNode(opt, l)) {
        fusedMul[l] = 1;
      } else if (r >= 0 && opt.opPtr[r] == OP_MUL && uses[r] == 1 && isScalarNode(opt, r)) {
        fusedMul[r] = 1;
      }
    } else if (op == OP_SUB && isScalarNode(opt, i)) {
      let l: i32 = opt.lhsPtr[i];
      let r: i32 = opt.rhsPtr[i];
      if (r >= 0 && opt.opPtr[r] == OP_MUL && uses[r] == 1 && isScalarNode(opt, r)) {
        fusedMul[r] = 1;
      } else if (l >= 0 && opt.opPtr[l] == OP_MUL && uses[l] == 1 && isScalarNode(opt, l)) {
        fusedMul[l] = 1;
      }
    } else if (op == OP_RELU) {
      let l: i32 = opt.lhsPtr[i];
      if (l >= 0 && opt.opPtr[l] == OP_MATMUL && uses[l] == 1) {
        fusedMul[l] = 1;
      }
    }
  }

  let dcePtr: usize = tgNew(optN + 4);
  let optToDce: ptr<i32> = stdAlloc(optN * 4) as ptr<i32>;
  let csrTotal: i32 = 0;
  for (let i: i32 = 0; i < optN; i += 1) {
    optToDce[i] = -1;
    if (reach[i] == 0) continue;
    let op: i32 = opt.opPtr[i];
    let dl: i32 = optToDce[opt.lhsPtr[i]] if (op != OP_CONST && op != OP_INPUT && op != OP_VAR && opt.lhsPtr[i] >= 0) else opt.lhsPtr[i];
    let dr: i32 = optToDce[opt.rhsPtr[i]] if (op != OP_CONST && op != OP_INPUT && op != OP_VAR && opt.rhsPtr[i] >= 0) else opt.rhsPtr[i];
    let nid: i32 = -1;
    if (op == OP_CONST) nid = tgConst(dcePtr, opt.valPtr[i]);
    else if (op == OP_INPUT) nid = tgInputShape(dcePtr, opt.lhsPtr[i], opt.s0Ptr[i], opt.s1Ptr[i]);
    else if (op == OP_VAR) nid = tgVar(dcePtr, opt.lhsPtr[i]);
    else if (op == OP_DER) nid = tgDer(dcePtr, dl);
    else if (op == OP_ADD) nid = tgAdd(dcePtr, dl, dr);
    else if (op == OP_SUB) nid = tgSub(dcePtr, dl, dr);
    else if (op == OP_MUL) nid = tgMul(dcePtr, dl, dr);
    else if (op == OP_DIV) nid = tgDiv(dcePtr, dl, dr);
    else if (op == OP_NEG) nid = tgNeg(dcePtr, dl);
    else if (op == OP_SIN) nid = tgSin(dcePtr, dl);
    else if (op == OP_COS) nid = tgCos(dcePtr, dl);
    else if (op == OP_EXP) nid = tgExp(dcePtr, dl);
    else if (op == OP_LOG) nid = tgLog(dcePtr, dl);
    else if (op == OP_SQRT) nid = tgSqrt(dcePtr, dl);
    else if (op == OP_TANH) nid = tgTanh(dcePtr, dl);
    else if (op == OP_SIGMOID) nid = tgSigmoid(dcePtr, dl);
    else if (op == OP_RELU) nid = tgRelu(dcePtr, dl);
    else if (op == OP_GELU) nid = tgGelu(dcePtr, dl);
    else if (op == OP_SOFTMAX) nid = tgSoftmax(dcePtr, dl);
    else if (op == OP_LAYERNORM) nid = tgLayerNorm(dcePtr, dl);
    else if (op == OP_REDUCE_MAX) nid = tgReduceMax(dcePtr, dl);
    else if (op == OP_WHERE) {
      let dcnd: i32 = optToDce[opt.auxPtr[i]] if opt.auxPtr[i] >= 0 else -1;
      nid = tgWhere(dcePtr, dcnd, dl, dr);
    }
    else if (op == OP_CONV2D) nid = tgConv2d(dcePtr, dl, dr);
    else if (op == OP_MATMUL) nid = tgMatmul(dcePtr, dl, dr);
    else if (op == OP_SUM) nid = tgSum(dcePtr, dl);
    else if (op == OP_EQ) nid = tgEq(dcePtr, dl, dr);
    else if (op == OP_SOLVE) nid = tgSolve(dcePtr, dl, dr);
    else if (op == OP_CSR_MATVEC) {
      nid = tgCsrMatvec(dcePtr, tgNodeCsrPtr(optPtr, i), dl);
      csrTotal += 1;
    }
    optToDce[i] = nid;
    if (fusedMul[i] == 0) dceCount += 1;
  }
  if (optOut >= 0) tgSetOutput(dcePtr, optToDce[optOut]);
  tgPlanScratch(dcePtr);

  let instCap: i32 = dceCount if dceCount > 0 else 1;
  let planPtr: usize = stdAlloc(sizeof(TransformPlan));
  let plan: TransformPlan = (planPtr as TransformPlan);
  plan.optTgPtr = dcePtr;
  plan.instCount = instCap;
  plan.opPtr = stdAlloc(instCap * 4) as ptr<i32>;
  plan.dstPtr = stdAlloc(instCap * 4) as ptr<i32>;
  plan.s0Ptr = stdAlloc(instCap * 4) as ptr<i32>;
  plan.s1Ptr = stdAlloc(instCap * 4) as ptr<i32>;
  plan.s2Ptr = stdAlloc(instCap * 4) as ptr<i32>;
  plan.auxPtr = stdAlloc(instCap * 4) as ptr<i32>;
  plan.shape0Ptr = stdAlloc(instCap * 4) as ptr<i32>;
  plan.shape1Ptr = stdAlloc(instCap * 4) as ptr<i32>;
  plan.constPtr = stdAlloc(instCap * 8) as ptr<f64>;
  plan.inputCount = src.inputCount;
  plan.csrCount = csrTotal;
  plan.csrArrPtr = stdAlloc(csrTotal * sizeof(PlanCsrRef)) if csrTotal > 0 else 0;

  let optToInst: ptr<i32> = stdAlloc(optN * 4) as ptr<i32>;
  let pc: i32 = 0;
  let csrIdx: i32 = 0;
  for (let i: i32 = 0; i < optN; i += 1) {
    optToInst[i] = -1;
    if (reach[i] == 0 || fusedMul[i] != 0) continue;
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
    } else if (op == OP_ADD && l >= 0 && fusedMul[l] != 0) {
      plan.opPtr[pc] = TF_OP_FMA;
      plan.s0Ptr[pc] = optToInst[opt.lhsPtr[l]];
      plan.s1Ptr[pc] = optToInst[opt.rhsPtr[l]];
      plan.s2Ptr[pc] = optToInst[r];
    } else if (op == OP_ADD && r >= 0 && fusedMul[r] != 0) {
      plan.opPtr[pc] = TF_OP_FMA;
      plan.s0Ptr[pc] = optToInst[opt.lhsPtr[r]];
      plan.s1Ptr[pc] = optToInst[opt.rhsPtr[r]];
      plan.s2Ptr[pc] = optToInst[l];
    } else if (op == OP_SUB && r >= 0 && fusedMul[r] != 0) {
      plan.opPtr[pc] = TF_OP_FNMA;
      plan.s0Ptr[pc] = optToInst[opt.lhsPtr[r]];
      plan.s1Ptr[pc] = optToInst[opt.rhsPtr[r]];
      plan.s2Ptr[pc] = optToInst[l];
    } else if (op == OP_SUB && l >= 0 && fusedMul[l] != 0) {
      plan.opPtr[pc] = TF_OP_FMS;
      plan.s0Ptr[pc] = optToInst[opt.lhsPtr[l]];
      plan.s1Ptr[pc] = optToInst[opt.rhsPtr[l]];
      plan.s2Ptr[pc] = optToInst[r];
    } else if (op == OP_RELU && l >= 0 && fusedMul[l] != 0 && opt.opPtr[l] == OP_MATMUL) {
      let ml: i32 = opt.lhsPtr[l];
      let mr: i32 = opt.rhsPtr[l];
      plan.opPtr[pc] = TF_OP_MATMUL_RELU;
      plan.s0Ptr[pc] = optToInst[ml];
      plan.s1Ptr[pc] = optToInst[mr];
      plan.auxPtr[pc] = opt.s1Ptr[ml];
    } else {
      plan.opPtr[pc] = op;
      plan.s0Ptr[pc] = optToInst[l] if l >= 0 else -1;
      plan.s1Ptr[pc] = optToInst[r] if r >= 0 else -1;
      if (op == OP_MATMUL && l >= 0) {
        plan.auxPtr[pc] = opt.s1Ptr[l];
      } else if (op == OP_SUM && l >= 0) {
        plan.auxPtr[pc] = opt.s0Ptr[l] * opt.s1Ptr[l];
      } else if (op == OP_REDUCE_MAX && l >= 0) {
        plan.auxPtr[pc] = opt.s0Ptr[l] * opt.s1Ptr[l];
      } else if (op == OP_WHERE) {
        plan.s2Ptr[pc] = optToInst[opt.auxPtr[i]] if opt.auxPtr[i] >= 0 else -1;
      } else if (op == OP_CONV2D && l >= 0 && r >= 0) {
        plan.auxPtr[pc] = (opt.s0Ptr[r] << 8) | opt.s1Ptr[r];
        plan.s2Ptr[pc] = opt.s1Ptr[l];
      } else if (op == OP_CSR_MATVEC) {
        plan.auxPtr[pc] = csrIdx;
        planSetCsr(plan, csrIdx, tgNodeCsrPtr(optPtr, i));
        csrIdx += 1;
      }
    }
    optToInst[i] = pc;
    pc += 1;
  }
  plan.instCount = pc;

  planScratch(plan);
  return planPtr;
}

export function tfInstCount(planPtr: usize): i32 {
  return (planPtr as TransformPlan).instCount if planPtr != 0 else 0;
}

export function tfScratchSlots(planPtr: usize): i32 {
  return (planPtr as TransformPlan).scratchSlots if planPtr != 0 else 0;
}

export function tfRun(planPtr: usize, inputsPtr: ptr<f64>, outPtr: ptr<f64>): i32 {
  if (planPtr == 0) return -1;
  let plan: TransformPlan = (planPtr as TransformPlan);
  let n: i32 = plan.instCount;
  if (n <= 0) return -1;
  let tape: ptr<f64> = plan.scratchPtr;
  let hasIn: bool = (inputsPtr as usize) != 0;

  for (let i: i32 = 0; i < n; i += 1) {
    let op: i32 = plan.opPtr[i];
    let dst: i32 = plan.dstPtr[i];
    let a: i32 = plan.s0Ptr[i];
    let b: i32 = plan.s1Ptr[i];
    let c: i32 = plan.s2Ptr[i];
    let sz: i32 = plan.shape0Ptr[i] * plan.shape1Ptr[i];

    if (op == OP_CONST) {
      tape[dst] = plan.constPtr[i];
    } else if (op == OP_INPUT || op == OP_VAR) {
      for (let e: i32 = 0; e < sz; e += 1) {
        tape[dst + e] = inputsPtr[a + e] if hasIn else 0.0;
      }
    } else if (op == OP_DER) {
      tape[dst] = 0.0;
    } else if (op == TF_OP_FMA) {
      tape[dst] = tape[a] * tape[b] + tape[c];
    } else if (op == TF_OP_FNMA) {
      tape[dst] = tape[c] - tape[a] * tape[b];
    } else if (op == TF_OP_FMS) {
      tape[dst] = tape[a] * tape[b] - tape[c];
    } else if (op == OP_ADD) {
      for (let e: i32 = 0; e < sz; e += 1) tape[dst + e] = tape[a + e] + tape[b + e];
    } else if (op == OP_SUB || op == OP_EQ) {
      for (let e: i32 = 0; e < sz; e += 1) tape[dst + e] = tape[a + e] - tape[b + e];
    } else if (op == OP_MUL) {
      for (let e: i32 = 0; e < sz; e += 1) tape[dst + e] = tape[a + e] * tape[b + e];
    } else if (op == OP_DIV) {
      for (let e: i32 = 0; e < sz; e += 1) tape[dst + e] = tape[a + e] / tape[b + e];
    } else if (op == OP_SOLVE) {
      for (let e: i32 = 0; e < sz; e += 1) tape[dst + e] = tape[b + e] / tape[a + e];
    } else if (op == OP_NEG) {
      for (let e: i32 = 0; e < sz; e += 1) tape[dst + e] = -tape[a + e];
    } else if (op == OP_SIN) {
      for (let e: i32 = 0; e < sz; e += 1) tape[dst + e] = sinApprox(tape[a + e]);
    } else if (op == OP_COS) {
      for (let e: i32 = 0; e < sz; e += 1) tape[dst + e] = cosApprox(tape[a + e]);
    } else if (op == OP_EXP) {
      for (let e: i32 = 0; e < sz; e += 1) tape[dst + e] = expApprox(tape[a + e]);
    } else if (op == OP_SUM) {
      let lsz: i32 = plan.auxPtr[i];
      let acc: f64 = 0.0;
      for (let e: i32 = 0; e < lsz; e += 1) acc += tape[a + e];
      tape[dst] = acc;
    } else if (op == OP_MATMUL || op == TF_OP_MATMUL_RELU) {
      let m: i32 = plan.shape0Ptr[i];
      let k: i32 = plan.auxPtr[i];
      let cols: i32 = plan.shape1Ptr[i];
      for (let row: i32 = 0; row < m; row += 1) {
        for (let col: i32 = 0; col < cols; col += 1) {
          let acc: f64 = 0.0;
          for (let j: i32 = 0; j < k; j += 1) {
            acc += tape[a + row * k + j] * tape[b + j * cols + col];
          }
          if (op == TF_OP_MATMUL_RELU && acc < 0.0) acc = 0.0;
          tape[dst + row * cols + col] = acc;
        }
      }
    } else if (op == OP_CSR_MATVEC) {
      let csrPtr: usize = planGetCsr(plan, plan.auxPtr[i]);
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
            acc += vp[k] * tape[a + ci[k]];
          }
          tape[dst + row] = acc;
        }
      }
    }
  }

  if ((outPtr as usize) != 0) {
    let os: i32 = plan.outSlot;
    let oz: i32 = plan.outSize;
    for (let e: i32 = 0; e < oz; e += 1) {
      outPtr[e] = tape[os + e];
    }
  }
  return 0;
}

// ---- WGSL Compute Shader Emitter ----

function emitWgslF32(bPtr: usize, val: f64): void {
  if (val != val) {
    stdBufStr(bPtr, "0.0");
    return;
  }
  if (val < 0.0) {
    stdBufByte(bPtr, 45);
    val = -val;
  }
  if (val > 2147483000.0) {
    stdBufStr(bPtr, "2147483000.0");
    return;
  }
  let intPart: i32 = val as i32;
  stdBufI32(bPtr, intPart);
  stdBufByte(bPtr, 46);
  let frac: f64 = val - (intPart as f64);
  for (let i: i32 = 0; i < 6; i += 1) {
    frac = frac * 10.0;
    let d: i32 = frac as i32;
    if (d < 0) d = 0;
    if (d > 9) d = 9;
    stdBufByte(bPtr, 48 + d);
    frac = frac - (d as f64);
  }
}

function copyBufToOut(bPtr: usize, outBuf: usize, outCap: i32, addNul: bool): i32 {
  let b: StdBuf = (bPtr as StdBuf);
  let len: i32 = b.len;
  if (outBuf != 0 && outCap > 0) {
    let n: i32 = len if len < outCap else outCap;
    for (let i: i32 = 0; i < n; i += 1) {
      store<u8>(outBuf + (i as usize), b.data[i]);
    }
    if (addNul && n < outCap) {
      store<u8>(outBuf + (n as usize), 0);
    }
  }
  return len;
}

export function tfEmitWgsl(planPtr: usize, outBuf: usize, outCap: i32): i32 {
  if (planPtr == 0) return -1;
  let plan: TransformPlan = (planPtr as TransformPlan);
  let n: i32 = plan.instCount;
  if (n <= 0) return -1;

  stdArenaInit(32);
  let mark: usize = stdArenaMark();
  let b: StdBuf = stdBufNew(2048);

  let hasCsr: bool = plan.csrCount > 0;
  let slots: i32 = plan.scratchSlots if plan.scratchSlots > 0 else 1;
  let inStride: i32 = plan.inputCount if plan.inputCount > 0 else 1;
  let outStride: i32 = plan.outSize if plan.outSize > 0 else 1;

  stdBufStr(b, "@group(0) @binding(0) var<storage, read_write> inputs : array<f32>;\n");
  stdBufStr(b, "@group(0) @binding(1) var<storage, read_write> outputs : array<f32>;\n");
  if (hasCsr) {
    stdBufStr(b, "@group(0) @binding(2) var<storage, read_write> csr_row_ptr : array<i32>;\n");
    stdBufStr(b, "@group(0) @binding(3) var<storage, read_write> csr_col_idx : array<i32>;\n");
    stdBufStr(b, "@group(0) @binding(4) var<storage, read_write> csr_vals : array<f32>;\n");
  }
  stdBufStr(b, "\n@compute @workgroup_size(64)\n");
  stdBufStr(b, "fn main(@builtin(global_invocation_id) gid : vec3<u32>) {\n");
  stdBufStr(b, "  var scratch : array<f32, ");
  stdBufI32(b, slots);
  stdBufStr(b, ">;\n");
  stdBufStr(b, "  let in_base : u32 = gid.x * ");
  stdBufI32(b, inStride);
  stdBufStr(b, "u;\n");
  stdBufStr(b, "  let out_base : u32 = gid.x * ");
  stdBufI32(b, outStride);
  stdBufStr(b, "u;\n");

  let csrRpOff: i32 = 0;
  let csrNnzOff: i32 = 0;

  for (let i: i32 = 0; i < n; i += 1) {
    let op: i32 = plan.opPtr[i];
    let dst: i32 = plan.dstPtr[i];
    let sa: i32 = plan.s0Ptr[i];
    let sb: i32 = plan.s1Ptr[i];
    let sc: i32 = plan.s2Ptr[i];
    let sz: i32 = plan.shape0Ptr[i] * plan.shape1Ptr[i];
    if (sz < 1) sz = 1;

    if (op == OP_CONST) {
      stdBufStr(b, "  scratch[");
      stdBufI32(b, dst);
      stdBufStr(b, "] = ");
      emitWgslF32(b, plan.constPtr[i]);
      stdBufStr(b, ";\n");
    } else if (op == OP_INPUT || op == OP_VAR) {
      if (sz == 1) {
        stdBufStr(b, "  scratch[");
        stdBufI32(b, dst);
        stdBufStr(b, "] = inputs[in_base + ");
        stdBufI32(b, sa);
        stdBufStr(b, "u];\n");
      } else {
        stdBufStr(b, "  for (var e_");
        stdBufI32(b, i);
        stdBufStr(b, " : u32 = 0u; e_");
        stdBufI32(b, i);
        stdBufStr(b, " < ");
        stdBufI32(b, sz);
        stdBufStr(b, "u; e_");
        stdBufI32(b, i);
        stdBufStr(b, " = e_");
        stdBufI32(b, i);
        stdBufStr(b, " + 1u) {\n");
        stdBufStr(b, "    scratch[");
        stdBufI32(b, dst);
        stdBufStr(b, "u + e_");
        stdBufI32(b, i);
        stdBufStr(b, "] = inputs[in_base + ");
        stdBufI32(b, sa);
        stdBufStr(b, "u + e_");
        stdBufI32(b, i);
        stdBufStr(b, "];\n  }\n");
      }
    } else if (op == OP_DER) {
      stdBufStr(b, "  scratch[");
      stdBufI32(b, dst);
      stdBufStr(b, "] = 0.0;\n");
    } else if (op == TF_OP_FMA) {
      stdBufStr(b, "  scratch[");
      stdBufI32(b, dst);
      stdBufStr(b, "] = scratch[");
      stdBufI32(b, sa);
      stdBufStr(b, "] * scratch[");
      stdBufI32(b, sb);
      stdBufStr(b, "] + scratch[");
      stdBufI32(b, sc);
      stdBufStr(b, "];\n");
    } else if (op == TF_OP_FNMA) {
      stdBufStr(b, "  scratch[");
      stdBufI32(b, dst);
      stdBufStr(b, "] = scratch[");
      stdBufI32(b, sc);
      stdBufStr(b, "] - scratch[");
      stdBufI32(b, sa);
      stdBufStr(b, "] * scratch[");
      stdBufI32(b, sb);
      stdBufStr(b, "];\n");
    } else if (op == TF_OP_FMS) {
      stdBufStr(b, "  scratch[");
      stdBufI32(b, dst);
      stdBufStr(b, "] = scratch[");
      stdBufI32(b, sa);
      stdBufStr(b, "] * scratch[");
      stdBufI32(b, sb);
      stdBufStr(b, "] - scratch[");
      stdBufI32(b, sc);
      stdBufStr(b, "];\n");
    } else if (op == OP_ADD || op == OP_SUB || op == OP_EQ || op == OP_MUL || op == OP_DIV || op == OP_SOLVE) {
      let lhsSlot: i32 = sb if op == OP_SOLVE else sa;
      let rhsSlot: i32 = sa if op == OP_SOLVE else sb;
      let opCh: ptr<u8> = " + ";
      if (op == OP_SUB || op == OP_EQ) opCh = " - ";
      else if (op == OP_MUL) opCh = " * ";
      else if (op == OP_DIV || op == OP_SOLVE) opCh = " / ";
      if (sz == 1) {
        stdBufStr(b, "  scratch[");
        stdBufI32(b, dst);
        stdBufStr(b, "] = scratch[");
        stdBufI32(b, lhsSlot);
        stdBufStr(b, "]");
        stdBufStr(b, opCh);
        stdBufStr(b, "scratch[");
        stdBufI32(b, rhsSlot);
        stdBufStr(b, "];\n");
      } else {
        stdBufStr(b, "  for (var e_");
        stdBufI32(b, i);
        stdBufStr(b, " : u32 = 0u; e_");
        stdBufI32(b, i);
        stdBufStr(b, " < ");
        stdBufI32(b, sz);
        stdBufStr(b, "u; e_");
        stdBufI32(b, i);
        stdBufStr(b, " = e_");
        stdBufI32(b, i);
        stdBufStr(b, " + 1u) {\n    scratch[");
        stdBufI32(b, dst);
        stdBufStr(b, "u + e_");
        stdBufI32(b, i);
        stdBufStr(b, "] = scratch[");
        stdBufI32(b, lhsSlot);
        stdBufStr(b, "u + e_");
        stdBufI32(b, i);
        stdBufStr(b, "]");
        stdBufStr(b, opCh);
        stdBufStr(b, "scratch[");
        stdBufI32(b, rhsSlot);
        stdBufStr(b, "u + e_");
        stdBufI32(b, i);
        stdBufStr(b, "];\n  }\n");
      }
    } else if (
      op == OP_NEG || op == OP_SIN || op == OP_COS || op == OP_EXP ||
      op == OP_LOG || op == OP_SQRT || op == OP_TANH || op == OP_SIGMOID || op == OP_RELU || op == OP_GELU
    ) {
      let fnPrefix: ptr<u8> = "-";
      let fnSuffix: ptr<u8> = "";
      if (op == OP_SIN) { fnPrefix = "sin("; fnSuffix = ")"; }
      else if (op == OP_COS) { fnPrefix = "cos("; fnSuffix = ")"; }
      else if (op == OP_EXP) { fnPrefix = "exp("; fnSuffix = ")"; }
      else if (op == OP_LOG) { fnPrefix = "log("; fnSuffix = ")"; }
      else if (op == OP_SQRT) { fnPrefix = "sqrt("; fnSuffix = ")"; }
      else if (op == OP_TANH) { fnPrefix = "tanh("; fnSuffix = ")"; }
      else if (op == OP_SIGMOID) { fnPrefix = "(1.0 / (1.0 + exp(-("; fnSuffix = "))))"; }
      else if (op == OP_RELU) { fnPrefix = "max(0.0, "; fnSuffix = ")"; }
      else if (op == OP_GELU) { fnPrefix = "(0.5 * ("; fnSuffix = ") * (1.0 + tanh(0.79788456 * (scratch[0] + 0.044715 * scratch[0] * scratch[0] * scratch[0]))))"; }
      if (sz == 1) {
        stdBufStr(b, "  scratch[");
        stdBufI32(b, dst);
        stdBufStr(b, "] = ");
        stdBufStr(b, fnPrefix);
        stdBufStr(b, "scratch[");
        stdBufI32(b, sa);
        stdBufStr(b, "]");
        stdBufStr(b, fnSuffix);
        stdBufStr(b, ";\n");
      } else {
        stdBufStr(b, "  for (var e_");
        stdBufI32(b, i);
        stdBufStr(b, " : u32 = 0u; e_");
        stdBufI32(b, i);
        stdBufStr(b, " < ");
        stdBufI32(b, sz);
        stdBufStr(b, "u; e_");
        stdBufI32(b, i);
        stdBufStr(b, " = e_");
        stdBufI32(b, i);
        stdBufStr(b, " + 1u) {\n    scratch[");
        stdBufI32(b, dst);
        stdBufStr(b, "u + e_");
        stdBufI32(b, i);
        stdBufStr(b, "] = ");
        stdBufStr(b, fnPrefix);
        stdBufStr(b, "scratch[");
        stdBufI32(b, sa);
        stdBufStr(b, "u + e_");
        stdBufI32(b, i);
        stdBufStr(b, "]");
        stdBufStr(b, fnSuffix);
        stdBufStr(b, ";\n  }\n");
      }
    } else if (op == OP_SUM) {
      let lsz: i32 = plan.auxPtr[i];
      stdBufStr(b, "  var acc_");
      stdBufI32(b, i);
      stdBufStr(b, " : f32 = 0.0;\n");
      stdBufStr(b, "  for (var e_");
      stdBufI32(b, i);
      stdBufStr(b, " : u32 = 0u; e_");
      stdBufI32(b, i);
      stdBufStr(b, " < ");
      stdBufI32(b, lsz);
      stdBufStr(b, "u; e_");
      stdBufI32(b, i);
      stdBufStr(b, " = e_");
      stdBufI32(b, i);
      stdBufStr(b, " + 1u) {\n    acc_");
      stdBufI32(b, i);
      stdBufStr(b, " = acc_");
      stdBufI32(b, i);
      stdBufStr(b, " + scratch[");
      stdBufI32(b, sa);
      stdBufStr(b, "u + e_");
      stdBufI32(b, i);
      stdBufStr(b, "];\n  }\n");
      stdBufStr(b, "  scratch[");
      stdBufI32(b, dst);
      stdBufStr(b, "] = acc_");
      stdBufI32(b, i);
      stdBufStr(b, ";\n");
    } else if (op == OP_REDUCE_MAX) {
      let lsz: i32 = plan.auxPtr[i] if plan.auxPtr[i] > 0 else 1;
      stdBufStr(b, "  var mx_");
      stdBufI32(b, i);
      stdBufStr(b, " : f32 = scratch[");
      stdBufI32(b, sa);
      stdBufStr(b, "];\n  for (var e_");
      stdBufI32(b, i);
      stdBufStr(b, " : u32 = 1u; e_");
      stdBufI32(b, i);
      stdBufStr(b, " < ");
      stdBufI32(b, lsz);
      stdBufStr(b, "u; e_");
      stdBufI32(b, i);
      stdBufStr(b, " = e_");
      stdBufI32(b, i);
      stdBufStr(b, " + 1u) { mx_");
      stdBufI32(b, i);
      stdBufStr(b, " = max(mx_");
      stdBufI32(b, i);
      stdBufStr(b, ", scratch[");
      stdBufI32(b, sa);
      stdBufStr(b, "u + e_");
      stdBufI32(b, i);
      stdBufStr(b, "]); }\n  scratch[");
      stdBufI32(b, dst);
      stdBufStr(b, "] = mx_");
      stdBufI32(b, i);
      stdBufStr(b, ";\n");
    } else if (op == OP_WHERE) {
      stdBufStr(b, "  for (var e_");
      stdBufI32(b, i);
      stdBufStr(b, " : u32 = 0u; e_");
      stdBufI32(b, i);
      stdBufStr(b, " < ");
      stdBufI32(b, sz);
      stdBufStr(b, "u; e_");
      stdBufI32(b, i);
      stdBufStr(b, " = e_");
      stdBufI32(b, i);
      stdBufStr(b, " + 1u) { scratch[");
      stdBufI32(b, dst);
      stdBufStr(b, "u + e_");
      stdBufI32(b, i);
      stdBufStr(b, "] = select(scratch[");
      stdBufI32(b, sb);
      stdBufStr(b, "u + e_");
      stdBufI32(b, i);
      stdBufStr(b, "], scratch[");
      stdBufI32(b, sa);
      stdBufStr(b, "u + e_");
      stdBufI32(b, i);
      stdBufStr(b, "], scratch[");
      stdBufI32(b, sc);
      stdBufStr(b, "u + e_");
      stdBufI32(b, i);
      stdBufStr(b, "] > 0.0); }\n");
    } else if (op == OP_SOFTMAX) {
      let rows: i32 = plan.shape0Ptr[i];
      let cols: i32 = plan.shape1Ptr[i];
      stdBufStr(b, "  for (var r_"); stdBufI32(b, i); stdBufStr(b, " : u32 = 0u; r_"); stdBufI32(b, i); stdBufStr(b, " < "); stdBufI32(b, rows); stdBufStr(b, "u; r_"); stdBufI32(b, i); stdBufStr(b, " = r_"); stdBufI32(b, i); stdBufStr(b, " + 1u) {\n");
      stdBufStr(b, "    let off = r_"); stdBufI32(b, i); stdBufStr(b, " * "); stdBufI32(b, cols); stdBufStr(b, "u;\n");
      stdBufStr(b, "    var mx : f32 = scratch["); stdBufI32(b, sa); stdBufStr(b, "u + off];\n");
      stdBufStr(b, "    for (var c : u32 = 1u; c < "); stdBufI32(b, cols); stdBufStr(b, "u; c = c + 1u) { mx = max(mx, scratch["); stdBufI32(b, sa); stdBufStr(b, "u + off + c]); }\n");
      stdBufStr(b, "    var se : f32 = 0.0;\n");
      stdBufStr(b, "    for (var c : u32 = 0u; c < "); stdBufI32(b, cols); stdBufStr(b, "u; c = c + 1u) { let ev = exp(scratch["); stdBufI32(b, sa); stdBufStr(b, "u + off + c] - mx); scratch["); stdBufI32(b, dst); stdBufStr(b, "u + off + c] = ev; se = se + ev; }\n");
      stdBufStr(b, "    for (var c : u32 = 0u; c < "); stdBufI32(b, cols); stdBufStr(b, "u; c = c + 1u) { scratch["); stdBufI32(b, dst); stdBufStr(b, "u + off + c] = scratch["); stdBufI32(b, dst); stdBufStr(b, "u + off + c] / se; }\n  }\n");
    } else if (op == OP_LAYERNORM) {
      let rows: i32 = plan.shape0Ptr[i];
      let cols: i32 = plan.shape1Ptr[i];
      stdBufStr(b, "  for (var r_"); stdBufI32(b, i); stdBufStr(b, " : u32 = 0u; r_"); stdBufI32(b, i); stdBufStr(b, " < "); stdBufI32(b, rows); stdBufStr(b, "u; r_"); stdBufI32(b, i); stdBufStr(b, " = r_"); stdBufI32(b, i); stdBufStr(b, " + 1u) {\n");
      stdBufStr(b, "    let off = r_"); stdBufI32(b, i); stdBufStr(b, " * "); stdBufI32(b, cols); stdBufStr(b, "u;\n");
      stdBufStr(b, "    var mn : f32 = 0.0; for (var c : u32 = 0u; c < "); stdBufI32(b, cols); stdBufStr(b, "u; c = c + 1u) { mn = mn + scratch["); stdBufI32(b, sa); stdBufStr(b, "u + off + c]; } mn = mn / "); emitWgslF32(b, cols as f64); stdBufStr(b, ";\n");
      stdBufStr(b, "    var vr : f32 = 0.0; for (var c : u32 = 0u; c < "); stdBufI32(b, cols); stdBufStr(b, "u; c = c + 1u) { let d = scratch["); stdBufI32(b, sa); stdBufStr(b, "u + off + c] - mn; vr = vr + d * d; }\n");
      stdBufStr(b, "    let istd = inverseSqrt(vr / "); emitWgslF32(b, cols as f64); stdBufStr(b, " + 0.00001);\n");
      stdBufStr(b, "    for (var c : u32 = 0u; c < "); stdBufI32(b, cols); stdBufStr(b, "u; c = c + 1u) { scratch["); stdBufI32(b, dst); stdBufStr(b, "u + off + c] = (scratch["); stdBufI32(b, sa); stdBufStr(b, "u + off + c] - mn) * istd; }\n  }\n");
    } else if (op == OP_CONV2D) {
      let outH: i32 = plan.shape0Ptr[i];
      let outW: i32 = plan.shape1Ptr[i];
      let kH: i32 = (plan.auxPtr[i] >> 8) & 255;
      let kW: i32 = plan.auxPtr[i] & 255;
      let inW: i32 = plan.s2Ptr[i];
      stdBufStr(b, "  for (var oh_"); stdBufI32(b, i); stdBufStr(b, " : u32 = 0u; oh_"); stdBufI32(b, i); stdBufStr(b, " < "); stdBufI32(b, outH); stdBufStr(b, "u; oh_"); stdBufI32(b, i); stdBufStr(b, " = oh_"); stdBufI32(b, i); stdBufStr(b, " + 1u) {\n");
      stdBufStr(b, "    for (var ow_"); stdBufI32(b, i); stdBufStr(b, " : u32 = 0u; ow_"); stdBufI32(b, i); stdBufStr(b, " < "); stdBufI32(b, outW); stdBufStr(b, "u; ow_"); stdBufI32(b, i); stdBufStr(b, " = ow_"); stdBufI32(b, i); stdBufStr(b, " + 1u) {\n");
      stdBufStr(b, "      var acc : f32 = 0.0;\n");
      stdBufStr(b, "      for (var kh : u32 = 0u; kh < "); stdBufI32(b, kH); stdBufStr(b, "u; kh = kh + 1u) { for (var kw : u32 = 0u; kw < "); stdBufI32(b, kW); stdBufStr(b, "u; kw = kw + 1u) {\n");
      stdBufStr(b, "        acc = acc + scratch["); stdBufI32(b, sa); stdBufStr(b, "u + (oh_"); stdBufI32(b, i); stdBufStr(b, " + kh) * "); stdBufI32(b, inW); stdBufStr(b, "u + (ow_"); stdBufI32(b, i); stdBufStr(b, " + kw)] * scratch["); stdBufI32(b, sb); stdBufStr(b, "u + kh * "); stdBufI32(b, kW); stdBufStr(b, "u + kw];\n      } }\n");
      stdBufStr(b, "      scratch["); stdBufI32(b, dst); stdBufStr(b, "u + oh_"); stdBufI32(b, i); stdBufStr(b, " * "); stdBufI32(b, outW); stdBufStr(b, "u + ow_"); stdBufI32(b, i); stdBufStr(b, "] = acc;\n    }\n  }\n");
    } else if (op == OP_MATMUL || op == TF_OP_MATMUL_RELU) {
      let m: i32 = plan.shape0Ptr[i];
      let k: i32 = plan.auxPtr[i];
      let cols: i32 = plan.shape1Ptr[i];
      stdBufStr(b, "  for (var r_");
      stdBufI32(b, i);
      stdBufStr(b, " : u32 = 0u; r_");
      stdBufI32(b, i);
      stdBufStr(b, " < ");
      stdBufI32(b, m);
      stdBufStr(b, "u; r_");
      stdBufI32(b, i);
      stdBufStr(b, " = r_");
      stdBufI32(b, i);
      stdBufStr(b, " + 1u) {\n    for (var c_");
      stdBufI32(b, i);
      stdBufStr(b, " : u32 = 0u; c_");
      stdBufI32(b, i);
      stdBufStr(b, " < ");
      stdBufI32(b, cols);
      stdBufStr(b, "u; c_");
      stdBufI32(b, i);
      stdBufStr(b, " = c_");
      stdBufI32(b, i);
      stdBufStr(b, " + 1u) {\n      var acc_");
      stdBufI32(b, i);
      stdBufStr(b, " : f32 = 0.0;\n      for (var j_");
      stdBufI32(b, i);
      stdBufStr(b, " : u32 = 0u; j_");
      stdBufI32(b, i);
      stdBufStr(b, " < ");
      stdBufI32(b, k);
      stdBufStr(b, "u; j_");
      stdBufI32(b, i);
      stdBufStr(b, " = j_");
      stdBufI32(b, i);
      stdBufStr(b, " + 1u) {\n        acc_");
      stdBufI32(b, i);
      stdBufStr(b, " = acc_");
      stdBufI32(b, i);
      stdBufStr(b, " + scratch[");
      stdBufI32(b, sa);
      stdBufStr(b, "u + r_");
      stdBufI32(b, i);
      stdBufStr(b, " * ");
      stdBufI32(b, k);
      stdBufStr(b, "u + j_");
      stdBufI32(b, i);
      stdBufStr(b, "] * scratch[");
      stdBufI32(b, sb);
      stdBufStr(b, "u + j_");
      stdBufI32(b, i);
      stdBufStr(b, " * ");
      stdBufI32(b, cols);
      stdBufStr(b, "u + c_");
      stdBufI32(b, i);
      stdBufStr(b, "];\n      }\n      scratch[");
      stdBufI32(b, dst);
      stdBufStr(b, "u + r_");
      stdBufI32(b, i);
      stdBufStr(b, " * ");
      stdBufI32(b, cols);
      stdBufStr(b, "u + c_");
      stdBufI32(b, i);
      stdBufStr(b, "] = ");
      if (op == TF_OP_MATMUL_RELU) {
        stdBufStr(b, "max(0.0, acc_");
        stdBufI32(b, i);
        stdBufStr(b, ")");
      } else {
        stdBufStr(b, "acc_");
        stdBufI32(b, i);
      }
      stdBufStr(b, ";\n    }\n  }\n");
    } else if (op == OP_CSR_MATVEC) {
      let csrPtr: usize = planGetCsr(plan, plan.auxPtr[i]);
      let rows: i32 = plan.shape0Ptr[i];
      let nnz: i32 = 0;
      if (csrPtr != 0) {
        let cm: CsrMatrix = (csrPtr as CsrMatrix);
        rows = cm.rows;
        nnz = cm.nnz;
      }
      stdBufStr(b, "  for (var r_");
      stdBufI32(b, i);
      stdBufStr(b, " : u32 = 0u; r_");
      stdBufI32(b, i);
      stdBufStr(b, " < ");
      stdBufI32(b, rows);
      stdBufStr(b, "u; r_");
      stdBufI32(b, i);
      stdBufStr(b, " = r_");
      stdBufI32(b, i);
      stdBufStr(b, " + 1u) {\n    var acc_");
      stdBufI32(b, i);
      stdBufStr(b, " : f32 = 0.0;\n    let rs_");
      stdBufI32(b, i);
      stdBufStr(b, " : i32 = csr_row_ptr[");
      stdBufI32(b, csrRpOff);
      stdBufStr(b, "u + r_");
      stdBufI32(b, i);
      stdBufStr(b, "];\n    let re_");
      stdBufI32(b, i);
      stdBufStr(b, " : i32 = csr_row_ptr[");
      stdBufI32(b, csrRpOff + 1);
      stdBufStr(b, "u + r_");
      stdBufI32(b, i);
      stdBufStr(b, "];\n    for (var k_");
      stdBufI32(b, i);
      stdBufStr(b, " : i32 = rs_");
      stdBufI32(b, i);
      stdBufStr(b, "; k_");
      stdBufI32(b, i);
      stdBufStr(b, " < re_");
      stdBufI32(b, i);
      stdBufStr(b, "; k_");
      stdBufI32(b, i);
      stdBufStr(b, " = k_");
      stdBufI32(b, i);
      stdBufStr(b, " + 1) {\n      let col_");
      stdBufI32(b, i);
      stdBufStr(b, " : u32 = u32(csr_col_idx[");
      stdBufI32(b, csrNnzOff);
      stdBufStr(b, " + k_");
      stdBufI32(b, i);
      stdBufStr(b, "]);\n      acc_");
      stdBufI32(b, i);
      stdBufStr(b, " = acc_");
      stdBufI32(b, i);
      stdBufStr(b, " + csr_vals[");
      stdBufI32(b, csrNnzOff);
      stdBufStr(b, " + k_");
      stdBufI32(b, i);
      stdBufStr(b, "] * scratch[");
      stdBufI32(b, sa);
      stdBufStr(b, "u + col_");
      stdBufI32(b, i);
      stdBufStr(b, "];\n    }\n    scratch[");
      stdBufI32(b, dst);
      stdBufStr(b, "u + r_");
      stdBufI32(b, i);
      stdBufStr(b, "] = acc_");
      stdBufI32(b, i);
      stdBufStr(b, ";\n  }\n");
      csrRpOff += rows + 1;
      csrNnzOff += nnz;
    }
  }

  let oz: i32 = plan.outSize if plan.outSize > 0 else 1;
  if (oz == 1) {
    stdBufStr(b, "  outputs[out_base + 0u] = scratch[");
    stdBufI32(b, plan.outSlot);
    stdBufStr(b, "];\n");
  } else {
    stdBufStr(b, "  for (var eo : u32 = 0u; eo < ");
    stdBufI32(b, oz);
    stdBufStr(b, "u; eo = eo + 1u) {\n    outputs[out_base + eo] = scratch[");
    stdBufI32(b, plan.outSlot);
    stdBufStr(b, "u + eo];\n  }\n");
  }
  stdBufStr(b, "}\n");

  let len: i32 = copyBufToOut(b, outBuf, outCap, true);
  stdArenaReset(mark);
  return len;
}

// ---- SPIR-V v1.3 Binary Compute Shader Emitter ----

const SPV_MAGIC: i32 = 0x07230203;
const SPV_VER: i32 = 0x00010300;
const SPV_GEN: i32 = 0x004D5300;

struct TfSpvState {
  hdrBuf: usize;
  typeBuf: usize;
  fnBuf: usize;
  nextId: i32;
  idGlsl450: i32;
  idVoid: i32;
  idBool: i32;
  idI32: i32;
  idU32: i32;
  idF32: i32;
  idVec3U32: i32;
  idPtrInputVec3: i32;
  idPtrInputU32: i32;
  idGlobalInvId: i32;
  idFnVoid: i32;
  idMain: i32;
  idArrF32: i32;
  idStructF32: i32;
  idPtrStorageStructF32: i32;
  idPtrStorageF32: i32;
  idInBufVar: i32;
  idOutBufVar: i32;
  idScratchArr: i32;
  idPtrFuncScratch: i32;
  idPtrFuncF32: i32;
  idScratchVar: i32;
  idPtrFuncI32: i32;
  constIZero: i32;
  constIOne: i32;
  constUZero: i32;
  constFZero: i32;
  constInStride: i32;
  constOutStride: i32;
  constScratchLen: i32;
  scratchF32: usize;
}

function tfSpvId(st: TfSpvState): i32 {
  let id: i32 = st.nextId;
  st.nextId += 1;
  return id;
}

function tfSpvOp1(b: usize, op: i32, a0: i32): void {
  stdBufU32(b, (2 << 16) | op);
  stdBufU32(b, a0);
}

function tfSpvOp2(b: usize, op: i32, a0: i32, a1: i32): void {
  stdBufU32(b, (3 << 16) | op);
  stdBufU32(b, a0);
  stdBufU32(b, a1);
}

function tfSpvOp3(b: usize, op: i32, a0: i32, a1: i32, a2: i32): void {
  stdBufU32(b, (4 << 16) | op);
  stdBufU32(b, a0);
  stdBufU32(b, a1);
  stdBufU32(b, a2);
}

function tfSpvOp4(b: usize, op: i32, a0: i32, a1: i32, a2: i32, a3: i32): void {
  stdBufU32(b, (5 << 16) | op);
  stdBufU32(b, a0);
  stdBufU32(b, a1);
  stdBufU32(b, a2);
  stdBufU32(b, a3);
}

function tfSpvOp5(b: usize, op: i32, a0: i32, a1: i32, a2: i32, a3: i32, a4: i32): void {
  stdBufU32(b, (6 << 16) | op);
  stdBufU32(b, a0);
  stdBufU32(b, a1);
  stdBufU32(b, a2);
  stdBufU32(b, a3);
  stdBufU32(b, a4);
}

function tfSpvOp6(b: usize, op: i32, a0: i32, a1: i32, a2: i32, a3: i32, a4: i32, a5: i32): void {
  stdBufU32(b, (7 << 16) | op);
  stdBufU32(b, a0);
  stdBufU32(b, a1);
  stdBufU32(b, a2);
  stdBufU32(b, a3);
  stdBufU32(b, a4);
  stdBufU32(b, a5);
}

function tfSpvConstU32(st: TfSpvState, val: i32): i32 {
  let cid: i32 = tfSpvId(st);
  tfSpvOp3(st.typeBuf, 43, st.idU32, cid, val); // OpConstant %u32
  return cid;
}

function tfSpvConstF32(st: TfSpvState, val: f64): i32 {
  let cid: i32 = tfSpvId(st);
  store<f32>(st.scratchF32, val as f32);
  let bits: i32 = load<i32>(st.scratchF32);
  tfSpvOp3(st.typeBuf, 43, st.idF32, cid, bits); // OpConstant %f32
  return cid;
}

function tfSpvLoadScratch(st: TfSpvState, idxU32Id: i32): i32 {
  let ptrId: i32 = tfSpvId(st);
  tfSpvOp4(st.fnBuf, 65, st.idPtrFuncF32, ptrId, st.idScratchVar, idxU32Id); // OpAccessChain
  let valId: i32 = tfSpvId(st);
  tfSpvOp3(st.fnBuf, 61, st.idF32, valId, ptrId); // OpLoad
  return valId;
}

function tfSpvStoreScratch(st: TfSpvState, idxU32Id: i32, valId: i32): void {
  let ptrId: i32 = tfSpvId(st);
  tfSpvOp4(st.fnBuf, 65, st.idPtrFuncF32, ptrId, st.idScratchVar, idxU32Id); // OpAccessChain
  tfSpvOp2(st.fnBuf, 62, ptrId, valId); // OpStore
}

export function tfEmitSpirv(planPtr: usize, outBuf: usize, outCap: i32): i32 {
  if (planPtr == 0) return -1;
  let plan: TransformPlan = (planPtr as TransformPlan);
  let n: i32 = plan.instCount;
  if (n <= 0) return -1;

  stdArenaInit(32);
  let mark: usize = stdArenaMark();

  let stPtr: usize = stdAlloc(sizeof(TfSpvState));
  let st: TfSpvState = (stPtr as TfSpvState);
  st.hdrBuf = stdBufNew(1024);
  st.typeBuf = stdBufNew(2048);
  st.fnBuf = stdBufNew(4096);
  st.nextId = 1;
  st.scratchF32 = stdAlloc(4);

  st.idGlsl450 = tfSpvId(st);
  st.idVoid = tfSpvId(st);
  st.idBool = tfSpvId(st);
  st.idI32 = tfSpvId(st);
  st.idU32 = tfSpvId(st);
  st.idF32 = tfSpvId(st);
  st.idVec3U32 = tfSpvId(st);
  st.idPtrInputVec3 = tfSpvId(st);
  st.idPtrInputU32 = tfSpvId(st);
  st.idGlobalInvId = tfSpvId(st);
  st.idFnVoid = tfSpvId(st);
  st.idMain = tfSpvId(st);
  st.idArrF32 = tfSpvId(st);
  st.idStructF32 = tfSpvId(st);
  st.idPtrStorageStructF32 = tfSpvId(st);
  st.idPtrStorageF32 = tfSpvId(st);
  st.idInBufVar = tfSpvId(st);
  st.idOutBufVar = tfSpvId(st);
  st.idScratchArr = tfSpvId(st);
  st.idPtrFuncScratch = tfSpvId(st);
  st.idPtrFuncF32 = tfSpvId(st);
  st.idScratchVar = tfSpvId(st);
  st.idPtrFuncI32 = tfSpvId(st);
  st.constIZero = tfSpvId(st);
  st.constIOne = tfSpvId(st);
  st.constUZero = tfSpvId(st);
  st.constFZero = tfSpvId(st);
  st.constInStride = tfSpvId(st);
  st.constOutStride = tfSpvId(st);
  st.constScratchLen = tfSpvId(st);

  let slots: i32 = plan.scratchSlots if plan.scratchSlots > 0 else 1;
  let inStride: i32 = plan.inputCount if plan.inputCount > 0 else 1;
  let outStride: i32 = plan.outSize if plan.outSize > 0 else 1;

  // 1. SPIR-V Header (5 words)
  stdBufU32(st.hdrBuf, SPV_MAGIC);
  stdBufU32(st.hdrBuf, SPV_VER);
  stdBufU32(st.hdrBuf, SPV_GEN);
  let boundPatchOff: i32 = stdBufLen(st.hdrBuf);
  stdBufU32(st.hdrBuf, 0);
  stdBufU32(st.hdrBuf, 0);

  // 2. Capability, ExtInstImport, MemoryModel
  tfSpvOp1(st.hdrBuf, 17, 1); // OpCapability Shader
  // OpExtInstImport %idGlsl450 "GLSL.std.450" (13 bytes + padding -> 4 words)
  stdBufU32(st.hdrBuf, (6 << 16) | 11);
  stdBufU32(st.hdrBuf, st.idGlsl450);
  stdBufU32(st.hdrBuf, 0x4C534C47); // "GLSL"
  stdBufU32(st.hdrBuf, 0x6474732E); // ".std"
  stdBufU32(st.hdrBuf, 0x3035342E); // ".450"
  stdBufU32(st.hdrBuf, 0x00000000); // "\0\0\0\0"
  tfSpvOp2(st.hdrBuf, 14, 0, 1); // OpMemoryModel Logical GLSL450

  // 3. OpEntryPoint GLCompute %main "main" %gl_GlobalInvocationID
  stdBufU32(st.hdrBuf, (6 << 16) | 15);
  stdBufU32(st.hdrBuf, 5); // GLCompute
  stdBufU32(st.hdrBuf, st.idMain);
  stdBufU32(st.hdrBuf, 0x6E69616D); // "main"
  stdBufU32(st.hdrBuf, 0x00000000); // "\0..."
  stdBufU32(st.hdrBuf, st.idGlobalInvId);

  // 4. OpExecutionMode %main LocalSize 64 1 1
  tfSpvOp5(st.hdrBuf, 16, st.idMain, 17, 64, 1, 1);

  // 5. Decorations
  tfSpvOp3(st.hdrBuf, 71, st.idGlobalInvId, 11, 28); // BuiltIn GlobalInvocationId
  tfSpvOp3(st.hdrBuf, 71, st.idArrF32, 6, 4); // ArrayStride 4
  tfSpvOp2(st.hdrBuf, 71, st.idStructF32, 2); // Block
  tfSpvOp4(st.hdrBuf, 72, st.idStructF32, 0, 35, 0); // Offset 0
  tfSpvOp3(st.hdrBuf, 71, st.idInBufVar, 34, 0); // DescriptorSet 0
  tfSpvOp3(st.hdrBuf, 71, st.idInBufVar, 33, 0); // Binding 0
  tfSpvOp3(st.hdrBuf, 71, st.idOutBufVar, 34, 0); // DescriptorSet 0
  tfSpvOp3(st.hdrBuf, 71, st.idOutBufVar, 33, 1); // Binding 1

  // 6. Types, Constants, Global Variables
  tfSpvOp1(st.typeBuf, 19, st.idVoid); // OpTypeVoid
  tfSpvOp1(st.typeBuf, 20, st.idBool); // OpTypeBool
  tfSpvOp3(st.typeBuf, 21, st.idI32, 32, 1); // OpTypeInt 32 1
  tfSpvOp3(st.typeBuf, 21, st.idU32, 32, 0); // OpTypeInt 32 0
  tfSpvOp2(st.typeBuf, 22, st.idF32, 32); // OpTypeFloat 32
  tfSpvOp3(st.typeBuf, 23, st.idVec3U32, st.idU32, 3); // OpTypeVector u32 3
  tfSpvOp3(st.typeBuf, 32, st.idPtrInputVec3, 1, st.idVec3U32); // Input ptr vec3<u32>
  tfSpvOp3(st.typeBuf, 32, st.idPtrInputU32, 1, st.idU32); // Input ptr u32
  tfSpvOp2(st.typeBuf, 33, st.idFnVoid, st.idVoid); // OpTypeFunction void()
  tfSpvOp2(st.typeBuf, 29, st.idArrF32, st.idF32); // OpTypeRuntimeArray f32
  tfSpvOp2(st.typeBuf, 30, st.idStructF32, st.idArrF32); // OpTypeStruct { []f32 }
  tfSpvOp3(st.typeBuf, 32, st.idPtrStorageStructF32, 12, st.idStructF32); // StorageBuffer ptr Struct
  tfSpvOp3(st.typeBuf, 32, st.idPtrStorageF32, 12, st.idF32); // StorageBuffer ptr f32
  tfSpvOp3(st.typeBuf, 43, st.idI32, st.constIZero, 0);
  tfSpvOp3(st.typeBuf, 43, st.idI32, st.constIOne, 1);
  tfSpvOp3(st.typeBuf, 43, st.idU32, st.constUZero, 0);
  tfSpvOp3(st.typeBuf, 43, st.idF32, st.constFZero, 0);
  tfSpvOp3(st.typeBuf, 43, st.idU32, st.constInStride, inStride);
  tfSpvOp3(st.typeBuf, 43, st.idU32, st.constOutStride, outStride);
  tfSpvOp3(st.typeBuf, 43, st.idU32, st.constScratchLen, slots);
  tfSpvOp3(st.typeBuf, 28, st.idScratchArr, st.idF32, st.constScratchLen); // OpTypeArray
  tfSpvOp3(st.typeBuf, 32, st.idPtrFuncScratch, 7, st.idScratchArr); // Function ptr scratch array
  tfSpvOp3(st.typeBuf, 32, st.idPtrFuncF32, 7, st.idF32); // Function ptr f32
  tfSpvOp3(st.typeBuf, 32, st.idPtrFuncI32, 7, st.idI32); // Function ptr i32
  tfSpvOp3(st.typeBuf, 59, st.idPtrInputVec3, st.idGlobalInvId, 1); // GlobalInvocationID
  tfSpvOp3(st.typeBuf, 59, st.idPtrStorageStructF32, st.idInBufVar, 12); // inputs
  tfSpvOp3(st.typeBuf, 59, st.idPtrStorageStructF32, st.idOutBufVar, 12); // outputs

  // 7. Function %main
  tfSpvOp4(st.fnBuf, 54, st.idVoid, st.idMain, 0, st.idFnVoid); // OpFunction
  tfSpvOp1(st.fnBuf, 248, tfSpvId(st)); // OpLabel entry
  tfSpvOp3(st.fnBuf, 59, st.idPtrFuncScratch, st.idScratchVar, 7); // local scratch array

  let gidPtrId: i32 = tfSpvId(st);
  tfSpvOp4(st.fnBuf, 65, st.idPtrInputU32, gidPtrId, st.idGlobalInvId, st.constUZero);
  let gidXId: i32 = tfSpvId(st);
  tfSpvOp3(st.fnBuf, 61, st.idU32, gidXId, gidPtrId);
  let inBaseId: i32 = tfSpvId(st);
  tfSpvOp4(st.fnBuf, 132, st.idU32, inBaseId, gidXId, st.constInStride); // OpIMul
  let outBaseId: i32 = tfSpvId(st);
  tfSpvOp4(st.fnBuf, 132, st.idU32, outBaseId, gidXId, st.constOutStride);

  for (let i: i32 = 0; i < n; i += 1) {
    let op: i32 = plan.opPtr[i];
    let dst: i32 = plan.dstPtr[i];
    let sa: i32 = plan.s0Ptr[i];
    let sb: i32 = plan.s1Ptr[i];
    let sc: i32 = plan.s2Ptr[i];
    let sz: i32 = plan.shape0Ptr[i] * plan.shape1Ptr[i];
    if (sz < 1) sz = 1;

    if (op == OP_CONST) {
      let cValId: i32 = tfSpvConstF32(st, plan.constPtr[i]);
      let dIdxId: i32 = tfSpvConstU32(st, dst);
      tfSpvStoreScratch(st, dIdxId, cValId);
    } else if (op == OP_INPUT || op == OP_VAR) {
      let limit: i32 = sz if sz < 64 else 64;
      for (let e: i32 = 0; e < limit; e += 1) {
        let inOffC: i32 = tfSpvConstU32(st, sa + e);
        let elemIdx: i32 = tfSpvId(st);
        tfSpvOp4(st.fnBuf, 128, st.idU32, elemIdx, inBaseId, inOffC); // OpIAdd
        let inPtrId: i32 = tfSpvId(st);
        tfSpvOp5(st.fnBuf, 65, st.idPtrStorageF32, inPtrId, st.idInBufVar, st.constIZero, elemIdx);
        let loadedId: i32 = tfSpvId(st);
        tfSpvOp3(st.fnBuf, 61, st.idF32, loadedId, inPtrId);
        tfSpvStoreScratch(st, tfSpvConstU32(st, dst + e), loadedId);
      }
    } else if (op == OP_DER) {
      tfSpvStoreScratch(st, tfSpvConstU32(st, dst), st.constFZero);
    } else if (op == TF_OP_FMA || op == TF_OP_FNMA || op == TF_OP_FMS) {
      let va: i32 = tfSpvLoadScratch(st, tfSpvConstU32(st, sa));
      let vb: i32 = tfSpvLoadScratch(st, tfSpvConstU32(st, sb));
      let vc: i32 = tfSpvLoadScratch(st, tfSpvConstU32(st, sc));
      let prodId: i32 = tfSpvId(st);
      tfSpvOp4(st.fnBuf, 133, st.idF32, prodId, va, vb); // OpFMul
      let resId: i32 = tfSpvId(st);
      if (op == TF_OP_FMA) tfSpvOp4(st.fnBuf, 129, st.idF32, resId, prodId, vc); // OpFAdd
      else if (op == TF_OP_FNMA) tfSpvOp4(st.fnBuf, 131, st.idF32, resId, vc, prodId); // OpFSub
      else tfSpvOp4(st.fnBuf, 131, st.idF32, resId, prodId, vc);
      tfSpvStoreScratch(st, tfSpvConstU32(st, dst), resId);
    } else if (op == OP_ADD || op == OP_SUB || op == OP_EQ || op == OP_MUL || op == OP_DIV || op == OP_SOLVE) {
      let lhsSlot: i32 = sb if op == OP_SOLVE else sa;
      let rhsSlot: i32 = sa if op == OP_SOLVE else sb;
      let spvBinOp: i32 = 129; // OpFAdd
      if (op == OP_SUB || op == OP_EQ) spvBinOp = 131; // OpFSub
      else if (op == OP_MUL) spvBinOp = 133; // OpFMul
      else if (op == OP_DIV || op == OP_SOLVE) spvBinOp = 136; // OpFDiv
      let limit: i32 = sz if sz < 64 else 64;
      for (let e: i32 = 0; e < limit; e += 1) {
        let va: i32 = tfSpvLoadScratch(st, tfSpvConstU32(st, lhsSlot + e));
        let vb: i32 = tfSpvLoadScratch(st, tfSpvConstU32(st, rhsSlot + e));
        let resId: i32 = tfSpvId(st);
        tfSpvOp4(st.fnBuf, spvBinOp, st.idF32, resId, va, vb);
        tfSpvStoreScratch(st, tfSpvConstU32(st, dst + e), resId);
      }
    } else if (
      op == OP_NEG || op == OP_SIN || op == OP_COS || op == OP_EXP ||
      op == OP_LOG || op == OP_SQRT || op == OP_TANH || op == OP_SIGMOID || op == OP_RELU || op == OP_GELU
    ) {
      let limit: i32 = sz if sz < 64 else 64;
      for (let e: i32 = 0; e < limit; e += 1) {
        let va: i32 = tfSpvLoadScratch(st, tfSpvConstU32(st, sa + e));
        let resId: i32 = tfSpvId(st);
        if (op == OP_NEG) {
          tfSpvOp3(st.fnBuf, 127, st.idF32, resId, va); // OpFNegate
        } else if (op == OP_RELU) {
          tfSpvOp6(st.fnBuf, 12, st.idF32, resId, st.idGlsl450, 40, va, st.constFZero); // FMax(x, 0)
        } else if (op == OP_SIGMOID) {
          let negId: i32 = tfSpvId(st);
          tfSpvOp3(st.fnBuf, 127, st.idF32, negId, va);
          let expId: i32 = tfSpvId(st);
          tfSpvOp5(st.fnBuf, 12, st.idF32, expId, st.idGlsl450, 27, negId);
          let oneId: i32 = tfSpvConstF32(st, 1.0);
          let denId: i32 = tfSpvId(st);
          tfSpvOp4(st.fnBuf, 129, st.idF32, denId, oneId, expId);
          tfSpvOp4(st.fnBuf, 136, st.idF32, resId, oneId, denId);
        } else if (op == OP_GELU) {
          let x2Id: i32 = tfSpvId(st);
          tfSpvOp4(st.fnBuf, 133, st.idF32, x2Id, va, va);
          let x3Id: i32 = tfSpvId(st);
          tfSpvOp4(st.fnBuf, 133, st.idF32, x3Id, x2Id, va);
          let c1Id: i32 = tfSpvConstF32(st, 0.044715);
          let t1Id: i32 = tfSpvId(st);
          tfSpvOp4(st.fnBuf, 133, st.idF32, t1Id, c1Id, x3Id);
          let innerId: i32 = tfSpvId(st);
          tfSpvOp4(st.fnBuf, 129, st.idF32, innerId, va, t1Id);
          let c2Id: i32 = tfSpvConstF32(st, 0.79788456);
          let argId: i32 = tfSpvId(st);
          tfSpvOp4(st.fnBuf, 133, st.idF32, argId, c2Id, innerId);
          let thId: i32 = tfSpvId(st);
          tfSpvOp5(st.fnBuf, 12, st.idF32, thId, st.idGlsl450, 21, argId);
          let oneId: i32 = tfSpvConstF32(st, 1.0);
          let sumId: i32 = tfSpvId(st);
          tfSpvOp4(st.fnBuf, 129, st.idF32, sumId, oneId, thId);
          let halfId: i32 = tfSpvConstF32(st, 0.5);
          let hxId: i32 = tfSpvId(st);
          tfSpvOp4(st.fnBuf, 133, st.idF32, hxId, halfId, va);
          tfSpvOp4(st.fnBuf, 133, st.idF32, resId, hxId, sumId);
        } else {
          let extInst: i32 = 27;
          if (op == OP_SIN) extInst = 13;
          else if (op == OP_COS) extInst = 14;
          else if (op == OP_TANH) extInst = 21;
          else if (op == OP_LOG) extInst = 28;
          else if (op == OP_SQRT) extInst = 31;
          tfSpvOp5(st.fnBuf, 12, st.idF32, resId, st.idGlsl450, extInst, va); // OpExtInst
        }
        tfSpvStoreScratch(st, tfSpvConstU32(st, dst + e), resId);
      }
    } else if (op == OP_SUM) {
      let lsz: i32 = plan.auxPtr[i];
      let limit: i32 = lsz if lsz < 64 else 64;
      let accId: i32 = st.constFZero;
      for (let e: i32 = 0; e < limit; e += 1) {
        let v: i32 = tfSpvLoadScratch(st, tfSpvConstU32(st, sa + e));
        let nxtId: i32 = tfSpvId(st);
        tfSpvOp4(st.fnBuf, 129, st.idF32, nxtId, accId, v);
        accId = nxtId;
      }
      tfSpvStoreScratch(st, tfSpvConstU32(st, dst), accId);
    } else if (op == OP_MATMUL || op == TF_OP_MATMUL_RELU) {
      let m: i32 = plan.shape0Ptr[i];
      let k: i32 = plan.auxPtr[i];
      let cols: i32 = plan.shape1Ptr[i];
      for (let r: i32 = 0; r < m && r < 16; r += 1) {
        for (let c: i32 = 0; c < cols && c < 16; c += 1) {
          let accId: i32 = st.constFZero;
          for (let j: i32 = 0; j < k && j < 16; j += 1) {
            let va: i32 = tfSpvLoadScratch(st, tfSpvConstU32(st, sa + r * k + j));
            let vb: i32 = tfSpvLoadScratch(st, tfSpvConstU32(st, sb + j * cols + c));
            let prod: i32 = tfSpvId(st);
            tfSpvOp4(st.fnBuf, 133, st.idF32, prod, va, vb);
            let sumId: i32 = tfSpvId(st);
            tfSpvOp4(st.fnBuf, 129, st.idF32, sumId, accId, prod);
            accId = sumId;
          }
          tfSpvStoreScratch(st, tfSpvConstU32(st, dst + r * cols + c), accId);
        }
      }
    } else if (op == OP_CSR_MATVEC) {
      let csrPtr: usize = planGetCsr(plan, plan.auxPtr[i]);
      if (csrPtr != 0) {
        let cm: CsrMatrix = (csrPtr as CsrMatrix);
        let rp: ptr<i32> = cm.rowPtr as ptr<i32>;
        let ci: ptr<i32> = cm.colIdx as ptr<i32>;
        let vp: ptr<f64> = cm.valsPtr as ptr<f64>;
        for (let r: i32 = 0; r < cm.rows && r < 64; r += 1) {
          let accId: i32 = st.constFZero;
          let rs: i32 = rp[r];
          let re: i32 = rp[r + 1];
          for (let k: i32 = rs; k < re; k += 1) {
            let wId: i32 = tfSpvConstF32(st, vp[k]);
            let xId: i32 = tfSpvLoadScratch(st, tfSpvConstU32(st, sa + ci[k]));
            let prod: i32 = tfSpvId(st);
            tfSpvOp4(st.fnBuf, 133, st.idF32, prod, wId, xId);
            let sumId: i32 = tfSpvId(st);
            tfSpvOp4(st.fnBuf, 129, st.idF32, sumId, accId, prod);
            accId = sumId;
          }
          tfSpvStoreScratch(st, tfSpvConstU32(st, dst + r), accId);
        }
      }
    }
  }

  let oz: i32 = plan.outSize if plan.outSize > 0 else 1;
  let oLimit: i32 = oz if oz < 64 else 64;
  for (let e: i32 = 0; e < oLimit; e += 1) {
    let valId: i32 = tfSpvLoadScratch(st, tfSpvConstU32(st, plan.outSlot + e));
    let offC: i32 = tfSpvConstU32(st, e);
    let outIdx: i32 = tfSpvId(st);
    tfSpvOp4(st.fnBuf, 128, st.idU32, outIdx, outBaseId, offC);
    let outPtrId: i32 = tfSpvId(st);
    tfSpvOp5(st.fnBuf, 65, st.idPtrStorageF32, outPtrId, st.idOutBufVar, st.constIZero, outIdx);
    tfSpvOp2(st.fnBuf, 62, outPtrId, valId); // OpStore
  }

  stdBufU32(st.fnBuf, (1 << 16) | 253); // OpReturn
  stdBufU32(st.fnBuf, (1 << 16) | 56); // OpFunctionEnd

  stdBufPatch32(st.hdrBuf, boundPatchOff, st.nextId);

  let finalBuf: StdBuf = stdBufNew(4096);
  let hb: StdBuf = (st.hdrBuf as StdBuf);
  let tb: StdBuf = (st.typeBuf as StdBuf);
  let fb: StdBuf = (st.fnBuf as StdBuf);
  for (let i: i32 = 0; i < hb.len; i += 1) stdBufByte(finalBuf, hb.data[i] as i32);
  for (let i: i32 = 0; i < tb.len; i += 1) stdBufByte(finalBuf, tb.data[i] as i32);
  for (let i: i32 = 0; i < fb.len; i += 1) stdBufByte(finalBuf, fb.data[i] as i32);

  let len: i32 = copyBufToOut(finalBuf, outBuf, outCap, false);
  stdArenaReset(mark);
  return len;
}

// ---- Graph-Colored Compressed Sparse Jacobian ----

function orWordSlices(dst: ptr<i32>, dstOff: i32, src: ptr<i32>, srcOff: i32, nWords: i32): void {
  for (let w: i32 = 0; w < nWords; w += 1) {
    dst[dstOff + w] = dst[dstOff + w] | src[srcOff + w];
  }
}

export function tfSparseJacobian(
  gPtr: usize,
  numOutputs: i32,
  numInputs: i32,
  xPtr: usize,
  jacRowPtrOut: usize,
  jacColIdxOut: usize,
  jacValsOut: usize
): i32 {
  if (gPtr == 0 || numOutputs <= 0 || numInputs <= 0) return -1;
  let g: TensorGraph = (gPtr as TensorGraph);
  let n: i32 = g.nodeCount;
  if (n <= 0) return -1;

  stdArenaInit(32);
  let mark: usize = stdArenaMark();

  let nWords: i32 = (numInputs + 31) / 32;
  let elemOff: ptr<i32> = stdAlloc(n * 4) as ptr<i32>;
  let totalElems: i32 = 0;
  for (let i: i32 = 0; i < n; i += 1) {
    elemOff[i] = totalElems;
    let sz: i32 = g.s0Ptr[i] * g.s1Ptr[i];
    totalElems += sz if sz > 0 else 1;
  }

  let depBits: ptr<i32> = stdAlloc(totalElems * nWords * 4) as ptr<i32>;

  // Forward structural sparsity propagation across TensorGraph
  for (let i: i32 = 0; i < n; i += 1) {
    let op: i32 = g.opPtr[i];
    let dstElem: i32 = elemOff[i];
    let sz: i32 = g.s0Ptr[i] * g.s1Ptr[i];
    if (sz < 1) sz = 1;

    if (op == OP_INPUT || op == OP_VAR) {
      let baseIdx: i32 = g.lhsPtr[i];
      for (let e: i32 = 0; e < sz; e += 1) {
        let col: i32 = baseIdx + e;
        if (col >= 0 && col < numInputs) {
          let wOff: i32 = (dstElem + e) * nWords + (col >> 5);
          depBits[wOff] = depBits[wOff] | (1 << (col & 31));
        }
      }
    } else if (op == OP_DER) {
      let varNode: i32 = g.lhsPtr[i];
      if (varNode >= 0 && varNode < n) {
        orWordSlices(depBits, dstElem * nWords, depBits, elemOff[varNode] * nWords, nWords);
      }
    } else if (op == OP_NEG || op == OP_SIN || op == OP_COS || op == OP_EXP) {
      let l: i32 = g.lhsPtr[i];
      let sl: i32 = elemOff[l];
      for (let e: i32 = 0; e < sz; e += 1) {
        orWordSlices(depBits, (dstElem + e) * nWords, depBits, (sl + e) * nWords, nWords);
      }
    } else if (op == OP_ADD || op == OP_SUB || op == OP_MUL || op == OP_DIV || op == OP_EQ || op == OP_SOLVE) {
      let l: i32 = g.lhsPtr[i];
      let r: i32 = g.rhsPtr[i];
      let sl: i32 = elemOff[l];
      let sr: i32 = elemOff[r];
      let lsz: i32 = g.s0Ptr[l] * g.s1Ptr[l];
      let rsz: i32 = g.s0Ptr[r] * g.s1Ptr[r];
      for (let e: i32 = 0; e < sz; e += 1) {
        let li: i32 = sl + (e if lsz > 1 else 0);
        let ri: i32 = sr + (e if rsz > 1 else 0);
        let dOff: i32 = (dstElem + e) * nWords;
        orWordSlices(depBits, dOff, depBits, li * nWords, nWords);
        orWordSlices(depBits, dOff, depBits, ri * nWords, nWords);
      }
    } else if (op == OP_SUM) {
      let l: i32 = g.lhsPtr[i];
      let sl: i32 = elemOff[l];
      let lsz: i32 = g.s0Ptr[l] * g.s1Ptr[l];
      let dOff: i32 = dstElem * nWords;
      for (let e: i32 = 0; e < lsz; e += 1) {
        orWordSlices(depBits, dOff, depBits, (sl + e) * nWords, nWords);
      }
    } else if (op == OP_MATMUL) {
      let l: i32 = g.lhsPtr[i];
      let r: i32 = g.rhsPtr[i];
      let sl: i32 = elemOff[l];
      let sr: i32 = elemOff[r];
      let m: i32 = g.s0Ptr[l];
      let k: i32 = g.s1Ptr[l];
      let cols: i32 = g.s1Ptr[r];
      for (let row: i32 = 0; row < m; row += 1) {
        for (let col: i32 = 0; col < cols; col += 1) {
          let dOff: i32 = (dstElem + row * cols + col) * nWords;
          for (let j: i32 = 0; j < k; j += 1) {
            orWordSlices(depBits, dOff, depBits, (sl + row * k + j) * nWords, nWords);
            orWordSlices(depBits, dOff, depBits, (sr + j * cols + col) * nWords, nWords);
          }
        }
      }
    } else if (op == OP_CSR_MATVEC) {
      let l: i32 = g.lhsPtr[i];
      let sl: i32 = elemOff[l];
      let xSz: i32 = g.s0Ptr[l] * g.s1Ptr[l];
      let csrPtr: usize = tgNodeCsrPtr(gPtr, i);
      if (csrPtr != 0) {
        let cm: CsrMatrix = (csrPtr as CsrMatrix);
        let rp: ptr<i32> = cm.rowPtr as ptr<i32>;
        let ci: ptr<i32> = cm.colIdx as ptr<i32>;
        for (let row: i32 = 0; row < cm.rows; row += 1) {
          let dOff: i32 = (dstElem + row) * nWords;
          let s: i32 = rp[row];
          let e: i32 = rp[row + 1];
          for (let k: i32 = s; k < e; k += 1) {
            let col: i32 = ci[k];
            if (col >= 0 && col < xSz) {
              orWordSlices(depBits, dOff, depBits, (sl + col) * nWords, nWords);
            }
          }
        }
      }
    }
  }

  let outId: i32 = tgOutputNode(gPtr);
  let outElem: i32 = elemOff[outId] if (outId >= 0 && outId < n) else 0;
  let outSz: i32 = (g.s0Ptr[outId] * g.s1Ptr[outId]) if (outId >= 0 && outId < n) else 0;
  let rowsUsed: i32 = outSz if outSz < numOutputs else numOutputs;

  // Build column interference graph & compute CSR row/col sparsity pattern
  let cg: usize = colorGraphNew(numInputs);
  let rowCols: ptr<i32> = stdAlloc(numInputs * 4) as ptr<i32>;
  let rpTmp: ptr<i32> = stdAlloc((numOutputs + 1) * 4) as ptr<i32>;
  let nnz: i32 = 0;
  let maxRowNnz: i32 = 0;

  for (let r: i32 = 0; r < numOutputs; r += 1) {
    rpTmp[r] = nnz;
    if (r >= rowsUsed) continue;
    let rOff: i32 = (outElem + r) * nWords;
    let cnt: i32 = 0;
    for (let w: i32 = 0; w < nWords; w += 1) {
      let mask: i32 = depBits[rOff + w];
      if (mask == 0) continue;
      for (let b: i32 = 0; b < 32; b += 1) {
        let col: i32 = (w << 5) + b;
        if (col >= numInputs) break;
        if ((mask & (1 << b)) != 0) {
          rowCols[cnt] = col;
          cnt += 1;
        }
      }
    }
    if (cnt > maxRowNnz) maxRowNnz = cnt;
    for (let a: i32 = 0; a < cnt; a += 1) {
      for (let b: i32 = a + 1; b < cnt; b += 1) {
        colorGraphAddEdge(cg, rowCols[a], rowCols[b]);
      }
    }
    nnz += cnt;
  }
  rpTmp[numOutputs] = nnz;

  if (jacRowPtrOut != 0) {
    let rpOut: ptr<i32> = jacRowPtrOut as ptr<i32>;
    for (let r: i32 = 0; r <= numOutputs; r += 1) {
      rpOut[r] = rpTmp[r];
    }
  }

  let ciTmp: ptr<i32> = stdAlloc((nnz if nnz > 0 else 1) * 4) as ptr<i32>;
  let kIdx: i32 = 0;
  for (let r: i32 = 0; r < rowsUsed; r += 1) {
    let rOff: i32 = (outElem + r) * nWords;
    for (let w: i32 = 0; w < nWords; w += 1) {
      let mask: i32 = depBits[rOff + w];
      if (mask == 0) continue;
      for (let b: i32 = 0; b < 32; b += 1) {
        let col: i32 = (w << 5) + b;
        if (col >= numInputs) break;
        if ((mask & (1 << b)) != 0) {
          ciTmp[kIdx] = col;
          kIdx += 1;
        }
      }
    }
  }

  if (jacColIdxOut != 0) {
    let ciOut: ptr<i32> = jacColIdxOut as ptr<i32>;
    for (let k: i32 = 0; k < nnz; k += 1) {
      ciOut[k] = ciTmp[k];
    }
  }

  if (jacValsOut != 0 && nnz > 0) {
    let valsOut: ptr<f64> = jacValsOut as ptr<f64>;
    for (let k: i32 = 0; k < nnz; k += 1) {
      valsOut[k] = 0.0;
    }

    // Solve graph coloring for minimum kColors >= maxRowNnz with zero spills
    let colors: ptr<i32> = stdAlloc(numInputs * 4) as ptr<i32>;
    let spills: ptr<i32> = stdAlloc(numInputs * 4) as ptr<i32>;
    let kColors: i32 = maxRowNnz if maxRowNnz > 0 else 1;
    while (kColors <= numInputs) {
      if (colorGraphSolve(cg, kColors, colors, spills) == 0) break;
      kColors += 1;
    }

    let maxColorUsed: i32 = -1;
    for (let c: i32 = 0; c < numInputs; c += 1) {
      if (colors[c] > maxColorUsed) maxColorUsed = colors[c];
    }
    let numColors: i32 = maxColorUsed + 1;

    let seed: ptr<f64> = stdAlloc(numInputs * 8) as ptr<f64>;
    let outVal: ptr<f64> = stdAlloc((outSz if outSz > 0 else 1) * 8) as ptr<f64>;
    let outTan: ptr<f64> = stdAlloc((outSz if outSz > 0 else 1) * 8) as ptr<f64>;

    for (let colorId: i32 = 0; colorId < numColors; colorId += 1) {
      let hasCol: bool = false;
      for (let col: i32 = 0; col < numInputs; col += 1) {
        if (colors[col] == colorId) {
          seed[col] = 1.0;
          hasCol = true;
        } else {
          seed[col] = 0.0;
        }
      }
      if (!hasCol) continue;

      tgEvalDual(gPtr, xPtr as ptr<f64>, seed, outVal, outTan);

      for (let r: i32 = 0; r < rowsUsed; r += 1) {
        let s: i32 = rpTmp[r];
        let e: i32 = rpTmp[r + 1];
        for (let k: i32 = s; k < e; k += 1) {
          if (colors[ciTmp[k]] == colorId) {
            valsOut[k] = outTan[r];
            break;
          }
        }
      }
    }
  }

  stdArenaReset(mark);
  return nnz;
}
