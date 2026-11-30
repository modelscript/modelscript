// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/runtime — WebAssembly Linear-Memory Hybrid & DAE Flowpipe Kernels.
 *
 * Provides zero-FFI batch kernels for:
 *   1. `flowpipe_hybrid_guard_slice`: batch linear guard intersection
 *      (`cz_intersect_halfspace` / `cz_intersect_hyperplane`), emptiness check
 *      (`cz_is_empty`), pre/post-jump tight interval bounds (`cz_bounds`), optional
 *      order reduction (`cz_reduce_order`), and affine reset (`cz_linear_map`).
 *   2. `flowpipe_taylor_remainder_step`: conservative linearization / Lagrange and
 *      Mean-Value remainder enclosure combined with `zonotope_linear_transform`,
 *      `zonotope_minkowski_sum`, `zonotope_reduce_girard`, and `zonotope_bounds`.
 */

import { atomicChunkAlloc, atomicChunkFree } from "../core/array";
import {
  cz_a_ptr,
  cz_b_ptr,
  cz_bounds,
  cz_c_ptr,
  cz_center_ptr,
  cz_create,
  cz_d_ptr,
  cz_destroy,
  cz_dim,
  cz_gens_ptr,
  cz_intersect_halfspace,
  cz_intersect_hyperplane,
  cz_is_empty,
  cz_linear_map,
  cz_num_eq,
  cz_num_gens,
  cz_num_ineq,
  cz_reduce_order,
} from "./constrained_zonotope";
import {
  zonotope_bounds,
  zonotope_linear_transform,
  zonotope_minkowski_sum,
  zonotope_reduce_girard,
} from "./zonotope";

@inline
function writeEmptyIntervalBounds(dim: i32, outLoPtr: usize, outHiPtr: usize): void {
  if (outLoPtr == 0 || outHiPtr == 0) return;
  for (let i: i32 = 0; i < dim; i++) {
    const off = (<usize>i) << 3;
    store<f64>(outLoPtr + off, Infinity);
    store<f64>(outHiPtr + off, -Infinity);
  }
}

@inline
function cloneCzHandle(czPtr: usize): usize {
  return cz_create(
    cz_dim(czPtr),
    cz_num_gens(czPtr),
    cz_num_eq(czPtr),
    cz_num_ineq(czPtr),
    cz_center_ptr(czPtr),
    cz_gens_ptr(czPtr),
    cz_a_ptr(czPtr),
    cz_b_ptr(czPtr),
    cz_c_ptr(czPtr),
    cz_d_ptr(czPtr),
  );
}

/**
 * Slices a Constrained Zonotope `czPtr` against a batch of `numGuards` linear guard
 * constraints, checks emptiness, computes pre-jump bounds, applies an optional affine
 * reset map `x^+ = R * x^- + r_0`, and computes post-jump bounds in linear memory.
 *
 * Guard layout:
 *   - `guardsHPtr`: row-major `f64[numGuards * dim]` normals `h_k`
 *   - `guardsGammaPtr`: `f64[numGuards]` thresholds `gamma_k`
 *   - `guardOpsPtr`: optional `u8[numGuards]` (`0` => `h_k^T x <= gamma_k`, `1` => `h_k^T x == gamma_k`); pass `0` for all `<=`
 *
 * Reset layout:
 *   - `resetMatPtr`: optional row-major `f64[outDim * dim]` reset matrix `R`; pass `0` for identity reset (`outDim` defaults to `dim`)
 *   - `resetOffsetPtr`: optional `f64[effOutDim]` constant offset `r_0`; pass `0` for zero offset
 *   - `maxGenerators`: optional generator cap (`> 0` triggers `cz_reduce_order`)
 *
 * Outputs (pass `0` to skip any optional output buffer):
 *   - `outPreLoPtr`, `outPreHiPtr`: `f64[dim]` pre-jump tight bounds after guard slicing
 *   - `outPostLoPtr`, `outPostHiPtr`: `f64[effOutDim]` post-jump tight bounds after reset
 *   - `outCzPtrPtr`: optional `usize*` receiving the post-jump `WasmConstrainedZonotope` handle
 *     (caller owns and must free via `cz_destroy`); if `0`, the handle is destroyed internally.
 *
 * Returns `1` if guard intersection is non-empty, `0` if empty/infeasible, or `-1` on invalid inputs.
 */
