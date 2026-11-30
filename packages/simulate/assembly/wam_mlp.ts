// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * AssemblyScript Linear-Memory Kernels for World Action Model (WAM) Residual MLP
 * Inference and Mini-Batch Adam Training.
 *
 * Activation kinds (`actKind`) for hidden layers (output layer is always linear):
 *   0 = tanh
 *   1 = relu
 *   2 = silu (SiLU / Swish: z * sigmoid(z))
 *
 * Packed parameter layout across `L = numLayers` dense layers:
 *   - `layerDimsPtr`: `i32[L + 1]` storing `[d_0, d_1, ..., d_L]` where `d_0 = dIn`, `d_L = dOut`.
 *   - `weightsPtr`: packed row-major `f64` weights for layers `l = 0 .. L-1`,
 *     layer `l` occupying `d_{l+1} * d_l` elements (`W_l[o, i]` at `wOffset_l + o * d_l + i`).
 *   - `biasesPtr`: packed `f64` biases for layers `l = 0 .. L-1`,
 *     layer `l` occupying `d_{l+1}` elements.
 */

const ADAM_BETA1: f64 = 0.9;
const ADAM_BETA2: f64 = 0.999;
const ADAM_ONE_MINUS_BETA1: f64 = 0.1;
const ADAM_ONE_MINUS_BETA2: f64 = 0.001;
const ADAM_EPS: f64 = 1e-8;

// Growable module-level scratch buffer to avoid per-call heap churn across epochs.
let _scratchPtr: usize = 0;
let _scratchBytes: usize = 0;

@inline
function ensureScratch(bytes: usize): usize {
  if (bytes > _scratchBytes) {
    if (_scratchPtr != 0) {
      heap.free(_scratchPtr);
    }
    _scratchPtr = heap.alloc(bytes);
    _scratchBytes = bytes;
  }
  return _scratchPtr;
}

@inline
function dotProductSimd(aPtr: usize, bPtr: usize, n: i32): f64 {
  let acc = f64x2.splat(0.0);
  let i: i32 = 0;
  const limit = n & ~1;
  for (; i < limit; i += 2) {
    const off = <usize>i << 3;
    acc = f64x2.add(acc, f64x2.mul(v128.load(aPtr + off), v128.load(bPtr + off)));
  }
  let sum = f64x2.extract_lane(acc, 0) + f64x2.extract_lane(acc, 1);
  if (i < n) {
    const off = <usize>i << 3;
    sum += load<f64>(aPtr + off) * load<f64>(bPtr + off);
  }
  return sum;
}

@inline
function axpySimd(yPtr: usize, xPtr: usize, alpha: f64, n: i32): void {
  const aVec = f64x2.splat(alpha);
  let i: i32 = 0;
  const limit = n & ~1;
  for (; i < limit; i += 2) {
    const off = <usize>i << 3;
    const yv = v128.load(yPtr + off);
    const xv = v128.load(xPtr + off);
    v128.store(yPtr + off, f64x2.add(yv, f64x2.mul(aVec, xv)));
  }
  if (i < n) {
    const off = <usize>i << 3;
    store<f64>(yPtr + off, load<f64>(yPtr + off) + alpha * load<f64>(xPtr + off));
  }
}

@inline
function evalHiddenAct(z: f64, actKind: i32): f64 {
  if (actKind == 1) {
    return z > 0.0 ? z : 0.0;
  }
  if (actKind == 2) {
    const sig = z >= 0.0 ? 1.0 / (1.0 + Math.exp(-z)) : Math.exp(z) / (1.0 + Math.exp(z));
    return z * sig;
  }
  return Math.tanh(z);
}

@inline
function sigmoidStable(z: f64): f64 {
  if (z >= 0.0) {
    return 1.0 / (1.0 + Math.exp(-z));
  }
  const ez = Math.exp(z);
  return ez / (1.0 + ez);
}

