// SPDX-License-Identifier: AGPL-3.0-or-later
// Neural network layers (f32): Linear (Dense), LayerNorm, RMSNorm, Embedding,
// Scaled Dot-Product Attention (forward + backward), Conv2d, MaxPool2d, and Dropout.
// Reuses `matmulTiledF32` from `tensor/transform` and `Rng` (Xoshiro256**) from `math/random`.
// Zero hidden allocations: caller provides weight/grad/output/scratch buffers.

import { matmulTiledF32 } from "../tensor/transform";
import { Rng } from "../math/random";
import { rsqrtF32, softmaxRowsF32 } from "./activations";

const GEMM_TILE_SIZE: i32 = 16;

// ============================================================================
// Linear Layer: Y = X * W^T + b  (X: batch x inDim, W: outDim x inDim, b: outDim)
// ============================================================================

export function linearForwardF32(
  x: f32*,
  w: f32*,
  b: f32*,
  y: f32*,
  batch: i32,
  inDim: i32,
  outDim: i32
): void {
  unsafe {
    let hasBias: bool = (b as usize) != 0;
    for (let n: i32 = 0; n < batch; n += 1) {
      let xOff: i32 = n * inDim;
      let yOff: i32 = n * outDim;
      for (let o: i32 = 0; o < outDim; o += 1) {
        let wOff: i32 = o * inDim;
        let acc: f32 = b[o] if hasBias else 0.0f32;
        for (let i: i32 = 0; i < inDim; i += 1) {
          acc = acc + x[xOff + i] * w[wOff + i];
        }
        y[yOff + o] = acc;
      }
    }
  }
}

// Backward pass for Linear layer: accumulates into dW, dB, and writes dX.
export function linearBackwardF32(
  x: f32*,
  w: f32*,
  dY: f32*,
  dX: f32*,
  dW: f32*,
  dB: f32*,
  batch: i32,
  inDim: i32,
  outDim: i32
): void {
  unsafe {
    let hasDX: bool = (dX as usize) != 0;
    let hasDW: bool = (dW as usize) != 0;
    let hasDB: bool = (dB as usize) != 0;

    if (hasDX) {
      // dX = dY * W (batch x outDim) * (outDim x inDim)
      matmulTiledF32(batch, outDim, inDim, dY, w, dX, GEMM_TILE_SIZE);
    }
    if (hasDW) {
      // dW += dY^T * X
      for (let o: i32 = 0; o < outDim; o += 1) {
        let wOff: i32 = o * inDim;
        for (let i: i32 = 0; i < inDim; i += 1) {
          let acc: f32 = 0.0f32;
          for (let n: i32 = 0; n < batch; n += 1) {
            acc = acc + dY[n * outDim + o] * x[n * inDim + i];
          }
          dW[wOff + i] = dW[wOff + i] + acc;
        }
      }
    }
    if (hasDB) {
      for (let o: i32 = 0; o < outDim; o += 1) {
        let acc: f32 = 0.0f32;
        for (let n: i32 = 0; n < batch; n += 1) {
          acc = acc + dY[n * outDim + o];
        }
        dB[o] = dB[o] + acc;
      }
    }
  }
}

// ============================================================================
// LayerNorm & RMSNorm (row-wise over `rows x dim`)
// ============================================================================

export function layerNormForwardF32(
  x: f32*,
  gamma: f32*,
  beta: f32*,
  out: f32*,
  rows: i32,
  dim: i32,
  eps: f32
): void {
  if (rows <= 0 || dim <= 0) return;
  let invD: f32 = 1.0f32 / (dim as f32);
  unsafe {
    let hasGamma: bool = (gamma as usize) != 0;
    let hasBeta: bool = (beta as usize) != 0;
    for (let r: i32 = 0; r < rows; r += 1) {
      let off: i32 = r * dim;
      let sum: f32 = 0.0f32;
      for (let i: i32 = 0; i < dim; i += 1) sum = sum + x[off + i];
      let mean: f32 = sum * invD;

      let varSum: f32 = 0.0f32;
      for (let i: i32 = 0; i < dim; i += 1) {
        let d: f32 = x[off + i] - mean;
        varSum = varSum + d * d;
      }
      let invStd: f32 = rsqrtF32(varSum * invD + eps);
      for (let i: i32 = 0; i < dim; i += 1) {
        let norm: f32 = (x[off + i] - mean) * invStd;
        let g: f32 = gamma[i] if hasGamma else 1.0f32;
        let b: f32 = beta[i] if hasBeta else 0.0f32;
        out[off + i] = norm * g + b;
      }
    }
  }
}