export function flowpipe_hybrid_guard_slice(
  czPtr: usize,
  numGuards: i32,
  guardsHPtr: usize,
  guardsGammaPtr: usize,
  guardOpsPtr: usize,
  outDim: i32,
  resetMatPtr: usize,
  resetOffsetPtr: usize,
  maxGenerators: i32,
  outPreLoPtr: usize,
  outPreHiPtr: usize,
  outPostLoPtr: usize,
  outPostHiPtr: usize,
  outCzPtrPtr: usize,
): i32 {
  if (czPtr == 0 || numGuards < 0) return -1;
  const dim = cz_dim(czPtr);
  if (dim <= 0) return -1;
  if (numGuards > 0 && (guardsHPtr == 0 || guardsGammaPtr == 0)) return -1;
  if (resetMatPtr != 0 && outDim <= 0) return -1;

  const effOutDim = resetMatPtr != 0 ? outDim : dim;
  if (outCzPtrPtr != 0) {
    store<usize>(outCzPtrPtr, 0);
  }

  let curCz: usize = cloneCzHandle(czPtr);
  if (curCz == 0) return -1;

  // 1. Batch halfspace / hyperplane guard intersection
  for (let k: i32 = 0; k < numGuards; k++) {
    const hPtr = guardsHPtr + (((<usize>k) * (<usize>dim)) << 3);
    const gamma = load<f64>(guardsGammaPtr + ((<usize>k) << 3));
    const isHyperplane: bool = guardOpsPtr != 0 && load<u8>(guardOpsPtr + (<usize>k)) == 1;

    const nextCz = isHyperplane
      ? cz_intersect_hyperplane(curCz, hPtr, gamma)
      : cz_intersect_halfspace(curCz, hPtr, gamma);
    cz_destroy(curCz);
    if (nextCz == 0) return -1;
    curCz = nextCz;
  }

  // 2. Emptiness check via in-WASM Dutertre-de Moura Simplex
  if (cz_is_empty(curCz) != 0) {
    cz_destroy(curCz);
    writeEmptyIntervalBounds(dim, outPreLoPtr, outPreHiPtr);
    writeEmptyIntervalBounds(effOutDim, outPostLoPtr, outPostHiPtr);
    return 0;
  }

  // 3. Optional order reduction before computing bounds and reset
  if (maxGenerators > 0 && cz_num_gens(curCz) > maxGenerators) {
    const reducedCz = cz_reduce_order(curCz, maxGenerators);
    cz_destroy(curCz);
    if (reducedCz == 0) return -1;
    curCz = reducedCz;
  }

  // 4. Pre-jump tight coordinate bounds after guard intersection
  if (outPreLoPtr != 0 && outPreHiPtr != 0) {
    if (cz_bounds(curCz, outPreLoPtr, outPreHiPtr) == 0) {
      cz_destroy(curCz);
      writeEmptyIntervalBounds(effOutDim, outPostLoPtr, outPostHiPtr);
      return 0;
    }
  }

  // 5. Linear / affine reset map: x^+ = R * x^- + r_0
  let postCz: usize = curCz;
  if (resetMatPtr != 0) {
    postCz = cz_linear_map(curCz, effOutDim, resetMatPtr);
    cz_destroy(curCz);
    if (postCz == 0) return -1;
  }

  if (resetOffsetPtr != 0) {
    const postCenterPtr = cz_center_ptr(postCz);
    if (postCenterPtr != 0) {
      for (let i: i32 = 0; i < effOutDim; i++) {
        const off = (<usize>i) << 3;
        store<f64>(postCenterPtr + off, load<f64>(postCenterPtr + off) + load<f64>(resetOffsetPtr + off));
      }
    }
  }

  // 6. Post-jump tight coordinate bounds
  if (outPostLoPtr != 0 && outPostHiPtr != 0) {
    if (cz_bounds(postCz, outPostLoPtr, outPostHiPtr) == 0) {
      cz_destroy(postCz);
      return 0;
    }
  }

  if (outCzPtrPtr != 0) {
    store<usize>(outCzPtrPtr, postCz);
  } else {
    cz_destroy(postCz);
  }

  return 1;
}