/**
 * Multi-layer dense MLP forward pass over packed samples in linear memory.
 *
 * - `xPtr`: `f64[nSamples * dIn]` row-major inputs.
 * - `layerDimsPtr`: `i32[numLayers + 1]` layer widths `[d_0, d_1, ..., d_L]`.
 * - `weightsPtr`: packed row-major `f64` weights across all `numLayers` layers.
 * - `biasesPtr`: packed `f64` biases across all `numLayers` layers.
 * - `actKind`: hidden activation (`0 = tanh`, `1 = relu`, `2 = silu`); output layer is linear.
 * - `outYPtr`: `f64[nSamples * dOut]` row-major output buffer.
 */
export function wam_mlp_forward(
  xPtr: usize,
  nSamples: i32,
  layerDimsPtr: usize,
  numLayers: i32,
  weightsPtr: usize,
  biasesPtr: usize,
  actKind: i32,
  outYPtr: usize,
): void {
  if (
    nSamples <= 0 ||
    numLayers <= 0 ||
    xPtr == 0 ||
    layerDimsPtr == 0 ||
    weightsPtr == 0 ||
    biasesPtr == 0 ||
    outYPtr == 0
  ) {
    return;
  }

  let maxHiddenDim: i32 = 0;
  for (let l: i32 = 0; l <= numLayers; l++) {
    const d = load<i32>(layerDimsPtr + (<usize>l << 2));
    if (d <= 0) return;
    if (l > 0 && l < numLayers && d > maxHiddenDim) {
      maxHiddenDim = d;
    }
  }

  const dIn = load<i32>(layerDimsPtr);
  const dOut = load<i32>(layerDimsPtr + (<usize>numLayers << 2));

  // Ping-pong hidden activation buffers (`2 * maxHiddenDim` f64s) + layer offset tables (`2 * numLayers` i32s)
  const f64ScratchCount: usize = <usize>maxHiddenDim * 2;
  const scratchBase = ensureScratch((f64ScratchCount << 3) + (<usize>numLayers * 2 << 2));
  const buf0Ptr = scratchBase;
  const buf1Ptr = scratchBase + (<usize>maxHiddenDim << 3);
  const wOffsetsPtr = scratchBase + (f64ScratchCount << 3);
  const bOffsetsPtr = wOffsetsPtr + (<usize>numLayers << 2);

  let wAcc: i32 = 0;
  let bAcc: i32 = 0;
  for (let l: i32 = 0; l < numLayers; l++) {
    store<i32>(wOffsetsPtr + (<usize>l << 2), wAcc);
    store<i32>(bOffsetsPtr + (<usize>l << 2), bAcc);
    const inDim = load<i32>(layerDimsPtr + (<usize>l << 2));
    const outDim = load<i32>(layerDimsPtr + (<usize>(l + 1) << 2));
    wAcc += outDim * inDim;
    bAcc += outDim;
  }

  const lastLayer = numLayers - 1;

  for (let s: i32 = 0; s < nSamples; s++) {
    let curInPtr = xPtr + (<usize>(s * dIn) << 3);
    const outSamplePtr = outYPtr + (<usize>(s * dOut) << 3);

    for (let l: i32 = 0; l < numLayers; l++) {
      const inDim = load<i32>(layerDimsPtr + (<usize>l << 2));
      const outDim = load<i32>(layerDimsPtr + (<usize>(l + 1) << 2));
      const wLayerPtr = weightsPtr + (<usize>load<i32>(wOffsetsPtr + (<usize>l << 2)) << 3);
      const bLayerPtr = biasesPtr + (<usize>load<i32>(bOffsetsPtr + (<usize>l << 2)) << 3);
      const isOutput = l == lastLayer;
      const curOutPtr = isOutput ? outSamplePtr : ((l & 1) == 0 ? buf0Ptr : buf1Ptr);

      for (let o: i32 = 0; o < outDim; o++) {
        const wRowPtr = wLayerPtr + (<usize>(o * inDim) << 3);
        const z = load<f64>(bLayerPtr + (<usize>o << 3)) + dotProductSimd(wRowPtr, curInPtr, inDim);
        store<f64>(curOutPtr + (<usize>o << 3), isOutput ? z : evalHiddenAct(z, actKind));
      }

      curInPtr = curOutPtr;
    }
  }
}

