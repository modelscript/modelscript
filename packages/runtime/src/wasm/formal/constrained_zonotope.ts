// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/runtime — WebAssembly Linear-Memory Constrained Zonotope & Batch Reachability Kernel.
 *
 * Implements zero-FFI linear-memory Constrained Zonotope arithmetic:
 *   CZ = { c + G \xi | ||\xi||_\infty <= 1, A \xi = b, C \xi <= d }
 *
 * Features:
 *   - Flat unmanaged C-ABI representation (`cz_create`, `cz_destroy`, accessors)
 *   - Wrapping-free linear transformation (`cz_linear_map`)
 *   - Exact block-diagonal Minkowski addition (`cz_minkowski_sum`)
 *   - Exact half-space & hyperplane intersection (`cz_intersect_halfspace`, `cz_intersect_hyperplane`)
 *   - Equality-preserving Girard/Giroux order reduction (`cz_reduce_order`)
 *   - Direct in-WASM Dutertre-de Moura feasibility & bounded-LP support maximization
 *     via `WasmSimplexSolver` (`cz_is_empty`, `cz_bounds`)
 *   - Batch linear reachability flowpipe propagation (`zonotope_reach_steps`)
 */

import { atomicChunkAlloc, atomicChunkFree } from "../core/array";
import {
  SIMPLEX_RESULT_INFEASIBLE,
  WasmSimplexSolver,
} from "./simplex";
import {
  zonotope_bounds,
  zonotope_linear_transform,
  zonotope_minkowski_sum,
  zonotope_reduce_girard,
} from "./zonotope";

const CZ_MAGIC: i32 = 0x435a4f4e; // "CZON"

/**
 * Flat unmanaged linear-memory header for a Constrained Zonotope (48 bytes):
 *   - 0..3   (i32): dim (n)
 *   - 4..7   (i32): numGens (p)
 *   - 8..11  (i32): numEq (m_e)
 *   - 12..15 (i32): numIneq (m_i)
 *   - 16..19 (u32): centerPtr -> f64[n]
 *   - 20..23 (u32): gensPtr   -> f64[n * p] (row-major: G[i * p + j])
 *   - 24..27 (u32): aPtr      -> f64[m_e * p] (row-major: A[r * p + j])
 *   - 28..31 (u32): bPtr      -> f64[m_e]
 *   - 32..35 (u32): cPtr      -> f64[m_i * p] (row-major: C[r * p + j])
 *   - 36..39 (u32): dPtr      -> f64[m_i]
 *   - 40..43 (i32): magic     (CZ_MAGIC)
 *   - 44..47 (i32): reserved
 */
@unmanaged
class WasmConstrainedZonotope {
  dim: i32;
  numGens: i32;
  numEq: i32;
  numIneq: i32;
  centerPtr: u32;
  gensPtr: u32;
  aPtr: u32;
  bPtr: u32;
  cPtr: u32;
  dPtr: u32;
  magic: i32;
  reserved: i32;
}

@inline
function allocCzStruct(dim: i32, numGens: i32, numEq: i32, numIneq: i32): usize {
  const ptr = atomicChunkAlloc(offsetof<WasmConstrainedZonotope>() as u32) as usize;
  if (ptr == 0) return 0;
  const cz = changetype<WasmConstrainedZonotope>(ptr);
  cz.dim = dim;
  cz.numGens = numGens;
  cz.numEq = numEq;
  cz.numIneq = numIneq;
  cz.centerPtr = dim > 0 ? atomicChunkAlloc(((<usize>dim) << 3) as u32) : 0;
  cz.gensPtr = dim > 0 && numGens > 0 ? atomicChunkAlloc((((<usize>dim) * (<usize>numGens)) << 3) as u32) : 0;
  cz.aPtr = numEq > 0 && numGens > 0 ? atomicChunkAlloc((((<usize>numEq) * (<usize>numGens)) << 3) as u32) : 0;
  cz.bPtr = numEq > 0 ? atomicChunkAlloc(((<usize>numEq) << 3) as u32) : 0;
  cz.cPtr = numIneq > 0 && numGens > 0 ? atomicChunkAlloc((((<usize>numIneq) * (<usize>numGens)) << 3) as u32) : 0;
  cz.dPtr = numIneq > 0 ? atomicChunkAlloc(((<usize>numIneq) << 3) as u32) : 0;
  cz.magic = CZ_MAGIC;
  cz.reserved = 0;
  return ptr;
}

// ─────────────────────────────────────────────────────────────────────────────
// Lifecycle & Accessors
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Allocates a ConstrainedZonotope in linear memory and optionally copies initial buffers.
 * Any source pointer passed as `0` leaves the corresponding buffer zero-initialized.
 */
export function cz_create(
  dim: i32,
  numGens: i32,
  numEq: i32,
  numIneq: i32,
  centerPtr: usize,
  gensPtr: usize,
  aPtr: usize,
  bPtr: usize,
  cPtr: usize,
  dPtr: usize,
): usize {
  if (dim < 0 || numGens < 0 || numEq < 0 || numIneq < 0) return 0;
  const ptr = allocCzStruct(dim, numGens, numEq, numIneq);
  if (ptr == 0) return 0;
  const cz = changetype<WasmConstrainedZonotope>(ptr);

  if (centerPtr != 0 && cz.centerPtr != 0) {
    memory.copy(cz.centerPtr as usize, centerPtr, (<usize>dim) << 3);
  }
  if (gensPtr != 0 && cz.gensPtr != 0) {
    memory.copy(cz.gensPtr as usize, gensPtr, ((<usize>dim) * (<usize>numGens)) << 3);
  }
  if (aPtr != 0 && cz.aPtr != 0) {
    memory.copy(cz.aPtr as usize, aPtr, ((<usize>numEq) * (<usize>numGens)) << 3);
  }
  if (bPtr != 0 && cz.bPtr != 0) {
    memory.copy(cz.bPtr as usize, bPtr, (<usize>numEq) << 3);
  }
  if (cPtr != 0 && cz.cPtr != 0) {
    memory.copy(cz.cPtr as usize, cPtr, ((<usize>numIneq) * (<usize>numGens)) << 3);
  }
  if (dPtr != 0 && cz.dPtr != 0) {
    memory.copy(cz.dPtr as usize, dPtr, (<usize>numIneq) << 3);
  }

  return ptr;
}

/**
 * Frees a ConstrainedZonotope and all of its owned linear-memory buffers.
 */
export function cz_destroy(czPtr: usize): void {
  if (czPtr == 0) return;
  const cz = changetype<WasmConstrainedZonotope>(czPtr);
  if (cz.centerPtr != 0) atomicChunkFree(cz.centerPtr as usize);
  if (cz.gensPtr != 0) atomicChunkFree(cz.gensPtr as usize);
  if (cz.aPtr != 0) atomicChunkFree(cz.aPtr as usize);
  if (cz.bPtr != 0) atomicChunkFree(cz.bPtr as usize);
  if (cz.cPtr != 0) atomicChunkFree(cz.cPtr as usize);
  if (cz.dPtr != 0) atomicChunkFree(cz.dPtr as usize);
  cz.centerPtr = 0;
  cz.gensPtr = 0;
  cz.aPtr = 0;
  cz.bPtr = 0;
  cz.cPtr = 0;
  cz.dPtr = 0;
  cz.magic = 0;
  atomicChunkFree(czPtr);
}

export function cz_dim(czPtr: usize): i32 {
  if (czPtr == 0) return 0;
  return changetype<WasmConstrainedZonotope>(czPtr).dim;
}

export function cz_num_gens(czPtr: usize): i32 {
  if (czPtr == 0) return 0;
  return changetype<WasmConstrainedZonotope>(czPtr).numGens;
}

export function cz_num_eq(czPtr: usize): i32 {
  if (czPtr == 0) return 0;
  return changetype<WasmConstrainedZonotope>(czPtr).numEq;
}

export function cz_num_ineq(czPtr: usize): i32 {
  if (czPtr == 0) return 0;
  return changetype<WasmConstrainedZonotope>(czPtr).numIneq;
}

export function cz_center_ptr(czPtr: usize): usize {
  if (czPtr == 0) return 0;
  return changetype<WasmConstrainedZonotope>(czPtr).centerPtr as usize;
}

export function cz_gens_ptr(czPtr: usize): usize {
  if (czPtr == 0) return 0;
  return changetype<WasmConstrainedZonotope>(czPtr).gensPtr as usize;
}

export function cz_a_ptr(czPtr: usize): usize {
  if (czPtr == 0) return 0;
  return changetype<WasmConstrainedZonotope>(czPtr).aPtr as usize;
}

export function cz_b_ptr(czPtr: usize): usize {
  if (czPtr == 0) return 0;
  return changetype<WasmConstrainedZonotope>(czPtr).bPtr as usize;
}

export function cz_c_ptr(czPtr: usize): usize {
  if (czPtr == 0) return 0;
  return changetype<WasmConstrainedZonotope>(czPtr).cPtr as usize;
}

export function cz_d_ptr(czPtr: usize): usize {
  if (czPtr == 0) return 0;
  return changetype<WasmConstrainedZonotope>(czPtr).dPtr as usize;
}