export function rmsNormForwardF32(
  x: f32*,
  gamma: f32*,
  out: f32*,
  rows: i32,
  dim: i32,
  eps: f32
): void {
  if (rows <= 0 || dim <= 0) return;
  let invD: f32 = 1.0f32 / (dim as f32);
  unsafe {
    let hasGamma: bool = (gamma as usize) != 0;
    for (let r: i32 = 0; r < rows; r += 1) {
      let off: i32 = r * dim;
      let ss: f32 = 0.0f32;
      for (let i: i32 = 0; i < dim; i += 1) {
        let v: f32 = x[off + i];
        ss = ss + v * v;
      }
      let invRms: f32 = rsqrtF32(ss * invD + eps);
      for (let i: i32 = 0; i < dim; i += 1) {
        let g: f32 = gamma[i] if hasGamma else 1.0f32;
        out[off + i] = x[off + i] * invRms * g;
      }
    }
  }
}

// ============================================================================
// Token Embedding Lookup & Scaled Dot-Product Attention
// ============================================================================

export function embeddingForwardF32(
  table: f32*,
  indices: i32*,
  out: f32*,
  seqLen: i32,
  dim: i32
): void {
  unsafe {
    for (let t: i32 = 0; t < seqLen; t += 1) {
      let row: i32 = indices[t];
      let srcOff: i32 = row * dim;
      let dstOff: i32 = t * dim;
      for (let d: i32 = 0; d < dim; d += 1) {
        out[dstOff + d] = table[srcOff + d];
      }
    }
  }
}

// Scaled Dot-Product Attention: softmax((Q * K^T) / sqrt(dK)) * V
// Q: seqQ x dK, K: seqK x dK, V: seqK x dV, out: seqQ x dV
// `scoresScratch` must have length >= seqQ * seqK.
export function scaledDotProductAttentionF32(
  q: f32*,
  k: f32*,
  v: f32*,
  out: f32*,
  scoresScratch: f32*,
  seqQ: i32,
  seqK: i32,
  dK: i32,
  dV: i32,
  causal: bool
): void {
  if (seqQ <= 0 || seqK <= 0 || dK <= 0 || dV <= 0) return;
  let scale: f32 = rsqrtF32(dK as f32);
  let negInf: f32 = -1.0e9 as f32;
  unsafe {
    for (let i: i32 = 0; i < seqQ; i += 1) {
      let qOff: i32 = i * dK;
      let sOff: i32 = i * seqK;
      for (let j: i32 = 0; j < seqK; j += 1) {
        if (causal && j > i) {
          scoresScratch[sOff + j] = negInf;
        } else {
          let kOff: i32 = j * dK;
          let dot: f32 = 0.0f32;
          for (let d: i32 = 0; d < dK; d += 1) {
            dot = dot + q[qOff + d] * k[kOff + d];
          }
          scoresScratch[sOff + j] = dot * scale;
        }
      }
    }
  }
  softmaxRowsF32(scoresScratch, scoresScratch, seqQ, seqK);
  matmulTiledF32(seqQ, seqK, dV, scoresScratch, v, out, GEMM_TILE_SIZE);
}

// ============================================================================
// Backward Kernels: LayerNorm, RMSNorm, Embedding
// ============================================================================