/**
 * Executes one conservative linearization + Taylor/Lagrange remainder zonotope step:
 *   Z_{next} = reduce_girard( Phi * Z (+) Z_{in} (+) [-L, L] )
 *
 * Remainder radius `L_i >= 0` per state `i` combines any supplied bounds:
 *   - Second-order Lagrange Hessian bound (`hessAbsMaxPtr` of `f64[dim * dim * dim]`):
 *       0.5 * |dtScale| * sum_{r, s} |H_{i,r,s}| * delta_r * delta_s
 *   - Mean-Value Jacobian variation bound (`jacDiffPtr` of `f64[dim * dim]`):
 *       |dtScale| * sum_j |J_{i,j}([B]) - J_{i,j}(x^*)| * delta_j
 *   - Explicit additive remainder vector (`remRadPtr` of `f64[dim]`):
 *       |remRad_i|
 * where `delta_j = max(|domLo_j - x^*_j|, |domHi_j - x^*_j|)` over `[domLoPtr, domHiPtr]`
 * (computed via `zonotope_bounds` if either domain pointer is `0`) and `x^*` is `linPointPtr`
 * (or `centerPtr` if `0`).
 *
 * Optional pointers (`0` to skip):
 *   - `inCenterPtr`, `inGensPtr` (`inNumGens == 0` skips generator concatenation)
 *   - `linPointPtr`, `domLoPtr`, `domHiPtr`
 *   - `hessAbsMaxPtr`, `jacDiffPtr`, `remRadPtr`
 *   - `outCenterPtr` (`f64[dim]`), `outGensPtr` (`f64[dim * finalGens]`),
 *     `outLoPtr`, `outHiPtr` (`f64[dim]`), `outRemRadPtr` (`f64[dim]`)
 *
 * If `maxGens > 0`, applies `zonotope_reduce_girard` to cap generator count at `max(maxGens, dim)`.
 * Returns the final generator count (>= 0), or `-1` on invalid arguments / allocation failure.
 */
