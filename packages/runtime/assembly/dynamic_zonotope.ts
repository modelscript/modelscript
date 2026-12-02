// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Dynamic-m Relational Zonotope WebAssembly SIMD Kernels (`@modelscript/runtime`).
 * Backs `packages/runtime/src/ml/dynamic-m-zonotope.ts`.
 */

import { dotF64Simd } from "../../wasm-core/assembly/linalg/simd";

/**
 * Wrapping-free exact affine zonotope forward map:
 *   outCenter[t, o] = bias[o] + dot(inCenter[t, :], eff[o, :])
 *   outGen[k, t, o] = dot(inGen[k, t, :], eff[o, :])
 */
export function dzono_affineLinearForward(
  inCenterPtr: usize,
  inGenPtr: usize,
  wPtr: usize,
  bPtr: usize,
  seqLen: i32,
  inDim: i32,
  outDim: i32,
  m: i32,
  outCenterPtr: usize,
  outGenPtr: usize,
): void {
  const inRowStride = <usize>inDim << 3;
  const outRowStride = <usize>outDim << 3;

  for (let t: i32 = 0; t < seqLen; t++) {
    const xRowPtr = inCenterPtr + <usize>t * inRowStride;
    const cOutPtr = outCenterPtr + <usize>t * outRowStride;
    for (let o: i32 = 0; o < outDim; o++) {
      const wRowPtr = wPtr + <usize>o * inRowStride;
      const val = load<f64>(bPtr + (<usize>o << 3)) + dotF64Simd(xRowPtr, wRowPtr, inDim);
      store<f64>(cOutPtr + (<usize>o << 3), val);
    }
  }

  const inSliceBytes = <usize>seqLen * inRowStride;
  const outSliceBytes = <usize>seqLen * outRowStride;
  for (let k: i32 = 0; k < m; k++) {
    const inSlicePtr = inGenPtr + <usize>k * inSliceBytes;
    const outSlicePtr = outGenPtr + <usize>k * outSliceBytes;
    for (let t: i32 = 0; t < seqLen; t++) {
      const gRowPtr = inSlicePtr + <usize>t * inRowStride;
      const gOutPtr = outSlicePtr + <usize>t * outRowStride;
      for (let o: i32 = 0; o < outDim; o++) {
        const wRowPtr = wPtr + <usize>o * inRowStride;
        store<f64>(gOutPtr + (<usize>o << 3), dotF64Simd(gRowPtr, wRowPtr, inDim));
      }
    }
  }
}

/** Computes exact per-element L1 half-width radius[idx] = sum_{k=0}^{m-1} |G[k, idx]|. */
export function dzono_radiusL1(genPtr: usize, m: i32, totalElems: i32, outRadPtr: usize): void {
  if (totalElems <= 0) return;
  memory.fill(outRadPtr, 0, <usize>totalElems << 3);
  for (let k: i32 = 0; k < m; k++) {
    const slicePtr = genPtr + (<usize>(k * totalElems) << 3);
    for (let idx: i32 = 0; idx < totalElems; idx++) {
      const outOff = outRadPtr + (<usize>idx << 3);
      store<f64>(outOff, load<f64>(outOff) + Math.abs(load<f64>(slicePtr + (<usize>idx << 3))));
    }
  }
}

/** Computes squared L2 norm of each generator slice `G[k]` of length `sliceLen`. */
export function dzono_genNormsSq(genPtr: usize, m: i32, sliceLen: i32, outNormsSqPtr: usize): void {
  for (let k: i32 = 0; k < m; k++) {
    const slicePtr = genPtr + (<usize>(k * sliceLen) << 3);
    store<f64>(outNormsSqPtr + (<usize>k << 3), dotF64Simd(slicePtr, slicePtr, sliceLen));
  }
}