export function layerNormBackwardF32(
  x: f32*,
  gamma: f32*,
  dOut: f32*,
  dX: f32*,
  dGamma: f32*,
  dBeta: f32*,
  rows: i32,
  dim: i32,
  eps: f32
): void {
  if (rows <= 0 || dim <= 0) return;
  let invD: f32 = 1.0f32 / (dim as f32);
  unsafe {
    let hasGamma: bool = (gamma as usize) != 0;
    let hasDGamma: bool = (dGamma as usize) != 0;
    let hasDBeta: bool = (dBeta as usize) != 0;

    for (let r: i32 = 0; r < rows; r += 1) {
      let off: i32 = r * dim;
      let sum: f32 = 0.0f32;
      for (let i: i32 = 0; i < dim; i += 1) sum = sum + x[off + i];
      let mean: f32 = sum * invD;

      let varSum: f32 = 0.0f32;
      for (let i: i32 = 0; i < dim; i += 1) {
        let d: f32 = x[off + i] - mean;
        varSum = varSum + d * d;
      }
      let invStd: f32 = rsqrtF32(varSum * invD + eps);

      let sumDyG: f32 = 0.0f32;
      let sumDyGXhat: f32 = 0.0f32;
      for (let i: i32 = 0; i < dim; i += 1) {
        let xHat: f32 = (x[off + i] - mean) * invStd;
        let dy: f32 = dOut[off + i];
        let g: f32 = gamma[i] if hasGamma else 1.0f32;
        let dyG: f32 = dy * g;
        sumDyG = sumDyG + dyG;
        sumDyGXhat = sumDyGXhat + dyG * xHat;
        if (hasDGamma) dGamma[i] = dGamma[i] + dy * xHat;
        if (hasDBeta) dBeta[i] = dBeta[i] + dy;
      }

      for (let i: i32 = 0; i < dim; i += 1) {
        let xHat: f32 = (x[off + i] - mean) * invStd;
        let g: f32 = gamma[i] if hasGamma else 1.0f32;
        let dyG: f32 = dOut[off + i] * g;
        dX[off + i] = invStd * (dyG - invD * (sumDyG + xHat * sumDyGXhat));
      }
    }
  }
}

export function embeddingBackwardF32(
  dOut: f32*,
  indices: i32*,
  dTable: f32*,
  seqLen: i32,
  dim: i32
): void {
  unsafe {
    for (let t: i32 = 0; t < seqLen; t += 1) {
      let row: i32 = indices[t];
      let dstOff: i32 = row * dim;
      let srcOff: i32 = t * dim;
      for (let d: i32 = 0; d < dim; d += 1) {
        dTable[dstOff + d] = dTable[dstOff + d] + dOut[srcOff + d];
      }
    }
  }
}

export function rmsNormBackwardF32(
  x: f32*,
  gamma: f32*,
  dOut: f32*,
  dX: f32*,
  dGamma: f32*,
  rows: i32,
  dim: i32,
  eps: f32
): void {
  if (rows <= 0 || dim <= 0) return;
  let invD: f32 = 1.0f32 / (dim as f32);
  unsafe {
    let hasGamma: bool = (gamma as usize) != 0;
    let hasDGamma: bool = (dGamma as usize) != 0;
    for (let r: i32 = 0; r < rows; r += 1) {
      let off: i32 = r * dim;
      let ss: f32 = 0.0f32;
      for (let i: i32 = 0; i < dim; i += 1) {
        let v: f32 = x[off + i];
        ss = ss + v * v;
      }
      let invRms: f32 = rsqrtF32(ss * invD + eps);
      let invRms3: f32 = invRms * invRms * invRms;
      let dotDyGX: f32 = 0.0f32;
      for (let i: i32 = 0; i < dim; i += 1) {
        let g: f32 = gamma[i] if hasGamma else 1.0f32;
        let dy: f32 = dOut[off + i];
        dotDyGX = dotDyGX + dy * g * x[off + i];
        if (hasDGamma) dGamma[i] = dGamma[i] + dy * x[off + i] * invRms;
      }
      let coeff: f32 = invD * dotDyGX * invRms3;
      for (let i: i32 = 0; i < dim; i += 1) {
        let g: f32 = gamma[i] if hasGamma else 1.0f32;
        dX[off + i] = dOut[off + i] * g * invRms - x[off + i] * coeff;
      }
    }
  }
}