@inline
function cloneCz(czPtr: usize): usize {
  const src = changetype<WasmConstrainedZonotope>(czPtr);
  return cz_create(
    src.dim,
    src.numGens,
    src.numEq,
    src.numIneq,
    src.centerPtr as usize,
    src.gensPtr as usize,
    src.aPtr as usize,
    src.bPtr as usize,
    src.cPtr as usize,
    src.dPtr as usize,
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Core Constrained Zonotope Set Operations
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Wrapping-free linear map: CZ' = M * CZ = <M * c, M * G, A, b, C, d>.
 * `matPtr` is row-major `f64[outDim * dim]`.
 * Returns a newly allocated ConstrainedZonotope handle.
 */
export function cz_linear_map(czPtr: usize, outDim: i32, matPtr: usize): usize {
  if (czPtr == 0 || outDim < 0 || (outDim > 0 && matPtr == 0)) return 0;
  const src = changetype<WasmConstrainedZonotope>(czPtr);
  const inDim = src.dim;
  const p = src.numGens;

  const outPtr = allocCzStruct(outDim, p, src.numEq, src.numIneq);
  if (outPtr == 0) return 0;
  const dst = changetype<WasmConstrainedZonotope>(outPtr);

  // Copy constraints unchanged
  if (dst.aPtr != 0 && src.aPtr != 0) {
    memory.copy(dst.aPtr as usize, src.aPtr as usize, ((<usize>src.numEq) * (<usize>p)) << 3);
  }
  if (dst.bPtr != 0 && src.bPtr != 0) {
    memory.copy(dst.bPtr as usize, src.bPtr as usize, (<usize>src.numEq) << 3);
  }
  if (dst.cPtr != 0 && src.cPtr != 0) {
    memory.copy(dst.cPtr as usize, src.cPtr as usize, ((<usize>src.numIneq) * (<usize>p)) << 3);
  }
  if (dst.dPtr != 0 && src.dPtr != 0) {
    memory.copy(dst.dPtr as usize, src.dPtr as usize, (<usize>src.numIneq) << 3);
  }

  const srcC = src.centerPtr as usize;
  const dstC = dst.centerPtr as usize;
  const srcG = src.gensPtr as usize;
  const dstG = dst.gensPtr as usize;

  // Center: c' = M * c
  for (let i: i32 = 0; i < outDim; i++) {
    let sum: f64 = 0.0;
    const rowM = matPtr + (((<usize>i) * (<usize>inDim)) << 3);
    for (let k: i32 = 0; k < inDim; k++) {
      sum += load<f64>(rowM + ((<usize>k) << 3)) * load<f64>(srcC + ((<usize>k) << 3));
    }
    store<f64>(dstC + ((<usize>i) << 3), sum);
  }

  // Generators: G' = M * G
  if (p > 0 && srcG != 0 && dstG != 0) {
    for (let i: i32 = 0; i < outDim; i++) {
      const rowM = matPtr + (((<usize>i) * (<usize>inDim)) << 3);
      const rowDstG = dstG + (((<usize>i) * (<usize>p)) << 3);
      for (let j: i32 = 0; j < p; j++) {
        let sum: f64 = 0.0;
        for (let k: i32 = 0; k < inDim; k++) {
          sum +=
            load<f64>(rowM + ((<usize>k) << 3)) *
            load<f64>(srcG + (((<usize>k) * (<usize>p) + (<usize>j)) << 3));
        }
        store<f64>(rowDstG + ((<usize>j) << 3), sum);
      }
    }
  }

  return outPtr;
}

/**
 * Exact Minkowski addition:
 *   CZ_1 (+) CZ_2 = <c_1 + c_2, [G_1, G_2], diag(A_1, A_2), [b_1; b_2], diag(C_1, C_2), [d_1; d_2]>
 * Returns a newly allocated ConstrainedZonotope handle (or 0 on dimension mismatch).
 */
export function cz_minkowski_sum(cz1Ptr: usize, cz2Ptr: usize): usize {
  if (cz1Ptr == 0 || cz2Ptr == 0) return 0;
  const z1 = changetype<WasmConstrainedZonotope>(cz1Ptr);
  const z2 = changetype<WasmConstrainedZonotope>(cz2Ptr);
  if (z1.dim != z2.dim) return 0;

  const n = z1.dim;
  const p1 = z1.numGens;
  const p2 = z2.numGens;
  const p = p1 + p2;
  const me1 = z1.numEq;
  const me2 = z2.numEq;
  const me = me1 + me2;
  const mi1 = z1.numIneq;
  const mi2 = z2.numIneq;
  const mi = mi1 + mi2;

  const outPtr = allocCzStruct(n, p, me, mi);
  if (outPtr == 0) return 0;
  const dst = changetype<WasmConstrainedZonotope>(outPtr);

  // c = c1 + c2 and G = [G1, G2]
  if (n > 0) {
    const c1 = z1.centerPtr as usize;
    const c2 = z2.centerPtr as usize;
    const dstC = dst.centerPtr as usize;
    for (let i: i32 = 0; i < n; i++) {
      store<f64>(
        dstC + ((<usize>i) << 3),
        load<f64>(c1 + ((<usize>i) << 3)) + load<f64>(c2 + ((<usize>i) << 3)),
      );
    }

    if (p > 0) {
      const g1 = z1.gensPtr as usize;
      const g2 = z2.gensPtr as usize;
      const dstG = dst.gensPtr as usize;
      for (let i: i32 = 0; i < n; i++) {
        const rowOut = dstG + (((<usize>i) * (<usize>p)) << 3);
        if (p1 > 0 && g1 != 0) {
          memory.copy(rowOut, g1 + (((<usize>i) * (<usize>p1)) << 3), (<usize>p1) << 3);
        }
        if (p2 > 0 && g2 != 0) {
          memory.copy(rowOut + ((<usize>p1) << 3), g2 + (((<usize>i) * (<usize>p2)) << 3), (<usize>p2) << 3);
        }
      }
    }
  }

  // Block-diagonal equality constraints: [A1 0; 0 A2], [b1; b2]
  if (me > 0) {
    const dstA = dst.aPtr as usize;
    const dstB = dst.bPtr as usize;
    if (me1 > 0) {
      if (z1.bPtr != 0) {
        memory.copy(dstB, z1.bPtr as usize, (<usize>me1) << 3);
      }
      if (p1 > 0 && z1.aPtr != 0 && dstA != 0) {
        const a1 = z1.aPtr as usize;
        for (let r: i32 = 0; r < me1; r++) {
          memory.copy(
            dstA + (((<usize>r) * (<usize>p)) << 3),
            a1 + (((<usize>r) * (<usize>p1)) << 3),
            (<usize>p1) << 3,
          );
        }
      }
    }
    if (me2 > 0) {
      if (z2.bPtr != 0) {
        memory.copy(dstB + ((<usize>me1) << 3), z2.bPtr as usize, (<usize>me2) << 3);
      }
      if (p2 > 0 && z2.aPtr != 0 && dstA != 0) {
        const a2 = z2.aPtr as usize;
        for (let r: i32 = 0; r < me2; r++) {
          memory.copy(
            dstA + ((((<usize>(me1 + r)) * (<usize>p)) + (<usize>p1)) << 3),
            a2 + (((<usize>r) * (<usize>p2)) << 3),
            (<usize>p2) << 3,
          );
        }
      }
    }
  }

  // Block-diagonal inequality constraints: [C1 0; 0 C2], [d1; d2]
  if (mi > 0) {
    const dstCMat = dst.cPtr as usize;
    const dstD = dst.dPtr as usize;
    if (mi1 > 0) {
      if (z1.dPtr != 0) {
        memory.copy(dstD, z1.dPtr as usize, (<usize>mi1) << 3);
      }
      if (p1 > 0 && z1.cPtr != 0 && dstCMat != 0) {
        const c1Mat = z1.cPtr as usize;
        for (let r: i32 = 0; r < mi1; r++) {
          memory.copy(
            dstCMat + (((<usize>r) * (<usize>p)) << 3),
            c1Mat + (((<usize>r) * (<usize>p1)) << 3),
            (<usize>p1) << 3,
          );
        }
      }
    }
    if (mi2 > 0) {
      if (z2.dPtr != 0) {
        memory.copy(dstD + ((<usize>mi1) << 3), z2.dPtr as usize, (<usize>mi2) << 3);
      }
      if (p2 > 0 && z2.cPtr != 0 && dstCMat != 0) {
        const c2Mat = z2.cPtr as usize;
        for (let r: i32 = 0; r < mi2; r++) {
          memory.copy(
            dstCMat + ((((<usize>(mi1 + r)) * (<usize>p)) + (<usize>p1)) << 3),
            c2Mat + (((<usize>r) * (<usize>p2)) << 3),
            (<usize>p2) << 3,
          );
        }
      }
    }
  }

  return outPtr;
}

/**
 * Exact half-space intersection: CZ \cap { x \in R^n | h^T x <= gamma }.
 * Evaluates (h^T G) \xi <= gamma - h^T c and appends to C, d with zero over-approximation.
 */
export function cz_intersect_halfspace(czPtr: usize, hPtr: usize, gamma: f64): usize {
  if (czPtr == 0 || hPtr == 0) return 0;
  const src = changetype<WasmConstrainedZonotope>(czPtr);
  const n = src.dim;
  const p = src.numGens;
  const me = src.numEq;
  const mi = src.numIneq;

  const outPtr = allocCzStruct(n, p, me, mi + 1);
  if (outPtr == 0) return 0;
  const dst = changetype<WasmConstrainedZonotope>(outPtr);

  if (dst.centerPtr != 0 && src.centerPtr != 0) {
    memory.copy(dst.centerPtr as usize, src.centerPtr as usize, (<usize>n) << 3);
  }
  if (dst.gensPtr != 0 && src.gensPtr != 0) {
    memory.copy(dst.gensPtr as usize, src.gensPtr as usize, ((<usize>n) * (<usize>p)) << 3);
  }
  if (dst.aPtr != 0 && src.aPtr != 0) {
    memory.copy(dst.aPtr as usize, src.aPtr as usize, ((<usize>me) * (<usize>p)) << 3);
  }
  if (dst.bPtr != 0 && src.bPtr != 0) {
    memory.copy(dst.bPtr as usize, src.bPtr as usize, (<usize>me) << 3);
  }
  if (mi > 0) {
    if (dst.cPtr != 0 && src.cPtr != 0) {
      memory.copy(dst.cPtr as usize, src.cPtr as usize, ((<usize>mi) * (<usize>p)) << 3);
    }
    if (dst.dPtr != 0 && src.dPtr != 0) {
      memory.copy(dst.dPtr as usize, src.dPtr as usize, (<usize>mi) << 3);
    }
  }

  const srcC = src.centerPtr as usize;
  const srcG = src.gensPtr as usize;
  let hDotC: f64 = 0.0;
  for (let i: i32 = 0; i < n; i++) {
    hDotC += load<f64>(hPtr + ((<usize>i) << 3)) * load<f64>(srcC + ((<usize>i) << 3));
  }

  if (p > 0 && dst.cPtr != 0) {
    const newRowPtr = (dst.cPtr as usize) + (((<usize>mi) * (<usize>p)) << 3);
    for (let j: i32 = 0; j < p; j++) {
      let hDotG: f64 = 0.0;
      for (let i: i32 = 0; i < n; i++) {
        hDotG +=
          load<f64>(hPtr + ((<usize>i) << 3)) *
          load<f64>(srcG + (((<usize>i) * (<usize>p) + (<usize>j)) << 3));
      }
      store<f64>(newRowPtr + ((<usize>j) << 3), hDotG);
    }
  }

  store<f64>((dst.dPtr as usize) + ((<usize>mi) << 3), gamma - hDotC);
  return outPtr;
}

/**
 * Exact hyperplane intersection: CZ \cap { x \in R^n | h^T x == gamma }.
 * Evaluates (h^T G) \xi == gamma - h^T c and appends to A, b.
 */
export function cz_intersect_hyperplane(czPtr: usize, hPtr: usize, gamma: f64): usize {
  if (czPtr == 0 || hPtr == 0) return 0;
  const src = changetype<WasmConstrainedZonotope>(czPtr);
  const n = src.dim;
  const p = src.numGens;
  const me = src.numEq;
  const mi = src.numIneq;

  const outPtr = allocCzStruct(n, p, me + 1, mi);
  if (outPtr == 0) return 0;
  const dst = changetype<WasmConstrainedZonotope>(outPtr);

  if (dst.centerPtr != 0 && src.centerPtr != 0) {
    memory.copy(dst.centerPtr as usize, src.centerPtr as usize, (<usize>n) << 3);
  }
  if (dst.gensPtr != 0 && src.gensPtr != 0) {
    memory.copy(dst.gensPtr as usize, src.gensPtr as usize, ((<usize>n) * (<usize>p)) << 3);
  }
  if (me > 0) {
    if (dst.aPtr != 0 && src.aPtr != 0) {
      memory.copy(dst.aPtr as usize, src.aPtr as usize, ((<usize>me) * (<usize>p)) << 3);
    }
    if (dst.bPtr != 0 && src.bPtr != 0) {
      memory.copy(dst.bPtr as usize, src.bPtr as usize, (<usize>me) << 3);
    }
  }
  if (dst.cPtr != 0 && src.cPtr != 0) {
    memory.copy(dst.cPtr as usize, src.cPtr as usize, ((<usize>mi) * (<usize>p)) << 3);
  }
  if (dst.dPtr != 0 && src.dPtr != 0) {
    memory.copy(dst.dPtr as usize, src.dPtr as usize, (<usize>mi) << 3);
  }

  const srcC = src.centerPtr as usize;
  const srcG = src.gensPtr as usize;
  let hDotC: f64 = 0.0;
  for (let i: i32 = 0; i < n; i++) {
    hDotC += load<f64>(hPtr + ((<usize>i) << 3)) * load<f64>(srcC + ((<usize>i) << 3));
  }

  if (p > 0 && dst.aPtr != 0) {
    const newRowPtr = (dst.aPtr as usize) + (((<usize>me) * (<usize>p)) << 3);
    for (let j: i32 = 0; j < p; j++) {
      let hDotG: f64 = 0.0;
      for (let i: i32 = 0; i < n; i++) {
        hDotG +=
          load<f64>(hPtr + ((<usize>i) << 3)) *
          load<f64>(srcG + (((<usize>i) * (<usize>p) + (<usize>j)) << 3));
      }
      store<f64>(newRowPtr + ((<usize>j) << 3), hDotG);
    }
  }

  store<f64>((dst.bPtr as usize) + ((<usize>me) << 3), gamma - hDotC);
  return outPtr;
}

/**
 * Reduces generator count to at most `maxGenerators` while preserving soundness:
 *   1. Prioritizes keeping equality-constrained generators first, then descending by L2 norm.
 *   2. Boxes the remaining generators into `dim` diagonal generators.
 *   3. Relaxes constraint rows referencing reduced generators using |A_{r, j}| slack bounds.
 */
export function cz_reduce_order(czPtr: usize, maxGenerators: i32): usize {
  if (czPtr == 0) return 0;
  const src = changetype<WasmConstrainedZonotope>(czPtr);
  const n = src.dim;
  const p = src.numGens;
  const me = src.numEq;
  const mi = src.numIneq;

  if (p <= maxGenerators || maxGenerators <= n || n <= 0) {
    return cloneCz(czPtr);
  }

  const numKeep = maxGenerators - n;
  const newP = numKeep + n;

  // Scratch entries: 16 bytes per generator [norm: f64 (0), idx: i32 (8), inEq: i32 (12)]
  const metricsPtr = atomicChunkAlloc(((<usize>p) << 4) as u32) as usize;
  const srcA = src.aPtr as usize;
  const srcB = src.bPtr as usize;
  const srcCMat = src.cPtr as usize;
  const srcD = src.dPtr as usize;
  const srcG = src.gensPtr as usize;

  for (let j: i32 = 0; j < p; j++) {
    let inEq: i32 = 0;
    for (let r: i32 = 0; r < me; r++) {
      if (Math.abs(load<f64>(srcA + (((<usize>r) * (<usize>p) + (<usize>j)) << 3))) > 1e-15) {
        inEq = 1;
        break;
      }
    }
    let normSq: f64 = 0.0;
    for (let i: i32 = 0; i < n; i++) {
      const val = load<f64>(srcG + (((<usize>i) * (<usize>p) + (<usize>j)) << 3));
      normSq += val * val;
    }
    const entry = metricsPtr + ((<usize>j) << 4);
    store<f64>(entry + 0, Math.sqrt(normSq));
    store<i32>(entry + 8, j);
    store<i32>(entry + 12, inEq);
  }

  // Insertion sort: inEq == 1 first, then descending by L2 norm
  for (let i: i32 = 1; i < p; i++) {
    const keyPtr = metricsPtr + ((<usize>i) << 4);
    const keyNorm = load<f64>(keyPtr + 0);
    const keyIdx = load<i32>(keyPtr + 8);
    const keyInEq = load<i32>(keyPtr + 12);

    let k = i - 1;
    while (k >= 0) {
      const prevPtr = metricsPtr + ((<usize>k) << 4);
      const prevNorm = load<f64>(prevPtr + 0);
      const prevInEq = load<i32>(prevPtr + 12);
      const prevAfterKey =
        prevInEq < keyInEq || (prevInEq == keyInEq && prevNorm < keyNorm);
      if (prevAfterKey) {
        const nextPtr = metricsPtr + ((<usize>(k + 1)) << 4);
        store<f64>(nextPtr + 0, prevNorm);
        store<i32>(nextPtr + 8, load<i32>(prevPtr + 8));
        store<i32>(nextPtr + 12, prevInEq);
        k--;
      } else {
        break;
      }
    }
    const dstEntry = metricsPtr + ((<usize>(k + 1)) << 4);
    store<f64>(dstEntry + 0, keyNorm);
    store<i32>(dstEntry + 8, keyIdx);
    store<i32>(dstEntry + 12, keyInEq);
  }

  // Count how many equality rows remain exact vs relax to 2 inequalities
  let newMe: i32 = 0;
  let newMi: i32 = mi;
  const eqIsRelaxedPtr = me > 0 ? (atomicChunkAlloc((<usize>me) as u32) as usize) : 0;

  for (let r: i32 = 0; r < me; r++) {
    let slack: f64 = 0.0;
    for (let col: i32 = numKeep; col < p; col++) {
      const origJ = load<i32>(metricsPtr + ((<usize>col) << 4) + 8);
      slack += Math.abs(load<f64>(srcA + (((<usize>r) * (<usize>p) + (<usize>origJ)) << 3)));
    }
    if (slack <= 1e-15) {
      store<u8>(eqIsRelaxedPtr + (<usize>r), 0);
      newMe++;
    } else {
      store<u8>(eqIsRelaxedPtr + (<usize>r), 1);
      newMi += 2;
    }
  }

  const outPtr = allocCzStruct(n, newP, newMe, newMi);
  if (outPtr == 0) {
    if (eqIsRelaxedPtr != 0) atomicChunkFree(eqIsRelaxedPtr);
    atomicChunkFree(metricsPtr);
    return 0;
  }
  const dst = changetype<WasmConstrainedZonotope>(outPtr);

  if (src.centerPtr != 0 && dst.centerPtr != 0) {
    memory.copy(dst.centerPtr as usize, src.centerPtr as usize, (<usize>n) << 3);
  }

  // Copy kept generators and condense reduced generators into diagonal box
  const dstG = dst.gensPtr as usize;
  for (let col: i32 = 0; col < numKeep; col++) {
    const origJ = load<i32>(metricsPtr + ((<usize>col) << 4) + 8);
    for (let i: i32 = 0; i < n; i++) {
      const val = load<f64>(srcG + (((<usize>i) * (<usize>p) + (<usize>origJ)) << 3));
      store<f64>(dstG + (((<usize>i) * (<usize>newP) + (<usize>col)) << 3), val);
    }
  }
  for (let i: i32 = 0; i < n; i++) {
    let boxRad: f64 = 0.0;
    for (let col: i32 = numKeep; col < p; col++) {
      const origJ = load<i32>(metricsPtr + ((<usize>col) << 4) + 8);
      boxRad += Math.abs(load<f64>(srcG + (((<usize>i) * (<usize>p) + (<usize>origJ)) << 3)));
    }
    store<f64>(dstG + (((<usize>i) * (<usize>newP) + (<usize>(numKeep + i))) << 3), boxRad);
  }

  // Populate new A, b and relaxed/preserved C, d
  const dstA = dst.aPtr as usize;
  const dstB = dst.bPtr as usize;
  const dstCMat = dst.cPtr as usize;
  const dstD = dst.dPtr as usize;
  let eqCursor: i32 = 0;
  let ineqCursor: i32 = 0;

  for (let r: i32 = 0; r < me; r++) {
    const rhs = load<f64>(srcB + ((<usize>r) << 3));
    if (load<u8>(eqIsRelaxedPtr + (<usize>r)) == 0) {
      for (let k: i32 = 0; k < numKeep; k++) {
        const origJ = load<i32>(metricsPtr + ((<usize>k) << 4) + 8);
        const val = load<f64>(srcA + (((<usize>r) * (<usize>p) + (<usize>origJ)) << 3));
        store<f64>(dstA + (((<usize>eqCursor) * (<usize>newP) + (<usize>k)) << 3), val);
      }
      store<f64>(dstB + ((<usize>eqCursor) << 3), rhs);
      eqCursor++;
    } else {
      let slack: f64 = 0.0;
      for (let col: i32 = numKeep; col < p; col++) {
        const origJ = load<i32>(metricsPtr + ((<usize>col) << 4) + 8);
        slack += Math.abs(load<f64>(srcA + (((<usize>r) * (<usize>p) + (<usize>origJ)) << 3)));
      }
      const posRow = ineqCursor;
      const negRow = ineqCursor + 1;
      for (let k: i32 = 0; k < numKeep; k++) {
        const origJ = load<i32>(metricsPtr + ((<usize>k) << 4) + 8);
        const val = load<f64>(srcA + (((<usize>r) * (<usize>p) + (<usize>origJ)) << 3));
        store<f64>(dstCMat + (((<usize>posRow) * (<usize>newP) + (<usize>k)) << 3), val);
        store<f64>(dstCMat + (((<usize>negRow) * (<usize>newP) + (<usize>k)) << 3), -val);
      }
      store<f64>(dstD + ((<usize>posRow) << 3), rhs + slack);
      store<f64>(dstD + ((<usize>negRow) << 3), -rhs + slack);
      ineqCursor += 2;
    }
  }

  for (let r: i32 = 0; r < mi; r++) {
    const rhs = load<f64>(srcD + ((<usize>r) << 3));
    let slack: f64 = 0.0;
    for (let col: i32 = numKeep; col < p; col++) {
      const origJ = load<i32>(metricsPtr + ((<usize>col) << 4) + 8);
      slack += Math.abs(load<f64>(srcCMat + (((<usize>r) * (<usize>p) + (<usize>origJ)) << 3)));
    }
    for (let k: i32 = 0; k < numKeep; k++) {
      const origJ = load<i32>(metricsPtr + ((<usize>k) << 4) + 8);
      const val = load<f64>(srcCMat + (((<usize>r) * (<usize>p) + (<usize>origJ)) << 3));
      store<f64>(dstCMat + (((<usize>ineqCursor) * (<usize>newP) + (<usize>k)) << 3), val);
    }
    store<f64>(dstD + ((<usize>ineqCursor) << 3), rhs + slack);
    ineqCursor++;
  }

  if (eqIsRelaxedPtr != 0) atomicChunkFree(eqIsRelaxedPtr);
  atomicChunkFree(metricsPtr);
  return outPtr;
}

// ─────────────────────────────────────────────────────────────────────────────
// Direct In-WASM Simplex Feasibility & Support Function Bounds
// ─────────────────────────────────────────────────────────────────────────────

@inline
function checkZeroGenFeasible(cz: WasmConstrainedZonotope): bool {
  const me = cz.numEq;
  const mi = cz.numIneq;
  const bPtr = cz.bPtr as usize;
  const dPtr = cz.dPtr as usize;
  for (let r: i32 = 0; r < me; r++) {
    if (Math.abs(load<f64>(bPtr + ((<usize>r) << 3))) > 1e-9) return false;
  }
  for (let k: i32 = 0; k < mi; k++) {
    if (load<f64>(dPtr + ((<usize>k) << 3)) < -1e-9) return false;
  }
  return true;
}

@inline
function checkFeasibilityDutertreDeMoura(cz: WasmConstrainedZonotope): i32 {
  const p = cz.numGens;
  const me = cz.numEq;
  const mi = cz.numIneq;
  const m = me + mi;

  if (m == 0) return 1; // feasible
  if (p == 0) return checkZeroGenFeasible(cz) ? 1 : 0;

  const solver = new WasmSimplexSolver(m + 1, p + 1);
  solver.initDutertreDeMoura(m, p);

  // Structural bounds: -1 <= xi_j <= 1
  for (let j: i32 = 0; j < p; j++) {
    solver.setBound(j, true, -1.0, 0);
    solver.setBound(j, false, 1.0, 0);
  }

  // Equality rows: A * xi = b => b_i <= s_i <= b_i
  const aPtr = cz.aPtr as usize;
  const bPtr = cz.bPtr as usize;
  for (let i: i32 = 0; i < me; i++) {
    const rowOff = (<usize>i) * (<usize>p);
    for (let j: i32 = 0; j < p; j++) {
      const val = load<f64>(aPtr + ((rowOff + (<usize>j)) << 3));
      if (Math.abs(val) > 1e-15) {
        solver.set(i, j, val);
      }
    }
    const bVal = load<f64>(bPtr + ((<usize>i) << 3));
    const varIdx = p + i;
    solver.setBound(varIdx, true, bVal, 0);
    solver.setBound(varIdx, false, bVal, 0);
  }

  // Inequality rows: C * xi <= d => s_{me + k} <= d_k
  const cMatPtr = cz.cPtr as usize;
  const dPtr = cz.dPtr as usize;
  for (let k: i32 = 0; k < mi; k++) {
    const r = me + k;
    const rowOff = (<usize>k) * (<usize>p);
    for (let j: i32 = 0; j < p; j++) {
      const val = load<f64>(cMatPtr + ((rowOff + (<usize>j)) << 3));
      if (Math.abs(val) > 1e-15) {
        solver.set(r, j, val);
      }
    }
    const dVal = load<f64>(dPtr + ((<usize>k) << 3));
    const varIdx = p + r;
    solver.setBound(varIdx, false, dVal, 0);
  }

  const res = solver.solveDutertreDeMoura(2000);
  // Soundness: only report empty (0) when infeasibility is strictly proven
  return res == SIMPLEX_RESULT_INFEASIBLE ? 0 : 1;
}

/**
 * Checks whether the ConstrainedZonotope is empty (infeasible).
 * Calls `WasmSimplexSolver` Dutertre-de Moura directly in linear memory.
 * Returns `1` if empty (infeasible), `0` if non-empty (feasible).
 */
export function cz_is_empty(czPtr: usize): i32 {
  if (czPtr == 0) return 1;
  const cz = changetype<WasmConstrainedZonotope>(czPtr);
  return checkFeasibilityDutertreDeMoura(cz) == 0 ? 1 : 0;
}

/**
 * Solves Phase II on a restored Phase-I-feasible bounded-LP tableau for objective `wPtr`.
 * Returns `1` and writes optimal value into `outValPtr` on convergence, or `0` on timeout.
 */
function solveBoundedLpPhase2(
  solver: WasmSimplexSolver,
  savedTabPtr: usize,
  savedBasicPtr: usize,
  totalCells: i32,
  numRows: i32,
  numCols: i32,
  numStructuralVars: i32,
  p: i32,
  wPtr: usize,
  zetaScratchPtr: usize,
  outValPtr: usize,
): i32 {
  // Restore Phase-I feasible tableau & basic basis
  for (let idx: i32 = 0; idx < totalCells; idx++) {
    solver.tableau[idx] = load<f64>(savedTabPtr + ((<usize>idx) << 3));
  }
  for (let r: i32 = 0; r < numRows; r++) {
    solver.basic[r] = load<i32>(savedBasicPtr + ((<usize>r) << 2));
  }

  for (let c: i32 = 0; c <= numCols; c++) {
    solver.set(numRows, c, 0.0);
  }
  for (let j: i32 = 0; j < p; j++) {
    solver.set(numRows, j, -load<f64>(wPtr + ((<usize>j) << 3)));
  }

  for (let r: i32 = 0; r < numRows; r++) {
    const bVar = solver.basic[r];
    if (bVar >= 0 && bVar < p) {
      const coeff = solver.get(numRows, bVar);
      if (Math.abs(coeff) > 1e-15) {
        for (let c: i32 = 0; c <= numCols; c++) {
          solver.set(numRows, c, solver.get(numRows, c) - coeff * solver.get(r, c));
        }
      }
    }
  }

  let converged: bool = false;
  let iter: i32 = 0;
  while (iter < 300) {
    iter++;
    let enterCol: i32 = -1;
    let minCost: f64 = -1e-9;
    for (let c: i32 = 0; c < numStructuralVars; c++) {
      const cost = solver.get(numRows, c);
      if (cost < minCost) {
        minCost = cost;
        enterCol = c;
      }
    }
    if (enterCol == -1) {
      converged = true;
      break;
    }

    let leaveRow: i32 = -1;
    let minRatio: f64 = Infinity;
    for (let r: i32 = 0; r < numRows; r++) {
      const coeff = solver.get(r, enterCol);
      if (solver.basic[r] >= numStructuralVars && Math.abs(coeff) > 1e-9) {
        minRatio = 0.0;
        leaveRow = r;
        break;
      }
      if (coeff > 1e-9) {
        const rhs = solver.get(r, numCols);
        const ratio = (rhs > 0.0 ? rhs : 0.0) / coeff;
        if (ratio < minRatio - 1e-12) {
          minRatio = ratio;
          leaveRow = r;
        }
      }
    }
    if (leaveRow == -1) break;
    solver.pivot(leaveRow, enterCol);
  }

  if (!converged) return 0;

  for (let j: i32 = 0; j < p; j++) {
    store<f64>(zetaScratchPtr + ((<usize>j) << 3), 0.0);
  }
  for (let r: i32 = 0; r < numRows; r++) {
    const bVar = solver.basic[r];
    if (bVar >= 0 && bVar < p) {
      let v = solver.get(r, numCols);
      if (v < 0.0) v = 0.0;
      else if (v > 2.0) v = 2.0;
      store<f64>(zetaScratchPtr + ((<usize>bVar) << 3), v);
    }
  }

  let optVal: f64 = 0.0;
  for (let j: i32 = 0; j < p; j++) {
    const zj = load<f64>(zetaScratchPtr + ((<usize>j) << 3));
    optVal += load<f64>(wPtr + ((<usize>j) << 3)) * (zj - 1.0);
  }
  store<f64>(outValPtr, optVal);
  return 1;
}

/**
 * Computes tight coordinate axis-aligned interval bounds [outLoPtr[i], outHiPtr[i]]
 * for `i = 0 .. dim - 1` using `WasmSimplexSolver` directly in linear memory.
 *
 * Returns `1` if feasible (bounds written to `outLoPtr`, `outHiPtr`),
 * or `0` if empty/infeasible (writes `[Infinity, -Infinity]` per coordinate).
 */
export function cz_bounds(czPtr: usize, outLoPtr: usize, outHiPtr: usize): i32 {
  if (czPtr == 0 || outLoPtr == 0 || outHiPtr == 0) return 0;
  const cz = changetype<WasmConstrainedZonotope>(czPtr);
  const n = cz.dim;
  const p = cz.numGens;
  const me = cz.numEq;
  const mi = cz.numIneq;

  if (n <= 0) return 1;

  const cPtr = cz.centerPtr as usize;
  const gPtr = cz.gensPtr as usize;

  // Unconstrained fast path: analytical zonotope interval hull
  if (me == 0 && mi == 0) {
    zonotope_bounds(n, p, cPtr, gPtr, outLoPtr, outHiPtr);
    return 1;
  }

  // Zero-generator constrained fast path
  if (p == 0) {
    if (!checkZeroGenFeasible(cz)) {
      for (let i: i32 = 0; i < n; i++) {
        store<f64>(outLoPtr + ((<usize>i) << 3), Infinity);
        store<f64>(outHiPtr + ((<usize>i) << 3), -Infinity);
      }
      return 0;
    }
    for (let i: i32 = 0; i < n; i++) {
      const ci = load<f64>(cPtr + ((<usize>i) << 3));
      store<f64>(outLoPtr + ((<usize>i) << 3), ci);
      store<f64>(outHiPtr + ((<usize>i) << 3), ci);
    }
    return 1;
  }

  // 1. Exact Dutertre-de Moura feasibility check in linear memory
  if (checkFeasibilityDutertreDeMoura(cz) == 0) {
    for (let i: i32 = 0; i < n; i++) {
      store<f64>(outLoPtr + ((<usize>i) << 3), Infinity);
      store<f64>(outHiPtr + ((<usize>i) << 3), -Infinity);
    }
    return 0;
  }

  // 2. Build shifted bounded-LP tableau once (zeta_j = xi_j + 1 in [0, 2])
  const aPtr = cz.aPtr as usize;
  const bPtr = cz.bPtr as usize;
  const cMatPtr = cz.cPtr as usize;
  const dPtr = cz.dPtr as usize;

  const bPrimePtr = me > 0 ? (atomicChunkAlloc(((<usize>me) << 3) as u32) as usize) : 0;
  const dPrimePtr = mi > 0 ? (atomicChunkAlloc(((<usize>mi) << 3) as u32) as usize) : 0;

  for (let i: i32 = 0; i < me; i++) {
    let sumA: f64 = 0.0;
    const rowOff = (<usize>i) * (<usize>p);
    for (let j: i32 = 0; j < p; j++) {
      sumA += load<f64>(aPtr + ((rowOff + (<usize>j)) << 3));
    }
    store<f64>(bPrimePtr + ((<usize>i) << 3), load<f64>(bPtr + ((<usize>i) << 3)) + sumA);
  }

  for (let k: i32 = 0; k < mi; k++) {
    let sumC: f64 = 0.0;
    const rowOff = (<usize>k) * (<usize>p);
    for (let j: i32 = 0; j < p; j++) {
      sumC += load<f64>(cMatPtr + ((rowOff + (<usize>j)) << 3));
    }
    store<f64>(dPrimePtr + ((<usize>k) << 3), load<f64>(dPtr + ((<usize>k) << 3)) + sumC);
  }

  const numRows = me + mi + p;
  const numStructuralVars = p + mi + p;
  const rowNeedsArtPtr = atomicChunkAlloc((<usize>numRows) as u32) as usize;
  const artColIdxPtr = atomicChunkAlloc(((<usize>numRows) << 2) as u32) as usize;

  let numArtificial: i32 = 0;
  for (let i: i32 = 0; i < me; i++) {
    store<u8>(rowNeedsArtPtr + (<usize>i), 1);
  }
  for (let k: i32 = 0; k < mi; k++) {
    if (load<f64>(dPrimePtr + ((<usize>k) << 3)) < -1e-9) {
      store<u8>(rowNeedsArtPtr + (<usize>(me + k)), 1);
    }
  }
  for (let r: i32 = 0; r < numRows; r++) {
    if (load<u8>(rowNeedsArtPtr + (<usize>r)) != 0) {
      store<i32>(artColIdxPtr + ((<usize>r) << 2), numStructuralVars + numArtificial);
      numArtificial++;
    } else {
      store<i32>(artColIdxPtr + ((<usize>r) << 2), -1);
    }
  }

  const numCols = numStructuralVars + numArtificial;
  const solver = new WasmSimplexSolver(numRows + 2, numCols + 2);
  solver.initTableau(numRows, numCols);

  // Fill equality rows
  for (let i: i32 = 0; i < me; i++) {
    let rhs = load<f64>(bPrimePtr + ((<usize>i) << 3));
    let sign: f64 = 1.0;
    if (rhs < -1e-9) {
      sign = -1.0;
      rhs = -rhs;
    }
    const rowOff = (<usize>i) * (<usize>p);
    for (let j: i32 = 0; j < p; j++) {
      solver.set(i, j, sign * load<f64>(aPtr + ((rowOff + (<usize>j)) << 3)));
    }
    solver.set(i, numCols, rhs > 0.0 ? rhs : 0.0);
    const aCol = load<i32>(artColIdxPtr + ((<usize>i) << 2));
    solver.set(i, aCol, 1.0);
    solver.basic[i] = aCol;
  }

  // Fill inequality rows
  for (let k: i32 = 0; k < mi; k++) {
    const r = me + k;
    const sCol = p + k;
    const rhs = load<f64>(dPrimePtr + ((<usize>k) << 3));
    const rowOff = (<usize>k) * (<usize>p);
    if (rhs >= -1e-9) {
      for (let j: i32 = 0; j < p; j++) {
        solver.set(r, j, load<f64>(cMatPtr + ((rowOff + (<usize>j)) << 3)));
      }
      solver.set(r, sCol, 1.0);
      solver.set(r, numCols, rhs > 0.0 ? rhs : 0.0);
      solver.basic[r] = sCol;
    } else {
      for (let j: i32 = 0; j < p; j++) {
        solver.set(r, j, -load<f64>(cMatPtr + ((rowOff + (<usize>j)) << 3)));
      }
      solver.set(r, sCol, -1.0);
      solver.set(r, numCols, -rhs);
      const aCol = load<i32>(artColIdxPtr + ((<usize>r) << 2));
      solver.set(r, aCol, 1.0);
      solver.basic[r] = aCol;
    }
  }

  // Fill upper bound rows: zeta_j + u_j = 2
  for (let j: i32 = 0; j < p; j++) {
    const r = me + mi + j;
    const uCol = p + mi + j;
    solver.set(r, j, 1.0);
    solver.set(r, uCol, 1.0);
    solver.set(r, numCols, 2.0);
    solver.basic[r] = uCol;
  }

  // Phase I feasibility
  let phase1Failed: bool = false;
  let phase1TimedOut: bool = false;
  if (numArtificial > 0) {
    for (let r: i32 = 0; r < numRows; r++) {
      if (load<u8>(rowNeedsArtPtr + (<usize>r)) != 0) {
        for (let c: i32 = 0; c < numStructuralVars; c++) {
          solver.set(numRows, c, solver.get(numRows, c) - solver.get(r, c));
        }
        solver.set(numRows, numCols, solver.get(numRows, numCols) - solver.get(r, numCols));
      }
    }

    let iter: i32 = 0;
    while (iter < 200) {
      iter++;
      let enterCol: i32 = -1;
      let minCost: f64 = -1e-9;
      for (let c: i32 = 0; c < numStructuralVars; c++) {
        const cost = solver.get(numRows, c);
        if (cost < minCost) {
          minCost = cost;
          enterCol = c;
        }
      }
      if (enterCol == -1) break;

      let leaveRow: i32 = -1;
      let minRatio: f64 = Infinity;
      for (let r: i32 = 0; r < numRows; r++) {
        const coeff = solver.get(r, enterCol);
        if (coeff > 1e-9) {
          const rhs = solver.get(r, numCols);
          const ratio = (rhs > 0.0 ? rhs : 0.0) / coeff;
          if (ratio < minRatio - 1e-12) {
            minRatio = ratio;
            leaveRow = r;
          }
        }
      }
      if (leaveRow == -1) break;
      solver.pivot(leaveRow, enterCol);
      if (iter == 200) phase1TimedOut = true;
    }

    if (solver.get(numRows, numCols) < -1e-5) {
      phase1Failed = true;
    } else {
      // Pivot out zero-level artificial variables remaining in basis
      for (let r: i32 = 0; r < numRows; r++) {
        if (solver.basic[r] >= numStructuralVars) {
          let enterCol: i32 = -1;
          let maxAbs: f64 = 1e-9;
          for (let c: i32 = 0; c < numStructuralVars; c++) {
            const absVal = Math.abs(solver.get(r, c));
            if (absVal > maxAbs) {
              maxAbs = absVal;
              enterCol = c;
            }
          }
          if (enterCol != -1) {
            solver.pivot(r, enterCol);
          }
        }
      }
    }
  }

  if (bPrimePtr != 0) atomicChunkFree(bPrimePtr);
  if (dPrimePtr != 0) atomicChunkFree(dPrimePtr);
  atomicChunkFree(rowNeedsArtPtr);
  atomicChunkFree(artColIdxPtr);

  if (phase1Failed && !phase1TimedOut) {
    for (let i: i32 = 0; i < n; i++) {
      store<f64>(outLoPtr + ((<usize>i) << 3), Infinity);
      store<f64>(outHiPtr + ((<usize>i) << 3), -Infinity);
    }
    return 0;
  }

  if (phase1Failed && phase1TimedOut) {
    // Sound fallback: analytical zonotope enclosure
    zonotope_bounds(n, p, cPtr, gPtr, outLoPtr, outHiPtr);
    return 1;
  }

  // Snapshot Phase-I feasible tableau & basis for O(1) reuse across 2*n coordinate directions
  const totalCells = (numRows + 1) * (numCols + 1);
  const savedTabPtr = atomicChunkAlloc(((<usize>totalCells) << 3) as u32) as usize;
  const savedBasicPtr = atomicChunkAlloc(((<usize>numRows) << 2) as u32) as usize;
  const wPtr = atomicChunkAlloc(((<usize>p) << 3) as u32) as usize;
  const zetaPtr = atomicChunkAlloc(((<usize>p) << 3) as u32) as usize;
  const outOptPtr = atomicChunkAlloc(8) as usize;

  for (let idx: i32 = 0; idx < totalCells; idx++) {
    store<f64>(savedTabPtr + ((<usize>idx) << 3), solver.tableau[idx]);
  }
  for (let r: i32 = 0; r < numRows; r++) {
    store<i32>(savedBasicPtr + ((<usize>r) << 2), solver.basic[r]);
  }

  for (let i: i32 = 0; i < n; i++) {
    const ci = load<f64>(cPtr + ((<usize>i) << 3));
    const rowOff = (<usize>i) * (<usize>p);
    let radFallback: f64 = 0.0;
    for (let j: i32 = 0; j < p; j++) {
      const gij = load<f64>(gPtr + ((rowOff + (<usize>j)) << 3));
      store<f64>(wPtr + ((<usize>j) << 3), gij);
      radFallback += Math.abs(gij);
    }

    if (radFallback <= 1e-15) {
      store<f64>(outLoPtr + ((<usize>i) << 3), ci);
      store<f64>(outHiPtr + ((<usize>i) << 3), ci);
      continue;
    }

    let hiVal: f64 = ci + radFallback;
    if (
      solveBoundedLpPhase2(
        solver,
        savedTabPtr,
        savedBasicPtr,
        totalCells,
        numRows,
        numCols,
        numStructuralVars,
        p,
        wPtr,
        zetaPtr,
        outOptPtr,
      ) == 1
    ) {
      hiVal = ci + load<f64>(outOptPtr);
    }

    // Negate w for lower bound (-w^T xi)
    for (let j: i32 = 0; j < p; j++) {
      store<f64>(wPtr + ((<usize>j) << 3), -load<f64>(wPtr + ((<usize>j) << 3)));
    }

    let loVal: f64 = ci - radFallback;
    if (
      solveBoundedLpPhase2(
        solver,
        savedTabPtr,
        savedBasicPtr,
        totalCells,
        numRows,
        numCols,
        numStructuralVars,
        p,
        wPtr,
        zetaPtr,
        outOptPtr,
      ) == 1
    ) {
      loVal = ci - load<f64>(outOptPtr);
    }

    store<f64>(outLoPtr + ((<usize>i) << 3), loVal < hiVal ? loVal : hiVal);
    store<f64>(outHiPtr + ((<usize>i) << 3), loVal > hiVal ? loVal : hiVal);
  }

  atomicChunkFree(savedTabPtr);
  atomicChunkFree(savedBasicPtr);
  atomicChunkFree(wPtr);
  atomicChunkFree(zetaPtr);
  atomicChunkFree(outOptPtr);
  return 1;
}

// ─────────────────────────────────────────────────────────────────────────────
// Batch Flowpipe Propagation Kernel (`zonotope_reach_steps`)
// ─────────────────────────────────────────────────────────────────────────────

@inline
function matInfNorm(n: i32, cols: i32, matPtr: usize): f64 {
  let maxRowSum: f64 = 0.0;
  for (let i: i32 = 0; i < n; i++) {
    let rowSum: f64 = 0.0;
    const rowOff = (<usize>i) * (<usize>cols);
    for (let j: i32 = 0; j < cols; j++) {
      rowSum += Math.abs(load<f64>(matPtr + ((rowOff + (<usize>j)) << 3)));
    }
    if (rowSum > maxRowSum) maxRowSum = rowSum;
  }
  return maxRowSum;
}

@inline
function matMulSq(n: i32, aPtr: usize, bPtr: usize, outPtr: usize): void {
  for (let i: i32 = 0; i < n; i++) {
    const aRow = (<usize>i) * (<usize>n);
    const cRow = (<usize>i) * (<usize>n);
    for (let j: i32 = 0; j < n; j++) {
      let sum: f64 = 0.0;
      for (let k: i32 = 0; k < n; k++) {
        sum +=
          load<f64>(aPtr + ((aRow + (<usize>k)) << 3)) *
          load<f64>(bPtr + (((<usize>k) * (<usize>n) + (<usize>j)) << 3));
      }
      store<f64>(outPtr + ((cRow + (<usize>j)) << 3), sum);
    }
  }
}

@inline
function matMulRect(rowsA: i32, colsA: i32, colsB: i32, aPtr: usize, bPtr: usize, outPtr: usize): void {
  for (let i: i32 = 0; i < rowsA; i++) {
    const aRow = (<usize>i) * (<usize>colsA);
    const cRow = (<usize>i) * (<usize>colsB);
    for (let j: i32 = 0; j < colsB; j++) {
      let sum: f64 = 0.0;
      for (let k: i32 = 0; k < colsA; k++) {
        sum +=
          load<f64>(aPtr + ((aRow + (<usize>k)) << 3)) *
          load<f64>(bPtr + (((<usize>k) * (<usize>colsB) + (<usize>j)) << 3));
      }
      store<f64>(outPtr + ((cRow + (<usize>j)) << 3), sum);
    }
  }
}

@inline
function appendDiagBoxGenerators(
  dim: i32,
  curNumGens: i32,
  gensPtr: usize,
  radius: f64,
  scratchRowPtr: usize,
): i32 {
  const newNumGens = curNumGens + dim;
  // Re-pack existing rows from stride curNumGens to stride newNumGens (in reverse row order or via scratch)
  for (let i: i32 = dim - 1; i >= 0; i--) {
    const srcRow = gensPtr + (((<usize>i) * (<usize>curNumGens)) << 3);
    const dstRow = gensPtr + (((<usize>i) * (<usize>newNumGens)) << 3);
    if (curNumGens > 0) {
      memory.copy(scratchRowPtr, srcRow, (<usize>curNumGens) << 3);
      memory.copy(dstRow, scratchRowPtr, (<usize>curNumGens) << 3);
    }
    for (let d: i32 = 0; d < dim; d++) {
      store<f64>(dstRow + ((<usize>(curNumGens + d)) << 3), i == d ? radius : 0.0);
    }
  }
  return newNumGens;
}

/**
 * Batch continuous linear reachability flowpipe propagation kernel in WebAssembly linear memory:
 *   \dot{x}(t) = A x(t) + B u(t),  x(0) \in Z_0,  u(t) \in U
 *
 * Computes matrix exponential `exp(A * dt)` and input integral `\Psi(A, dt)` via Taylor expansion
 * with rigorous truncation remainder bounds, then runs `numSteps` iterations of:
 *   1. Homogeneous linear map `exp(A * dt) * Z_k`
 *   2. Minkowski sum with `\Psi * B * U` and norm-scaled truncation error boxes
 *   3. Girard (2005) generator order reduction capping generators at `maxOrder * dim`
 *   4. Per-step interval enclosures (`outLoPtr`, `outHiPtr`, size `(numSteps + 1) * dim` f64s)
 *   5. Optional continuous time-interval curvature tubes (`outTubeLoPtr`, `outTubeHiPtr`,
 *      size `numSteps * dim` f64s; pass `0` to skip)
 *
 * Optionally writes the final zonotope (`outFinalCenterPtr`: `dim` f64s, `outFinalGensPtr`:
 * `dim * finalNumGens` f64s; pass `0` to skip) and returns `finalNumGens` (>= 0), or -1 on error.
 */
export function zonotope_reach_steps(
  dim: i32,
  aMatPtr: usize,
  inputDim: i32,
  bMatPtr: usize,
  initCenterPtr: usize,
  initGensPtr: usize,
  initNumGens: i32,
  uCenterPtr: usize,
  uGensPtr: usize,
  uNumGens: i32,
  dt: f64,
  numSteps: i32,
  maxOrder: i32,
  expansionOrder: i32,
  outLoPtr: usize,
  outHiPtr: usize,
  outTubeLoPtr: usize,
  outTubeHiPtr: usize,
  outFinalCenterPtr: usize,
  outFinalGensPtr: usize,
): i32 {
  if (dim <= 0 || numSteps < 0 || aMatPtr == 0 || initCenterPtr == 0 || initNumGens < 0) {
    return -1;
  }
  if (initNumGens > 0 && initGensPtr == 0) return -1;

  const ord = expansionOrder >= 1 ? expansionOrder : 6;
  const maxOrd = maxOrder >= 1 ? maxOrder : 5;
  const maxGens = maxOrd * dim;

  if (numSteps == 0) {
    if (outLoPtr != 0 && outHiPtr != 0) {
      zonotope_bounds(dim, initNumGens, initCenterPtr, initGensPtr, outLoPtr, outHiPtr);
    }
    if (outFinalCenterPtr != 0) {
      memory.copy(outFinalCenterPtr, initCenterPtr, (<usize>dim) << 3);
    }
    if (outFinalGensPtr != 0 && initNumGens > 0) {
      memory.copy(outFinalGensPtr, initGensPtr, ((<usize>dim) * (<usize>initNumGens)) << 3);
    }
    return initNumGens;
  }

  // 1. Matrix exponential exp(A * dt) and integral Psi(A, dt) + remainder bounds
  const nnBytes = ((<usize>dim) * (<usize>dim)) << 3;
  const mPtr = atomicChunkAlloc(nnBytes as u32) as usize;
  const expMPtr = atomicChunkAlloc(nnBytes as u32) as usize;
  const psiMPtr = atomicChunkAlloc(nnBytes as u32) as usize;
  const termPtr = atomicChunkAlloc(nnBytes as u32) as usize;
  const tmpMatPtr = atomicChunkAlloc(nnBytes as u32) as usize;

  for (let i: i32 = 0; i < dim; i++) {
    for (let j: i32 = 0; j < dim; j++) {
      const idx = ((<usize>i) * (<usize>dim) + (<usize>j)) << 3;
      const aVal = load<f64>(aMatPtr + idx);
      store<f64>(mPtr + idx, dt * aVal);
      const idVal: f64 = i == j ? 1.0 : 0.0;
      store<f64>(expMPtr + idx, idVal);
      store<f64>(psiMPtr + idx, dt * idVal);
      store<f64>(termPtr + idx, idVal);
    }
  }

  for (let k: i32 = 1; k <= ord; k++) {
    matMulSq(dim, termPtr, mPtr, tmpMatPtr);
    const invK: f64 = 1.0 / (k as f64);
    const psiScale: f64 = dt / ((k + 1) as f64);
    const nn = dim * dim;
    for (let idx: i32 = 0; idx < nn; idx++) {
      const off = (<usize>idx) << 3;
      const tVal = load<f64>(tmpMatPtr + off) * invK;
      store<f64>(termPtr + off, tVal);
      store<f64>(expMPtr + off, load<f64>(expMPtr + off) + tVal);
      store<f64>(psiMPtr + off, load<f64>(psiMPtr + off) + tVal * psiScale);
    }
  }

  const normM = matInfNorm(dim, dim, mPtr);
  let factExp: f64 = 1.0;
  for (let k: i32 = 1; k <= ord + 1; k++) {
    factExp *= k as f64;
  }
  const expNormM = Math.exp(normM);
  const ratioExp = normM / ((ord + 2) as f64);
  const factorExp = ratioExp < 1.0 ? Math.min(expNormM, 1.0 / (1.0 - ratioExp)) : expNormM;
  const powNorm = Math.pow(normM, (ord + 1) as f64);
  const remainderNorm = (powNorm / factExp) * factorExp;

  const factPsi = factExp * ((ord + 2) as f64);
  const ratioPsi = normM / ((ord + 3) as f64);
  const factorPsi = ratioPsi < 1.0 ? Math.min(expNormM, 1.0 / (1.0 - ratioPsi)) : expNormM;
  const psiRemainderNorm = ((Math.abs(dt) * powNorm) / factPsi) * factorPsi;

  // Curvature constants (if continuous tube output requested)
  const wantTube = outTubeLoPtr != 0 && outTubeHiPtr != 0;
  let normA: f64 = 0.0;
  let normA2: f64 = 0.0;
  if (wantTube) {
    normA = matInfNorm(dim, dim, aMatPtr);
    matMulSq(dim, aMatPtr, aMatPtr, tmpMatPtr);
    normA2 = matInfNorm(dim, dim, tmpMatPtr);
  }

  atomicChunkFree(mPtr);
  atomicChunkFree(termPtr);
  atomicChunkFree(tmpMatPtr);

  // 2. Precompute input set Z_in = Psi * (B * U) (+) truncBox
  const hasInput = inputDim > 0 && bMatPtr != 0 && uCenterPtr != 0;
  let inCenterPtr: usize = 0;
  let inGensPtr: usize = 0;
  let inNumGens: i32 = 0;
  let normB: f64 = 0.0;
  let normAB: f64 = 0.0;
  let maxUNorm: f64 = 0.0;

  if (hasInput) {
    const uGensCount = uNumGens > 0 && uGensPtr != 0 ? uNumGens : 0;
    const buCenterPtr = atomicChunkAlloc(((<usize>dim) << 3) as u32) as usize;
    const buGensPtr =
      uGensCount > 0 ? (atomicChunkAlloc((((<usize>dim) * (<usize>uGensCount)) << 3) as u32) as usize) : 0;

    // BU = B * U
    for (let i: i32 = 0; i < dim; i++) {
      let sum: f64 = 0.0;
      const bRow = (<usize>i) * (<usize>inputDim);
      for (let k: i32 = 0; k < inputDim; k++) {
        sum += load<f64>(bMatPtr + ((bRow + (<usize>k)) << 3)) * load<f64>(uCenterPtr + ((<usize>k) << 3));
      }
      store<f64>(buCenterPtr + ((<usize>i) << 3), sum);
    }
    if (uGensCount > 0) {
      matMulRect(dim, inputDim, uGensCount, bMatPtr, uGensPtr, buGensPtr);
    }

    // Bounds of U and BU
    const tmpLo = atomicChunkAlloc(((<usize>(dim > inputDim ? dim : inputDim)) << 3) as u32) as usize;
    const tmpHi = atomicChunkAlloc(((<usize>(dim > inputDim ? dim : inputDim)) << 3) as u32) as usize;

    zonotope_bounds(inputDim, uGensCount, uCenterPtr, uGensPtr, tmpLo, tmpHi);
    for (let k: i32 = 0; k < inputDim; k++) {
      const m = Math.max(
        Math.abs(load<f64>(tmpLo + ((<usize>k) << 3))),
        Math.abs(load<f64>(tmpHi + ((<usize>k) << 3))),
      );
      if (m > maxUNorm) maxUNorm = m;
    }

    zonotope_bounds(dim, uGensCount, buCenterPtr, buGensPtr, tmpLo, tmpHi);
    let maxBUNorm: f64 = 0.0;
    for (let i: i32 = 0; i < dim; i++) {
      const m = Math.max(
        Math.abs(load<f64>(tmpLo + ((<usize>i) << 3))),
        Math.abs(load<f64>(tmpHi + ((<usize>i) << 3))),
      );
      if (m > maxBUNorm) maxBUNorm = m;
    }
    atomicChunkFree(tmpLo);
    atomicChunkFree(tmpHi);

    const inputTruncRadius = psiRemainderNorm * maxBUNorm;
    const maxInGens = uGensCount + dim;
    inCenterPtr = atomicChunkAlloc(((<usize>dim) << 3) as u32) as usize;
    inGensPtr = maxInGens > 0 ? (atomicChunkAlloc((((<usize>dim) * (<usize>maxInGens)) << 3) as u32) as usize) : 0;

    zonotope_linear_transform(dim, uGensCount, psiMPtr, buCenterPtr, buGensPtr, inCenterPtr, inGensPtr);
    inNumGens = uGensCount;

    if (inputTruncRadius > 1e-15) {
      const rowTmp = uGensCount > 0 ? (atomicChunkAlloc(((<usize>uGensCount) << 3) as u32) as usize) : 0;
      inNumGens = appendDiagBoxGenerators(dim, inNumGens, inGensPtr, inputTruncRadius, rowTmp);
      if (rowTmp != 0) atomicChunkFree(rowTmp);
    }

    atomicChunkFree(buCenterPtr);
    if (buGensPtr != 0) atomicChunkFree(buGensPtr);

    if (wantTube) {
      normB = matInfNorm(dim, inputDim, bMatPtr);
      const abPtr = atomicChunkAlloc((((<usize>dim) * (<usize>inputDim)) << 3) as u32) as usize;
      matMulRect(dim, dim, inputDim, aMatPtr, bMatPtr, abPtr);
      normAB = matInfNorm(dim, inputDim, abPtr);
      atomicChunkFree(abPtr);
    }
  }

  atomicChunkFree(psiMPtr);

  // 3. Allocate working zonotope ping-pong buffers sized for worst-case peak generator count
  const peakBase = initNumGens > maxGens ? initNumGens : maxGens;
  const peakGens = peakBase + inNumGens + dim + 1;
  const vecBytes = (<usize>dim) << 3;
  const gensBytes = ((<usize>dim) * (<usize>peakGens)) << 3;

  const curCenterPtr = atomicChunkAlloc(vecBytes as u32) as usize;
  const nextCenterPtr = atomicChunkAlloc(vecBytes as u32) as usize;
  const tmpCenterPtr = atomicChunkAlloc(vecBytes as u32) as usize;

  const curGensPtr = atomicChunkAlloc(gensBytes as u32) as usize;
  const nextGensPtr = atomicChunkAlloc(gensBytes as u32) as usize;
  const tmpGensPtr = atomicChunkAlloc(gensBytes as u32) as usize;

  const girardScratchPtr = atomicChunkAlloc(((<usize>peakGens) << 4) as u32) as usize;
  const rowScratchPtr = atomicChunkAlloc(((<usize>peakGens) << 3) as u32) as usize;
  const prevLoPtr = atomicChunkAlloc(vecBytes as u32) as usize;
  const prevHiPtr = atomicChunkAlloc(vecBytes as u32) as usize;
  const stepLoBufPtr = atomicChunkAlloc(vecBytes as u32) as usize;
  const stepHiBufPtr = atomicChunkAlloc(vecBytes as u32) as usize;

  memory.copy(curCenterPtr, initCenterPtr, vecBytes);
  if (initNumGens > 0) {
    memory.copy(curGensPtr, initGensPtr, ((<usize>dim) * (<usize>initNumGens)) << 3);
  }
  let curNumGens = initNumGens;

  // Step 0 bounds
  zonotope_bounds(dim, curNumGens, curCenterPtr, curGensPtr, prevLoPtr, prevHiPtr);
  if (outLoPtr != 0 && outHiPtr != 0) {
    memory.copy(outLoPtr, prevLoPtr, vecBytes);
    memory.copy(outHiPtr, prevHiPtr, vecBytes);
  }

  let rK: f64 = 0.0;
  for (let i: i32 = 0; i < dim; i++) {
    const m = Math.max(
      Math.abs(load<f64>(prevLoPtr + ((<usize>i) << 3))),
      Math.abs(load<f64>(prevHiPtr + ((<usize>i) << 3))),
    );
    if (m > rK) rK = m;
  }

  // 4. Batch time-step propagation loop
  for (let step: i32 = 0; step < numSteps; step++) {
    // 4a. Homogeneous step: nextZ = expM * curZ
    zonotope_linear_transform(
      dim,
      curNumGens,
      expMPtr,
      curCenterPtr,
      curGensPtr,
      nextCenterPtr,
      nextGensPtr,
    );
    let nextNumGens = curNumGens;

    // 4b. Input Minkowski sum: nextZ = nextZ (+) Z_in
    if (hasInput) {
      zonotope_minkowski_sum(
        dim,
        nextNumGens,
        inNumGens,
        nextCenterPtr,
        nextGensPtr,
        inCenterPtr,
        inGensPtr,
        tmpCenterPtr,
        tmpGensPtr,
      );
      nextNumGens += inNumGens;
      memory.copy(nextCenterPtr, tmpCenterPtr, vecBytes);
      if (nextNumGens > 0) {
        memory.copy(nextGensPtr, tmpGensPtr, ((<usize>dim) * (<usize>nextNumGens)) << 3);
      }
    }

    // 4c. State truncation remainder box
    const stateTruncRadius = remainderNorm * rK;
    if (stateTruncRadius > 1e-15) {
      nextNumGens = appendDiagBoxGenerators(
        dim,
        nextNumGens,
        nextGensPtr,
        stateTruncRadius,
        rowScratchPtr,
      );
    }

    // 4d. Girard generator order reduction
    memory.copy(curCenterPtr, nextCenterPtr, vecBytes);
    if (nextNumGens > maxGens) {
      curNumGens = zonotope_reduce_girard(
        dim,
        nextNumGens,
        maxGens,
        nextGensPtr,
        curGensPtr,
        girardScratchPtr,
      );
    } else {
      if (nextNumGens > 0) {
        memory.copy(curGensPtr, nextGensPtr, ((<usize>dim) * (<usize>nextNumGens)) << 3);
      }
      curNumGens = nextNumGens;
    }

    // 4e. Bounds at step + 1
    zonotope_bounds(dim, curNumGens, curCenterPtr, curGensPtr, stepLoBufPtr, stepHiBufPtr);
    if (outLoPtr != 0 && outHiPtr != 0) {
      const stepOff = ((<usize>(step + 1)) * (<usize>dim)) << 3;
      memory.copy(outLoPtr + stepOff, stepLoBufPtr, vecBytes);
      memory.copy(outHiPtr + stepOff, stepHiBufPtr, vecBytes);
    }

    let rNext: f64 = 0.0;
    for (let i: i32 = 0; i < dim; i++) {
      const m = Math.max(
        Math.abs(load<f64>(stepLoBufPtr + ((<usize>i) << 3))),
        Math.abs(load<f64>(stepHiBufPtr + ((<usize>i) << 3))),
      );
      if (m > rNext) rNext = m;
    }

    // 4f. Continuous time-interval curvature enclosure R_{[t_k, t_{k+1}]}
    if (wantTube) {
      const gronwall = Math.exp(normA * dt) * (rK + dt * normB * maxUNorm);
      const rTube = Math.max(rK, Math.max(rNext, gronwall));
      const curvRadius = ((dt * dt) / 8.0) * (normA2 * rTube + normAB * maxUNorm);
      const tubeOff = ((<usize>step) * (<usize>dim)) << 3;
      for (let i: i32 = 0; i < dim; i++) {
        const idxOff = (<usize>i) << 3;
        const tLo =
          Math.min(load<f64>(prevLoPtr + idxOff), load<f64>(stepLoBufPtr + idxOff)) - curvRadius;
        const tHi =
          Math.max(load<f64>(prevHiPtr + idxOff), load<f64>(stepHiBufPtr + idxOff)) + curvRadius;
        store<f64>(outTubeLoPtr + tubeOff + idxOff, tLo);
        store<f64>(outTubeHiPtr + tubeOff + idxOff, tHi);
      }
    }

    memory.copy(prevLoPtr, stepLoBufPtr, vecBytes);
    memory.copy(prevHiPtr, stepHiBufPtr, vecBytes);
    rK = rNext;
  }

  // 5. Optional final zonotope export
  if (outFinalCenterPtr != 0) {
    memory.copy(outFinalCenterPtr, curCenterPtr, vecBytes);
  }
  if (outFinalGensPtr != 0 && curNumGens > 0) {
    memory.copy(outFinalGensPtr, curGensPtr, ((<usize>dim) * (<usize>curNumGens)) << 3);
  }

  // Cleanup
  atomicChunkFree(expMPtr);
  if (inCenterPtr != 0) atomicChunkFree(inCenterPtr);
  if (inGensPtr != 0) atomicChunkFree(inGensPtr);
  atomicChunkFree(curCenterPtr);
  atomicChunkFree(nextCenterPtr);
  atomicChunkFree(tmpCenterPtr);
  atomicChunkFree(curGensPtr);
  atomicChunkFree(nextGensPtr);
  atomicChunkFree(tmpGensPtr);
  atomicChunkFree(girardScratchPtr);
  atomicChunkFree(rowScratchPtr);
  atomicChunkFree(prevLoPtr);
  atomicChunkFree(prevHiPtr);
  atomicChunkFree(stepLoBufPtr);
  atomicChunkFree(stepHiBufPtr);

  return curNumGens;
}
