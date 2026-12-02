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
export class WasmConstrainedZonotope {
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


export { cz_is_empty, cz_bounds, zonotope_reach_steps } from "./constrained_zonotope_lp";