export function flowpipe_taylor_remainder_step(
  dim: i32,
  numGens: i32,
  centerPtr: usize,
  gensPtr: usize,
  phiMatPtr: usize,
  inNumGens: i32,
  inCenterPtr: usize,
  inGensPtr: usize,
  linPointPtr: usize,
  domLoPtr: usize,
  domHiPtr: usize,
  hessAbsMaxPtr: usize,
  jacDiffPtr: usize,
  remRadPtr: usize,
  dtScale: f64,
  maxGens: i32,
  outCenterPtr: usize,
  outGensPtr: usize,
  outLoPtr: usize,
  outHiPtr: usize,
  outRemRadPtr: usize,
): i32 {
  if (dim <= 0 || numGens < 0 || inNumGens < 0 || centerPtr == 0 || phiMatPtr == 0) return -1;
  if (numGens > 0 && gensPtr == 0) return -1;
  if (inNumGens > 0 && inGensPtr == 0) return -1;

  const vecBytes = (<usize>dim) << 3;
  const boxLoPtr = atomicChunkAlloc(vecBytes as u32) as usize;
  const boxHiPtr = atomicChunkAlloc(vecBytes as u32) as usize;
  const deltaPtr = atomicChunkAlloc(vecBytes as u32) as usize;
  const remVecPtr = atomicChunkAlloc(vecBytes as u32) as usize;
  if (boxLoPtr == 0 || boxHiPtr == 0 || deltaPtr == 0 || remVecPtr == 0) {
    if (boxLoPtr != 0) atomicChunkFree(boxLoPtr);
    if (boxHiPtr != 0) atomicChunkFree(boxHiPtr);
    if (deltaPtr != 0) atomicChunkFree(deltaPtr);
    if (remVecPtr != 0) atomicChunkFree(remVecPtr);
    return -1;
  }

  // 1. Domain enclosure [boxLo, boxHi] and deviation radius delta around x*
  if (domLoPtr != 0 && domHiPtr != 0) {
    memory.copy(boxLoPtr, domLoPtr, vecBytes);
    memory.copy(boxHiPtr, domHiPtr, vecBytes);
  } else {
    zonotope_bounds(dim, numGens, centerPtr, gensPtr, boxLoPtr, boxHiPtr);
  }

  const refPtr = linPointPtr != 0 ? linPointPtr : centerPtr;
  for (let i: i32 = 0; i < dim; i++) {
    const off = (<usize>i) << 3;
    const refVal = load<f64>(refPtr + off);
    const dLo = Math.abs(load<f64>(boxLoPtr + off) - refVal);
    const dHi = Math.abs(load<f64>(boxHiPtr + off) - refVal);
    store<f64>(deltaPtr + off, dLo > dHi ? dLo : dHi);
  }

  // 2. Conservative linearization / Lagrange remainder enclosure
  const absScale = Math.abs(dtScale);
  let hasRem: bool = false;
  for (let i: i32 = 0; i < dim; i++) {
    let rad: f64 = 0.0;

    if (hessAbsMaxPtr != 0) {
      let quad: f64 = 0.0;
      const iBase = (<usize>i) * (<usize>dim) * (<usize>dim);
      for (let r: i32 = 0; r < dim; r++) {
        const dr = load<f64>(deltaPtr + ((<usize>r) << 3));
        if (dr == 0.0) continue;
        const rBase = iBase + (<usize>r) * (<usize>dim);
        for (let s: i32 = 0; s < dim; s++) {
          const ds = load<f64>(deltaPtr + ((<usize>s) << 3));
          const hAbs = Math.abs(load<f64>(hessAbsMaxPtr + ((rBase + (<usize>s)) << 3)));
          quad += hAbs * dr * ds;
        }
      }
      rad += 0.5 * absScale * quad;
    }

    if (jacDiffPtr != 0) {
      let mvt: f64 = 0.0;
      const jRow = (<usize>i) * (<usize>dim);
      for (let j: i32 = 0; j < dim; j++) {
        const dj = load<f64>(deltaPtr + ((<usize>j) << 3));
        const jd = Math.abs(load<f64>(jacDiffPtr + ((jRow + (<usize>j)) << 3)));
        mvt += jd * dj;
      }
      rad += absScale * mvt;
    }

    if (remRadPtr != 0) {
      rad += Math.abs(load<f64>(remRadPtr + ((<usize>i) << 3)));
    }

    store<f64>(remVecPtr + ((<usize>i) << 3), rad);
    if (outRemRadPtr != 0) {
      store<f64>(outRemRadPtr + ((<usize>i) << 3), rad);
    }
    if (rad > 0.0) hasRem = true;
  }

  atomicChunkFree(boxLoPtr);
  atomicChunkFree(boxHiPtr);
  atomicChunkFree(deltaPtr);

  // 3. Allocate ping-pong zonotope buffers sized for worst-case generator count
  const remGens = hasRem ? dim : 0;
  const peakBase = numGens + inNumGens + remGens;
  const peakGens = peakBase > 0 ? peakBase : 1;
  const gensBytes = ((<usize>dim) * (<usize>peakGens)) << 3;

  const cAPtr = atomicChunkAlloc(vecBytes as u32) as usize;
  const cBPtr = atomicChunkAlloc(vecBytes as u32) as usize;
  const gAPtr = atomicChunkAlloc(gensBytes as u32) as usize;
  const gBPtr = atomicChunkAlloc(gensBytes as u32) as usize;
  if (cAPtr == 0 || cBPtr == 0 || gAPtr == 0 || gBPtr == 0) {
    atomicChunkFree(remVecPtr);
    if (cAPtr != 0) atomicChunkFree(cAPtr);
    if (cBPtr != 0) atomicChunkFree(cBPtr);
    if (gAPtr != 0) atomicChunkFree(gAPtr);
    if (gBPtr != 0) atomicChunkFree(gBPtr);
    return -1;
  }

  // 4. Linear map: Z_lin = Phi * Z
  zonotope_linear_transform(
    dim,
    numGens,
    phiMatPtr,
    centerPtr,
    gensPtr != 0 ? gensPtr : gAPtr,
    cAPtr,
    gAPtr,
  );
  let curGens: i32 = numGens;
  let curC: usize = cAPtr;
  let curG: usize = gAPtr;
  let altC: usize = cBPtr;
  let altG: usize = gBPtr;

  // 5. Minkowski sum with input / drift zonotope Z_in
  if (inNumGens > 0 || inCenterPtr != 0) {
    if (inNumGens == 0) {
      for (let i: i32 = 0; i < dim; i++) {
        const off = (<usize>i) << 3;
        store<f64>(curC + off, load<f64>(curC + off) + load<f64>(inCenterPtr + off));
      }
    } else {
      let effInC: usize = inCenterPtr;
      let zeroC: usize = 0;
      if (effInC == 0) {
        zeroC = atomicChunkAlloc(vecBytes as u32) as usize;
        effInC = zeroC;
      }
      zonotope_minkowski_sum(dim, curGens, inNumGens, curC, curG, effInC, inGensPtr, altC, altG);
      if (zeroC != 0) atomicChunkFree(zeroC);
      curGens += inNumGens;
      const tmpC = curC;
      curC = altC;
      altC = tmpC;
      const tmpG = curG;
      curG = altG;
      altG = tmpG;
    }
  }

  // 6. Minkowski sum with diagonal Lagrange/Taylor remainder box
  if (hasRem) {
    const zeroC = atomicChunkAlloc(vecBytes as u32) as usize;
    const remGBytes = ((<usize>dim) * (<usize>dim)) << 3;
    const remGPtr = atomicChunkAlloc(remGBytes as u32) as usize;
    if (zeroC == 0 || remGPtr == 0) {
      if (zeroC != 0) atomicChunkFree(zeroC);
      if (remGPtr != 0) atomicChunkFree(remGPtr);
      atomicChunkFree(remVecPtr);
      atomicChunkFree(cAPtr);
      atomicChunkFree(cBPtr);
      atomicChunkFree(gAPtr);
      atomicChunkFree(gBPtr);
      return -1;
    }
    for (let i: i32 = 0; i < dim; i++) {
      store<f64>(remGPtr + (((<usize>i) * (<usize>dim) + (<usize>i)) << 3), load<f64>(remVecPtr + ((<usize>i) << 3)));
    }
    zonotope_minkowski_sum(dim, curGens, dim, curC, curG, zeroC, remGPtr, altC, altG);
    atomicChunkFree(zeroC);
    atomicChunkFree(remGPtr);
    curGens += dim;
    const tmpC = curC;
    curC = altC;
    altC = tmpC;
    const tmpG = curG;
    curG = altG;
    altG = tmpG;
  }

  atomicChunkFree(remVecPtr);

  // 7. Girard generator order reduction
  let finalGens: i32 = curGens;
  let finalG: usize = curG;
  if (maxGens > 0 && curGens > maxGens) {
    const scratchPtr = atomicChunkAlloc(((<usize>curGens) << 4) as u32) as usize;
    if (scratchPtr == 0) {
      atomicChunkFree(cAPtr);
      atomicChunkFree(cBPtr);
      atomicChunkFree(gAPtr);
      atomicChunkFree(gBPtr);
      return -1;
    }
    finalGens = zonotope_reduce_girard(dim, curGens, maxGens, curG, altG, scratchPtr);
    atomicChunkFree(scratchPtr);
    finalG = altG;
  }

  // 8. Export outputs
  if (outCenterPtr != 0) {
    memory.copy(outCenterPtr, curC, vecBytes);
  }
  if (outGensPtr != 0 && finalGens > 0) {
    memory.copy(outGensPtr, finalG, ((<usize>dim) * (<usize>finalGens)) << 3);
  }
  if (outLoPtr != 0 && outHiPtr != 0) {
    zonotope_bounds(dim, finalGens, curC, finalG, outLoPtr, outHiPtr);
  }

  atomicChunkFree(cAPtr);
  atomicChunkFree(cBPtr);
  atomicChunkFree(gAPtr);
  atomicChunkFree(gBPtr);
  return finalGens;
}