export function conv2dBackwardF32(
  x: f32*,
  w: f32*,
  dOut: f32*,
  dX: f32*,
  dW: f32*,
  dB: f32*,
  inC: i32,
  inH: i32,
  inW: i32,
  outC: i32,
  kH: i32,
  kW: i32,
  stride: i32,
  pad: i32
): void {
  let outH: i32 = (inH + 2 * pad - kH) / stride + 1;
  let outW: i32 = (inW + 2 * pad - kW) / stride + 1;
  unsafe {
    let hasDX: bool = (dX as usize) != 0;
    let hasDW: bool = (dW as usize) != 0;
    let hasDB: bool = (dB as usize) != 0;

    for (let oc: i32 = 0; oc < outC; oc += 1) {
      for (let oh: i32 = 0; oh < outH; oh += 1) {
        for (let ow: i32 = 0; ow < outW; ow += 1) {
          let dy: f32 = dOut[(oc * outH + oh) * outW + ow];
          if (hasDB) dB[oc] = dB[oc] + dy;
          for (let ic: i32 = 0; ic < inC; ic += 1) {
            for (let kh: i32 = 0; kh < kH; kh += 1) {
              let ih: i32 = oh * stride - pad + kh;
              if (ih < 0 || ih >= inH) continue;
              for (let kw: i32 = 0; kw < kW; kw += 1) {
                let iw: i32 = ow * stride - pad + kw;
                if (iw < 0 || iw >= inW) continue;
                let xIdx: i32 = (ic * inH + ih) * inW + iw;
                let wIdx: i32 = ((oc * inC + ic) * kH + kh) * kW + kw;
                if (hasDX) dX[xIdx] = dX[xIdx] + dy * w[wIdx];
                if (hasDW) dW[wIdx] = dW[wIdx] + dy * x[xIdx];
              }
            }
          }
        }
      }
    }
  }
}

// Backward pass for Scaled Dot-Product Attention.
// `probs` (seqQ x seqK) is the post-softmax attention matrix from the forward pass.
// `dScoresScratch` must have length >= seqQ * seqK.
export function scaledDotProductAttentionBackwardF32(
  q: f32*,
  k: f32*,
  v: f32*,
  probs: f32*,
  dOut: f32*,
  dQ: f32*,
  dK: f32*,
  dV: f32*,
  dScoresScratch: f32*,
  seqQ: i32,
  seqK: i32,
  dKLen: i32,
  dVLen: i32
): void {
  if (seqQ <= 0 || seqK <= 0 || dKLen <= 0 || dVLen <= 0) return;
  let scale: f32 = rsqrtF32(dKLen as f32);
  unsafe {
    // dV = probs^T * dOut
    for (let j: i32 = 0; j < seqK; j += 1) {
      for (let d: i32 = 0; d < dVLen; d += 1) {
        let acc: f32 = 0.0f32;
        for (let i: i32 = 0; i < seqQ; i += 1) {
          acc = acc + probs[i * seqK + j] * dOut[i * dVLen + d];
        }
        dV[j * dVLen + d] = acc;
      }
    }
    // dProbs = dOut * V^T, then softmax backward -> dScores
    for (let i: i32 = 0; i < seqQ; i += 1) {
      let rowSum: f32 = 0.0f32;
      for (let j: i32 = 0; j < seqK; j += 1) {
        let dp: f32 = 0.0f32;
        for (let d: i32 = 0; d < dVLen; d += 1) {
          dp = dp + dOut[i * dVLen + d] * v[j * dVLen + d];
        }
        dScoresScratch[i * seqK + j] = dp;
        rowSum = rowSum + probs[i * seqK + j] * dp;
      }
      for (let j: i32 = 0; j < seqK; j += 1) {
        let p: f32 = probs[i * seqK + j];
        dScoresScratch[i * seqK + j] = p * (dScoresScratch[i * seqK + j] - rowSum) * scale;
      }
    }
  }
  // dQ = dScores * K
  matmulTiledF32(seqQ, seqK, dKLen, dScoresScratch, k, dQ, GEMM_TILE_SIZE);
  unsafe {
    // dK = dScores^T * Q
    for (let j: i32 = 0; j < seqK; j += 1) {
      for (let d: i32 = 0; d < dKLen; d += 1) {
        let acc: f32 = 0.0f32;
        for (let i: i32 = 0; i < seqQ; i += 1) {
          acc = acc + dScoresScratch[i * seqK + j] * q[i * dKLen + d];
        }
        dK[j * dKLen + d] = acc;
      }
    }
  }
}