/**
 * Executes one full epoch of mini-batch forward + MSE loss + backprop + Adam weight updates
 * over packed `(X[nSamples * dIn], Y[nSamples * dOut])` in linear memory.
 *
 * - `batchSize`: mini-batch size (`<= 0` or `>= nSamples` runs full-batch Adam).
 * - `epochStepBase`: cumulative Adam steps completed before this epoch (`0` on epoch 1;
 *   each mini-batch uses 1-based Adam step `t = epochStepBase + batchIdx + 1`).
 * - `shuffleOrderPtr`: `i32[nSamples]` permutation of `[0, nSamples)` (`0` uses sequential order).
 * - Returns mean MSE loss across all `nSamples * dOut` outputs for the epoch.
 */
export function wam_mlp_train_epoch(
  xPtr: usize,
  yPtr: usize,
  nSamples: i32,
  batchSize: i32,
  layerDimsPtr: usize,
  numLayers: i32,
  weightsPtr: usize,
  biasesPtr: usize,
  mWeightsPtr: usize,
  vWeightsPtr: usize,
  mBiasesPtr: usize,
  vBiasesPtr: usize,
  epochStepBase: i32,
  lr: f64,
  l2Reg: f64,
  actKind: i32,
  shuffleOrderPtr: usize,
): f64 {
  if (
    nSamples <= 0 ||
    numLayers <= 0 ||
    xPtr == 0 ||
    yPtr == 0 ||
    layerDimsPtr == 0 ||
    weightsPtr == 0 ||
    biasesPtr == 0 ||
    mWeightsPtr == 0 ||
    vWeightsPtr == 0 ||
    mBiasesPtr == 0 ||
    vBiasesPtr == 0
  ) {
    return 0.0;
  }

  let maxDim: i32 = 0;
  for (let l: i32 = 0; l <= numLayers; l++) {
    const d = load<i32>(layerDimsPtr + (<usize>l << 2));
    if (d <= 0) return 0.0;
    if (d > maxDim) maxDim = d;
  }

  const dIn = load<i32>(layerDimsPtr);
  const dOut = load<i32>(layerDimsPtr + (<usize>numLayers << 2));

  let totalWeights: i32 = 0;
  let totalBiases: i32 = 0;
  let totalOutNodes: i32 = 0;
  for (let l: i32 = 0; l < numLayers; l++) {
    const inDim = load<i32>(layerDimsPtr + (<usize>l << 2));
    const outDim = load<i32>(layerDimsPtr + (<usize>(l + 1) << 2));
    totalWeights += outDim * inDim;
    totalBiases += outDim;
    totalOutNodes += outDim;
  }

  // Scratch layout:
  //   f64 region: acts[totalOutNodes], actDerivs[totalOutNodes], gradW[totalWeights],
  //               gradB[totalBiases], delta[maxDim], prevDelta[maxDim]
  //   i32 region: wOffsets[numLayers], bOffsets[numLayers], actOffsets[numLayers]
  const f64Count: usize =
    (<usize>totalOutNodes * 2) +
    <usize>totalWeights +
    <usize>totalBiases +
    (<usize>maxDim * 2);
  const i32Count: usize = <usize>numLayers * 3;
  const scratchBase = ensureScratch((f64Count << 3) + (i32Count << 2));

  const actsPtr = scratchBase;
  const actDerivsPtr = actsPtr + (<usize>totalOutNodes << 3);
  const gradWPtr = actDerivsPtr + (<usize>totalOutNodes << 3);
  const gradBPtr = gradWPtr + (<usize>totalWeights << 3);
  const deltaBuf0Ptr = gradBPtr + (<usize>totalBiases << 3);
  const deltaBuf1Ptr = deltaBuf0Ptr + (<usize>maxDim << 3);

  const wOffsetsPtr = scratchBase + (f64Count << 3);
  const bOffsetsPtr = wOffsetsPtr + (<usize>numLayers << 2);
  const actOffsetsPtr = bOffsetsPtr + (<usize>numLayers << 2);

  let wAcc: i32 = 0;
  let bAcc: i32 = 0;
  let aAcc: i32 = 0;
  for (let l: i32 = 0; l < numLayers; l++) {
    store<i32>(wOffsetsPtr + (<usize>l << 2), wAcc);
    store<i32>(bOffsetsPtr + (<usize>l << 2), bAcc);
    store<i32>(actOffsetsPtr + (<usize>l << 2), aAcc);
    const inDim = load<i32>(layerDimsPtr + (<usize>l << 2));
    const outDim = load<i32>(layerDimsPtr + (<usize>(l + 1) << 2));
    wAcc += outDim * inDim;
    bAcc += outDim;
    aAcc += outDim;
  }

  const effBatchSize: i32 = batchSize <= 0 || batchSize >= nSamples ? nSamples : batchSize;
  const lastLayer = numLayers - 1;
  const lastActOff = load<i32>(actOffsetsPtr + (<usize>lastLayer << 2));
  const yPredPtr = actsPtr + (<usize>lastActOff << 3);

  let totalSqErr: f64 = 0.0;
  let batchIdx: i32 = 0;

  for (let batchStart: i32 = 0; batchStart < nSamples; batchStart += effBatchSize) {
    let batchEnd = batchStart + effBatchSize;
    if (batchEnd > nSamples) batchEnd = nSamples;
    const curBatchCount = batchEnd - batchStart;
    const invScale: f64 = 2.0 / (<f64>curBatchCount * <f64>dOut);

    memory.fill(gradWPtr, 0, <usize>totalWeights << 3);
    memory.fill(gradBPtr, 0, <usize>totalBiases << 3);

    for (let idx: i32 = batchStart; idx < batchEnd; idx++) {
      const sampleIdx = shuffleOrderPtr != 0
        ? load<i32>(shuffleOrderPtr + (<usize>idx << 2))
        : idx;
      if (sampleIdx < 0 || sampleIdx >= nSamples) continue;

      const x0Ptr = xPtr + (<usize>(sampleIdx * dIn) << 3);
      const yTruePtr = yPtr + (<usize>(sampleIdx * dOut) << 3);

      // Forward pass caching activations and hidden activation derivatives
      let curInPtr = x0Ptr;
      for (let l: i32 = 0; l < numLayers; l++) {
        const inDim = load<i32>(layerDimsPtr + (<usize>l << 2));
        const outDim = load<i32>(layerDimsPtr + (<usize>(l + 1) << 2));
        const wLayerPtr = weightsPtr + (<usize>load<i32>(wOffsetsPtr + (<usize>l << 2)) << 3);
        const bLayerPtr = biasesPtr + (<usize>load<i32>(bOffsetsPtr + (<usize>l << 2)) << 3);
        const actOff = <usize>load<i32>(actOffsetsPtr + (<usize>l << 2)) << 3;
        const curOutPtr = actsPtr + actOff;
        const curDerivPtr = actDerivsPtr + actOff;
        const isOutput = l == lastLayer;

        for (let o: i32 = 0; o < outDim; o++) {
          const wRowPtr = wLayerPtr + (<usize>(o * inDim) << 3);
          const z = load<f64>(bLayerPtr + (<usize>o << 3)) + dotProductSimd(wRowPtr, curInPtr, inDim);
          const oByte = <usize>o << 3;
          if (isOutput) {
            store<f64>(curOutPtr + oByte, z);
          } else if (actKind == 1) {
            const a = z > 0.0 ? z : 0.0;
            store<f64>(curOutPtr + oByte, a);
            store<f64>(curDerivPtr + oByte, z > 0.0 ? 1.0 : 0.0);
          } else if (actKind == 2) {
            const sig = sigmoidStable(z);
            const a = z * sig;
            store<f64>(curOutPtr + oByte, a);
            store<f64>(curDerivPtr + oByte, sig + a * (1.0 - sig));
          } else {
            const a = Math.tanh(z);
            store<f64>(curOutPtr + oByte, a);
            store<f64>(curDerivPtr + oByte, 1.0 - a * a);
          }
        }

        curInPtr = curOutPtr;
      }

      // Output MSE loss and initial delta
      let deltaPtr = deltaBuf0Ptr;
      let prevDeltaPtr = deltaBuf1Ptr;
      for (let o: i32 = 0; o < dOut; o++) {
        const oByte = <usize>o << 3;
        const err = load<f64>(yPredPtr + oByte) - load<f64>(yTruePtr + oByte);
        totalSqErr += err * err;
        store<f64>(deltaPtr + oByte, err * invScale);
      }

      // Backward pass
      for (let l: i32 = lastLayer; l >= 0; l--) {
        const inDim = load<i32>(layerDimsPtr + (<usize>l << 2));
        const outDim = load<i32>(layerDimsPtr + (<usize>(l + 1) << 2));
        const wOffBytes = <usize>load<i32>(wOffsetsPtr + (<usize>l << 2)) << 3;
        const bOffBytes = <usize>load<i32>(bOffsetsPtr + (<usize>l << 2)) << 3;
        const wLayerPtr = weightsPtr + wOffBytes;
        const gwLayerPtr = gradWPtr + wOffBytes;
        const gbLayerPtr = gradBPtr + bOffBytes;
        const inpPtr = l == 0
          ? x0Ptr
          : actsPtr + (<usize>load<i32>(actOffsetsPtr + (<usize>(l - 1) << 2)) << 3);

        if (l > 0) {
          memory.fill(prevDeltaPtr, 0, <usize>inDim << 3);
        }

        for (let o: i32 = 0; o < outDim; o++) {
          const oByte = <usize>o << 3;
          const d = load<f64>(deltaPtr + oByte);
          store<f64>(gbLayerPtr + oByte, load<f64>(gbLayerPtr + oByte) + d);

          const rowBytes = <usize>(o * inDim) << 3;
          const gwRowPtr = gwLayerPtr + rowBytes;
          axpySimd(gwRowPtr, inpPtr, d, inDim);

          if (l > 0) {
            const wRowPtr = wLayerPtr + rowBytes;
            axpySimd(prevDeltaPtr, wRowPtr, d, inDim);
          }
        }

        if (l > 0) {
          const prevDerivPtr = actDerivsPtr + (<usize>load<i32>(actOffsetsPtr + (<usize>(l - 1) << 2)) << 3);
          const limit = inDim & ~1;
          let i: i32 = 0;
          for (; i < limit; i += 2) {
            const off = <usize>i << 3;
            v128.store(
              prevDeltaPtr + off,
              f64x2.mul(v128.load(prevDeltaPtr + off), v128.load(prevDerivPtr + off)),
            );
          }
          if (i < inDim) {
            const off = <usize>i << 3;
            store<f64>(prevDeltaPtr + off, load<f64>(prevDeltaPtr + off) * load<f64>(prevDerivPtr + off));
          }

          const tmp = deltaPtr;
          deltaPtr = prevDeltaPtr;
          prevDeltaPtr = tmp;
        }
      }
    }

    // Adam update step for this mini-batch
    let stepT: i32 = epochStepBase + batchIdx + 1;
    if (stepT < 1) stepT = 1;
    const invB1Corr: f64 = 1.0 / (1.0 - Math.pow(ADAM_BETA1, <f64>stepT));
    const invB2Corr: f64 = 1.0 / (1.0 - Math.pow(ADAM_BETA2, <f64>stepT));

    // Update weights (with optional L2 regularization)
    const b1Vec = f64x2.splat(ADAM_BETA1);
    const omb1Vec = f64x2.splat(ADAM_ONE_MINUS_BETA1);
    const b2Vec = f64x2.splat(ADAM_BETA2);
    const omb2Vec = f64x2.splat(ADAM_ONE_MINUS_BETA2);
    const invB1Vec = f64x2.splat(invB1Corr);
    const invB2Vec = f64x2.splat(invB2Corr);
    const lrVec = f64x2.splat(lr);
    const epsVec = f64x2.splat(ADAM_EPS);
    const l2Vec = f64x2.splat(l2Reg);

    let k: i32 = 0;
    const wLimit = totalWeights & ~1;
    for (; k < wLimit; k += 2) {
      const off = <usize>k << 3;
      const w = v128.load(weightsPtr + off);
      const gw = v128.load(gradWPtr + off);
      const g = l2Reg != 0.0 ? f64x2.add(gw, f64x2.mul(l2Vec, w)) : gw;
      const m = f64x2.add(f64x2.mul(b1Vec, v128.load(mWeightsPtr + off)), f64x2.mul(omb1Vec, g));
      const v = f64x2.add(
        f64x2.mul(b2Vec, v128.load(vWeightsPtr + off)),
        f64x2.mul(omb2Vec, f64x2.mul(g, g)),
      );
      v128.store(mWeightsPtr + off, m);
      v128.store(vWeightsPtr + off, v);

      const mHat = f64x2.mul(m, invB1Vec);
      const vHat = f64x2.mul(v, invB2Vec);
      const step = f64x2.div(f64x2.mul(lrVec, mHat), f64x2.add(f64x2.sqrt(vHat), epsVec));
      v128.store(weightsPtr + off, f64x2.sub(w, step));
    }
    if (k < totalWeights) {
      const off = <usize>k << 3;
      const w = load<f64>(weightsPtr + off);
      const g = load<f64>(gradWPtr + off) + l2Reg * w;
      const m = ADAM_BETA1 * load<f64>(mWeightsPtr + off) + ADAM_ONE_MINUS_BETA1 * g;
      const v = ADAM_BETA2 * load<f64>(vWeightsPtr + off) + ADAM_ONE_MINUS_BETA2 * g * g;
      store<f64>(mWeightsPtr + off, m);
      store<f64>(vWeightsPtr + off, v);
      const mHat = m * invB1Corr;
      const vHat = v * invB2Corr;
      store<f64>(weightsPtr + off, w - (lr * mHat) / (Math.sqrt(vHat) + ADAM_EPS));
    }

    // Update biases (no L2 regularization)
    k = 0;
    const bLimit = totalBiases & ~1;
    for (; k < bLimit; k += 2) {
      const off = <usize>k << 3;
      const b = v128.load(biasesPtr + off);
      const g = v128.load(gradBPtr + off);
      const m = f64x2.add(f64x2.mul(b1Vec, v128.load(mBiasesPtr + off)), f64x2.mul(omb1Vec, g));
      const v = f64x2.add(
        f64x2.mul(b2Vec, v128.load(vBiasesPtr + off)),
        f64x2.mul(omb2Vec, f64x2.mul(g, g)),
      );
      v128.store(mBiasesPtr + off, m);
      v128.store(vBiasesPtr + off, v);

      const mHat = f64x2.mul(m, invB1Vec);
      const vHat = f64x2.mul(v, invB2Vec);
      const step = f64x2.div(f64x2.mul(lrVec, mHat), f64x2.add(f64x2.sqrt(vHat), epsVec));
      v128.store(biasesPtr + off, f64x2.sub(b, step));
    }
    if (k < totalBiases) {
      const off = <usize>k << 3;
      const b = load<f64>(biasesPtr + off);
      const g = load<f64>(gradBPtr + off);
      const m = ADAM_BETA1 * load<f64>(mBiasesPtr + off) + ADAM_ONE_MINUS_BETA1 * g;
      const v = ADAM_BETA2 * load<f64>(vBiasesPtr + off) + ADAM_ONE_MINUS_BETA2 * g * g;
      store<f64>(mBiasesPtr + off, m);
      store<f64>(vBiasesPtr + off, v);
      const mHat = m * invB1Corr;
      const vHat = v * invB2Corr;
      store<f64>(biasesPtr + off, b - (lr * mHat) / (Math.sqrt(vHat) + ADAM_EPS));
    }

    batchIdx++;
  }

  return totalSqErr / (<f64>nSamples * <f64>dOut);
}