// ============================================================================
// Spatial Layers: Conv2d (NCHW), MaxPool2d (NCHW), & Inverted Dropout
// ============================================================================

export function conv2dForwardF32(
  x: f32*,
  w: f32*,
  b: f32*,
  out: f32*,
  inC: i32,
  inH: i32,
  inW: i32,
  outC: i32,
  kH: i32,
  kW: i32,
  stride: i32,
  pad: i32
): void {
  let outH: i32 = (inH + 2 * pad - kH) / stride + 1;
  let outW: i32 = (inW + 2 * pad - kW) / stride + 1;
  unsafe {
    let hasBias: bool = (b as usize) != 0;
    for (let oc: i32 = 0; oc < outC; oc += 1) {
      let bias: f32 = b[oc] if hasBias else 0.0f32;
      for (let oh: i32 = 0; oh < outH; oh += 1) {
        for (let ow: i32 = 0; ow < outW; ow += 1) {
          let acc: f32 = bias;
          for (let ic: i32 = 0; ic < inC; ic += 1) {
            for (let kh: i32 = 0; kh < kH; kh += 1) {
              let ih: i32 = oh * stride - pad + kh;
              if (ih < 0 || ih >= inH) continue;
              for (let kw: i32 = 0; kw < kW; kw += 1) {
                let iw: i32 = ow * stride - pad + kw;
                if (iw < 0 || iw >= inW) continue;
                let xIdx: i32 = (ic * inH + ih) * inW + iw;
                let wIdx: i32 = ((oc * inC + ic) * kH + kh) * kW + kw;
                acc = acc + x[xIdx] * w[wIdx];
              }
            }
          }
          out[(oc * outH + oh) * outW + ow] = acc;
        }
      }
    }
  }
}

export function maxPool2dForwardF32(
  x: f32*,
  out: f32*,
  channels: i32,
  inH: i32,
  inW: i32,
  kSize: i32,
  stride: i32
): void {
  let outH: i32 = (inH - kSize) / stride + 1;
  let outW: i32 = (inW - kSize) / stride + 1;
  unsafe {
    for (let c: i32 = 0; c < channels; c += 1) {
      for (let oh: i32 = 0; oh < outH; oh += 1) {
        for (let ow: i32 = 0; ow < outW; ow += 1) {
          let maxV: f32 = -3.4e38 as f32;
          for (let kh: i32 = 0; kh < kSize; kh += 1) {
            for (let kw: i32 = 0; kw < kSize; kw += 1) {
              let v: f32 = x[(c * inH + oh * stride + kh) * inW + (ow * stride + kw)];
              if (v > maxV) maxV = v;
            }
          }
          out[(c * outH + oh) * outW + ow] = maxV;
        }
      }
    }
  }
}

export function dropoutForwardF32(
  rng: Rng,
  x: f32*,
  out: f32*,
  mask: u8*,
  len: i32,
  dropProb: f32,
  training: bool
): void {
  unsafe {
    if (!training || dropProb <= 0.0f32) {
      for (let i: i32 = 0; i < len; i += 1) out[i] = x[i];
      return;
    }
    let keepProb: f32 = 1.0f32 - dropProb;
    let invKeep: f32 = 1.0f32 / keepProb;
    let hasMask: bool = (mask as usize) != 0;
    for (let i: i32 = 0; i < len; i += 1) {
      let keep: bool = (rng.nextF64() as f32) >= dropProb;
      if (hasMask) mask[i] = (1 as u8) if keep else (0 as u8);
      out[i] = (x[i] * invKeep) if keep else 0.0f32;
    }
  }
}
