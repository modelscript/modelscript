// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/runtime — High-Performance Constrained Zonotope (CZ) Arithmetic.
 *
 * Implements:
 *   CZ = { c + G \xi | ||\xi||_\infty <= 1, A \xi = b, C \xi <= d }
 *
 * Features:
 *   - Exact half-space intersection (zero geometric over-approximation)
 *   - Wrapping-free linear transformations M * CZ
 *   - Exact Minkowski addition CZ_1 \oplus CZ_2
 *   - Bounding interval hull extraction via linear optimization / support function
 *   - Giroux-style constraint propagation and generator reduction
 *
 * Academic Citations:
 *   - Scott, J. K., Raimondo, D. M., Marseglia, G. R., & Braatz, R. D. (2016).
 *     "Constrained zonotopes: A new tool for set-based estimation and fault detection."
 *     Automatica, 69, pp. 126–136. DOI: 10.1016/j.automatica.2016.02.036.
 *   - Girard, A. (2005). "Reachability of uncertain linear systems using zonotopes."
 *     In Hybrid Systems: Computation and Control (HSCC 2005), LNCS 3414, pp. 291–305.
 *     Springer. DOI: 10.1007/978-3-540-31954-2_19.
 *   - Althoff, M., Stursberg, O., & Buss, M. (2008). "Reachability analysis of non-linear
 *     systems with uncertain parameters using conservative polynomialization."
 *     In 47th IEEE Conference on Decision and Control (CDC '08), pp. 4044–4050.
 *
 * ModelScript Architectural Rationale:
 *   Standard zonotopes are closed under affine transformations and Minkowski addition, but
 *   intersecting a standard zonotope with a guard condition or safety invariant forces an
 *   over-approximating enclosure, causing rapid explosion of reach sets. Constrained zonotopes
 *   incorporate equality and inequality restrictions on generator factors, achieving exact closure
 *   under half-space intersection with zero geometric over-approximation. In ModelScript, they
 *   represent flowpipe reachable sets across hybrid mode switches and certified 3D CAD clearance checks.
 *
 * Modifications:
 *   - Pure TypeScript implementation interoperable with WebAssembly vector layouts.
 *   - Giroux-style order-reduction heuristics to bound generator count growth during extended flowpipes.
 *   - Support function maximization using bounded Simplex to extract tight bounding boxes.
 *   - Directly feeds the dynamic 3D CAD spatial collision pipeline (`dynamic-clearance.ts`).
 */

import { WasmScratchPool, type WasmMemoryHost, type WasmScratchScope } from "@modelscript/solve";
import { getDefaultWasmExports } from "../dae/wasm_dae.js";
import { Interval } from "./wasm_interval.js";
import { Zonotope } from "./wasm_zonotope.js";

interface CzWasmExports extends WasmMemoryHost {
  cz_create?: (
    dim: number,
    numGens: number,
    numEq: number,
    numIneq: number,
    centerPtr: number,
    gensPtr: number,
    aPtr: number,
    bPtr: number,
    cPtr: number,
    dPtr: number,
  ) => number;
  cz_destroy?: (czPtr: number) => void;
  cz_dim?: (czPtr: number) => number;
  cz_num_gens?: (czPtr: number) => number;
  cz_num_eq?: (czPtr: number) => number;
  cz_num_ineq?: (czPtr: number) => number;
  cz_center_ptr?: (czPtr: number) => number;
  cz_gens_ptr?: (czPtr: number) => number;
  cz_a_ptr?: (czPtr: number) => number;
  cz_b_ptr?: (czPtr: number) => number;
  cz_c_ptr?: (czPtr: number) => number;
  cz_d_ptr?: (czPtr: number) => number;
  cz_linear_map?: (czPtr: number, outDim: number, matPtr: number) => number;
  cz_minkowski_sum?: (cz1Ptr: number, cz2Ptr: number) => number;
  cz_intersect_halfspace?: (czPtr: number, hPtr: number, gamma: number) => number;
  cz_is_empty?: (czPtr: number) => number;
  cz_bounds?: (czPtr: number, outLoPtr: number, outHiPtr: number) => number;
}

const _czScratchPools = new WeakMap<object, WasmScratchPool>();
function getCzPool(wasm: CzWasmExports): WasmScratchPool | null {
  if (
    typeof wasm.atomicChunkAlloc !== "function" &&
    typeof wasm.arena_alloc !== "function" &&
    typeof wasm._malloc !== "function" &&
    typeof wasm.malloc !== "function" &&
    typeof wasm.__new !== "function"
  ) {
    return null;
  }
  let pool = _czScratchPools.get(wasm);
  if (!pool) {
    pool = new WasmScratchPool(wasm, 65536);
    _czScratchPools.set(wasm, pool);
  }
  return pool;
}

function getCzWasmExports(): CzWasmExports | null {
  try {
    return (getDefaultWasmExports() as CzWasmExports | null) ?? null;
  } catch {
    return null;
  }
}

function packWasmCz(
  cz: ConstrainedZonotope,
  wasm: CzWasmExports,
  scope: WasmScratchScope,
  includeGeometry = true,
): number {
  if (typeof wasm.cz_create !== "function") return 0;
  const n = cz.dim;
  const p = cz.numGenerators;
  const me = cz.A.length;
  const mi = cz.C.length;

  const cSlice = includeGeometry && n > 0 ? scope.allocF64(n) : null;
  const gSlice = includeGeometry && n > 0 && p > 0 ? scope.allocF64(n * p) : null;
  const aSlice = me > 0 && p > 0 ? scope.allocF64(me * p) : null;
  const bSlice = me > 0 ? scope.allocF64(me) : null;
  const cMatSlice = mi > 0 && p > 0 ? scope.allocF64(mi * p) : null;
  const dSlice = mi > 0 ? scope.allocF64(mi) : null;

  if (cSlice) {
    const cv = cSlice.view();
    for (let i = 0; i < n; i++) cv[i] = cz.center[i] ?? 0;
  }
  if (gSlice) {
    const gv = gSlice.view();
    for (let i = 0; i < n; i++) {
      for (let j = 0; j < p; j++) {
        gv[i * p + j] = cz.generators[j]?.[i] ?? 0;
      }
    }
  }
  if (aSlice) {
    const av = aSlice.view();
    for (let r = 0; r < me; r++) {
      const row = cz.A[r]!;
      const off = r * p;
      for (let j = 0; j < p; j++) av[off + j] = row[j] ?? 0;
    }
  }
  if (bSlice) {
    const bv = bSlice.view();
    for (let r = 0; r < me; r++) bv[r] = cz.b[r] ?? 0;
  }
  if (cMatSlice) {
    const cmv = cMatSlice.view();
    for (let r = 0; r < mi; r++) {
      const row = cz.C[r]!;
      const off = r * p;
      for (let j = 0; j < p; j++) cmv[off + j] = row[j] ?? 0;
    }
  }
  if (dSlice) {
    const dv = dSlice.view();
    for (let r = 0; r < mi; r++) dv[r] = cz.d[r] ?? 0;
  }

  return wasm.cz_create(
    n,
    p,
    me,
    mi,
    cSlice ? cSlice.ptr : 0,
    gSlice ? gSlice.ptr : 0,
    aSlice ? aSlice.ptr : 0,
    bSlice ? bSlice.ptr : 0,
    cMatSlice ? cMatSlice.ptr : 0,
    dSlice ? dSlice.ptr : 0,
  );
}

function readWasmCz(wasm: CzWasmExports, czPtr: number): ConstrainedZonotope | null {
  if (
    !czPtr ||
    typeof wasm.cz_dim !== "function" ||
    typeof wasm.cz_num_gens !== "function" ||
    typeof wasm.cz_num_eq !== "function" ||
    typeof wasm.cz_num_ineq !== "function" ||
    typeof wasm.cz_center_ptr !== "function" ||
    typeof wasm.cz_gens_ptr !== "function" ||
    typeof wasm.cz_a_ptr !== "function" ||
    typeof wasm.cz_b_ptr !== "function" ||
    typeof wasm.cz_c_ptr !== "function" ||
    typeof wasm.cz_d_ptr !== "function"
  ) {
    return null;
  }

  const n = wasm.cz_dim(czPtr);
  const p = wasm.cz_num_gens(czPtr);
  const me = wasm.cz_num_eq(czPtr);
  const mi = wasm.cz_num_ineq(czPtr);

  const buf = wasm.memory.buffer as ArrayBuffer;
  const cPtr = wasm.cz_center_ptr(czPtr);
  const gPtr = wasm.cz_gens_ptr(czPtr);
  const aPtr = wasm.cz_a_ptr(czPtr);
  const bPtr = wasm.cz_b_ptr(czPtr);
  const cMatPtr = wasm.cz_c_ptr(czPtr);
  const dPtr = wasm.cz_d_ptr(czPtr);

  const center = n > 0 && cPtr ? Array.from(new Float64Array(buf, cPtr, n)) : new Array<number>(n).fill(0);

  const generators: number[][] = Array.from({ length: p }, () => new Array<number>(n).fill(0));
  if (n > 0 && p > 0 && gPtr) {
    const gv = new Float64Array(buf, gPtr, n * p);
    for (let j = 0; j < p; j++) {
      const col = generators[j]!;
      for (let i = 0; i < n; i++) {
        col[i] = gv[i * p + j]!;
      }
    }
  }

  const A: number[][] = [];
  if (me > 0) {
    const av = p > 0 && aPtr ? new Float64Array(buf, aPtr, me * p) : null;
    for (let r = 0; r < me; r++) {
      const row = new Array<number>(p).fill(0);
      if (av) {
        const off = r * p;
        for (let j = 0; j < p; j++) row[j] = av[off + j]!;
      }
      A.push(row);
    }
  }
  const b = me > 0 && bPtr ? Array.from(new Float64Array(buf, bPtr, me)) : new Array<number>(me).fill(0);

  const C: number[][] = [];
  if (mi > 0) {
    const cmv = p > 0 && cMatPtr ? new Float64Array(buf, cMatPtr, mi * p) : null;
    for (let r = 0; r < mi; r++) {
      const row = new Array<number>(p).fill(0);
      if (cmv) {
        const off = r * p;
        for (let j = 0; j < p; j++) row[j] = cmv[off + j]!;
      }
      C.push(row);
    }
  }
  const d = mi > 0 && dPtr ? Array.from(new Float64Array(buf, dPtr, mi)) : new Array<number>(mi).fill(0);

  return new ConstrainedZonotope(center, generators, A, b, C, d);
}

export class ConstrainedZonotope {
  /**
   * @param center - Center vector c \in R^n
   * @param generators - Matrix G \in R^{n \times p} represented as array of column vectors
   * @param A - Equality constraint matrix A \in R^{m_e \times p}
   * @param b - Equality constraint vector b \in R^{m_e}
   * @param C - Inequality constraint matrix C \in R^{m_i \times p}
   * @param d - Inequality constraint vector d \in R^{m_i}
   */
  constructor(
    public center: number[],
    public generators: number[][], // p column vectors of length n
    public A: number[][] = [], // m_e rows of length p
    public b: number[] = [],
    public C: number[][] = [], // m_i rows of length p
    public d: number[] = [],
  ) {}

  public get dim(): number {
    return this.center.length;
  }

  public get numGenerators(): number {
    return this.generators.length;
  }

  public clone(): ConstrainedZonotope {
    return new ConstrainedZonotope(
      [...this.center],
      this.generators.map((g) => [...g]),
      this.A.map((row) => [...row]),
      [...this.b],
      this.C.map((row) => [...row]),
      [...this.d],
    );
  }

  /**
   * Constructs a Constrained Zonotope from a standard unconstrained Zonotope.
   */
  public static fromZonotope(z: Zonotope): ConstrainedZonotope {
    return new ConstrainedZonotope(
      [...z.center],
      z.generators.map((g) => [...g]),
    );
  }

  /**
   * Linear map: CZ' = M * CZ = <M*c, [M*g_0, ..., M*g_{p-1}], A, b, C, d>
   * Computed with ZERO wrapping effect.
   */
  public linearMap(M: number[][]): ConstrainedZonotope {
    const outDim = M.length;
    const inDim = this.dim;

    const wasm = getCzWasmExports();
    const pool = wasm && typeof wasm.cz_linear_map === "function" ? getCzPool(wasm) : null;
    if (
      wasm &&
      pool &&
      typeof wasm.cz_create === "function" &&
      typeof wasm.cz_linear_map === "function" &&
      typeof wasm.cz_destroy === "function" &&
      outDim > 0 &&
      inDim > 0
    ) {
      const scope = pool.scope();
      let czPtr = 0;
      let outPtr = 0;
      try {
        const matSlice = scope.allocF64(outDim * inDim);
        czPtr = packWasmCz(this, wasm, scope, true);
        if (czPtr) {
          const matView = matSlice.view();
          for (let i = 0; i < outDim; i++) {
            const row = M[i]!;
            const off = i * inDim;
            for (let j = 0; j < inDim; j++) matView[off + j] = row[j] ?? 0;
          }
          outPtr = wasm.cz_linear_map(czPtr, outDim, matSlice.ptr);
          if (outPtr) {
            const mapped = readWasmCz(wasm, outPtr);
            if (mapped) return mapped;
          }
        }
      } catch {
        // Fallback to TS
      } finally {
        if (outPtr) wasm.cz_destroy(outPtr);
        if (czPtr) wasm.cz_destroy(czPtr);
        scope.dispose();
      }
    }

    // Center = M * c
    const newCenter = new Array<number>(outDim).fill(0);
    for (let i = 0; i < outDim; i++) {
      let sum = 0;
      for (let j = 0; j < inDim; j++) {
        sum += (M[i]![j] ?? 0) * (this.center[j] ?? 0);
      }
      newCenter[i] = sum;
    }

    // Generators = M * G
    const newGenerators: number[][] = [];
    for (let p = 0; p < this.numGenerators; p++) {
      const g = this.generators[p]!;
      const newG = new Array<number>(outDim).fill(0);
      for (let i = 0; i < outDim; i++) {
        let sum = 0;
        for (let j = 0; j < inDim; j++) {
          sum += (M[i]![j] ?? 0) * (g[j] ?? 0);
        }
        newG[i] = sum;
      }
      newGenerators.push(newG);
    }

    return new ConstrainedZonotope(
      newCenter,
      newGenerators,
      this.A.map((r) => [...r]),
      [...this.b],
      this.C.map((r) => [...r]),
      [...this.d],
    );
  }

  /**
   * Exact halfspace intersection: CZ \cap { x \in R^n | h^T x <= gamma }.
   * Evaluates h^T (c + G \xi) <= gamma  =>  (h^T G) \xi <= gamma - h^T c.
   * Appends this linear constraint directly to matrix C with ZERO over-approximation!
   */
  public intersectHalfspace(h: number[], gamma: number): ConstrainedZonotope {
    const n = this.dim;
    const wasm = getCzWasmExports();
    const pool = wasm && typeof wasm.cz_intersect_halfspace === "function" ? getCzPool(wasm) : null;
    if (
      wasm &&
      pool &&
      typeof wasm.cz_create === "function" &&
      typeof wasm.cz_intersect_halfspace === "function" &&
      typeof wasm.cz_destroy === "function" &&
      n > 0
    ) {
      const scope = pool.scope();
      let czPtr = 0;
      let outPtr = 0;
      try {
        const hSlice = scope.allocF64(n);
        czPtr = packWasmCz(this, wasm, scope, true);
        if (czPtr) {
          const hv = hSlice.view();
          for (let i = 0; i < n; i++) hv[i] = h[i] ?? 0;
          outPtr = wasm.cz_intersect_halfspace(czPtr, hSlice.ptr, gamma);
          if (outPtr) {
            const intersected = readWasmCz(wasm, outPtr);
            if (intersected) return intersected;
          }
        }
      } catch {
        // Fallback to TS
      } finally {
        if (outPtr) wasm.cz_destroy(outPtr);
        if (czPtr) wasm.cz_destroy(czPtr);
        scope.dispose();
      }
    }

    const p = this.numGenerators;
    const row = new Array<number>(p).fill(0);

    let hDotC = 0;
    for (let i = 0; i < this.dim; i++) {
      hDotC += (h[i] ?? 0) * (this.center[i] ?? 0);
    }

    for (let j = 0; j < p; j++) {
      let hDotG = 0;
      const g = this.generators[j]!;
      for (let i = 0; i < this.dim; i++) {
        hDotG += (h[i] ?? 0) * (g[i] ?? 0);
      }
      row[j] = hDotG;
    }

    const bound = gamma - hDotC;

    const newCZ = this.clone();
    newCZ.C.push(row);
    newCZ.d.push(bound);
    return newCZ;
  }

  /**
   * Exact hyperplane intersection (guard surface): CZ \cap { x \in R^n | h^T x == gamma }.
   */
  public intersectHyperplane(h: number[], gamma: number): ConstrainedZonotope {
    const p = this.numGenerators;
    const row = new Array<number>(p).fill(0);

    let hDotC = 0;
    for (let i = 0; i < this.dim; i++) {
      hDotC += (h[i] ?? 0) * (this.center[i] ?? 0);
    }

    for (let j = 0; j < p; j++) {
      let hDotG = 0;
      const g = this.generators[j]!;
      for (let i = 0; i < this.dim; i++) {
        hDotG += (h[i] ?? 0) * (g[i] ?? 0);
      }
      row[j] = hDotG;
    }

    const bound = gamma - hDotC;

    const newCZ = this.clone();
    newCZ.A.push(row);
    newCZ.b.push(bound);
    return newCZ;
  }

  /**
   * Exact Minkowski addition: CZ_1 \oplus CZ_2 = <c_1 + c_2, [G_1, G_2], diag(A_1, A_2), [b_1; b_2], diag(C_1, C_2), [d_1; d_2]>.
   * Computed with ZERO geometric over-approximation!
   */
  public minkowskiSum(other: ConstrainedZonotope): ConstrainedZonotope {
    if (this.dim !== other.dim) {
      throw new Error(`Dimension mismatch in Minkowski addition: ${this.dim} != ${other.dim}`);
    }

    const n = this.dim;
    const wasm = getCzWasmExports();
    const pool = wasm && typeof wasm.cz_minkowski_sum === "function" ? getCzPool(wasm) : null;
    if (
      wasm &&
      pool &&
      typeof wasm.cz_create === "function" &&
      typeof wasm.cz_minkowski_sum === "function" &&
      typeof wasm.cz_destroy === "function" &&
      n > 0
    ) {
      const scope = pool.scope();
      let cz1Ptr = 0;
      let cz2Ptr = 0;
      let outPtr = 0;
      try {
        cz1Ptr = packWasmCz(this, wasm, scope, true);
        cz2Ptr = packWasmCz(other, wasm, scope, true);
        if (cz1Ptr && cz2Ptr) {
          outPtr = wasm.cz_minkowski_sum(cz1Ptr, cz2Ptr);
          if (outPtr) {
            const sum = readWasmCz(wasm, outPtr);
            if (sum) return sum;
          }
        }
      } catch {
        // Fallback to TS
      } finally {
        if (outPtr) wasm.cz_destroy(outPtr);
        if (cz2Ptr) wasm.cz_destroy(cz2Ptr);
        if (cz1Ptr) wasm.cz_destroy(cz1Ptr);
        scope.dispose();
      }
    }

    const p1 = this.numGenerators;
    const p2 = other.numGenerators;

    const newCenter = new Array<number>(n);
    for (let i = 0; i < n; i++) {
      newCenter[i] = (this.center[i] ?? 0) + (other.center[i] ?? 0);
    }

    const newGenerators = [...this.generators.map((g) => [...g]), ...other.generators.map((g) => [...g])];

    // Block diagonal equality constraints: [A1 0; 0 A2] * [xi1; xi2] = [b1; b2]
    const newA: number[][] = [];
    for (const r1 of this.A) {
      newA.push([...r1, ...new Array<number>(p2).fill(0)]);
    }
    for (const r2 of other.A) {
      newA.push([...new Array<number>(p1).fill(0), ...r2]);
    }
    const newB = [...this.b, ...other.b];

    // Block diagonal inequality constraints: [C1 0; 0 C2] * [xi1; xi2] <= [d1; d2]
    const newC: number[][] = [];
    for (const r1 of this.C) {
      newC.push([...r1, ...new Array<number>(p2).fill(0)]);
    }
    for (const r2 of other.C) {
      newC.push([...new Array<number>(p1).fill(0), ...r2]);
    }
    const newD = [...this.d, ...other.d];

    return new ConstrainedZonotope(newCenter, newGenerators, newA, newB, newC, newD);
  }

  /**
   * Evaluates the support function along direction v \in R^n:
   *   \sigma(v, CZ) = \sup_{x \in CZ} v^T x = v^T c + \sup_{||\xi||_\infty <= 1, A\xi=b, C\xi<=d} (v^T G) \xi
   * Returns null if the constrained zonotope is empty / infeasible.
   */
  public supportFunction(direction: number[]): number | null {
    const p = this.numGenerators;
    let vDotC = 0;
    for (let i = 0; i < this.dim; i++) {
      vDotC += (direction[i] ?? 0) * (this.center[i] ?? 0);
    }

    if (p === 0) {
      return vDotC;
    }

    // Objective vector in generator space: w = v^T G \in R^p
    const w = new Array<number>(p).fill(0);
    for (let j = 0; j < p; j++) {
      let sum = 0;
      const g = this.generators[j]!;
      for (let i = 0; i < this.dim; i++) {
        sum += (direction[i] ?? 0) * (g[i] ?? 0);
      }
      w[j] = sum;
    }

    // Fast path: unconstrained zonotope
    if (this.A.length === 0 && this.C.length === 0) {
      let maxVal = 0;
      for (let j = 0; j < p; j++) {
        maxVal += Math.abs(w[j]!);
      }
      return vDotC + maxVal;
    }

    // Exact bounded Simplex LP solve
    const res = solveBoundedLp(w, this.A, this.b, this.C, this.d);
    if (res.status === "INFEASIBLE") {
      return null;
    }
    if (res.status === "TIMEOUT") {
      let maxVal = 0;
      for (let j = 0; j < p; j++) {
        maxVal += Math.abs(w[j]!);
      }
      return vDotC + maxVal;
    }
    return vDotC + res.value;
  }

  /**
   * Checks if the constrained zonotope contains at least one feasible point (non-empty).
   */
  public isFeasible(): boolean {
    if (this.A.length === 0 && this.C.length === 0) {
      return true;
    }

    const wasm = getCzWasmExports();
    const pool = wasm && typeof wasm.cz_is_empty === "function" ? getCzPool(wasm) : null;
    if (
      wasm &&
      pool &&
      typeof wasm.cz_create === "function" &&
      typeof wasm.cz_is_empty === "function" &&
      typeof wasm.cz_destroy === "function"
    ) {
      const scope = pool.scope();
      let czPtr = 0;
      try {
        czPtr = packWasmCz(this, wasm, scope, false);
        if (czPtr) {
          return wasm.cz_is_empty(czPtr) === 0;
        }
      } catch {
        // Fallback to TS simplex
      } finally {
        if (czPtr) wasm.cz_destroy(czPtr);
        scope.dispose();
      }
    }

    const zeroObj = new Array<number>(this.numGenerators).fill(0);
    const res = solveBoundedLp(zeroObj, this.A, this.b, this.C, this.d);
    // Soundness: only return false when infeasibility is actually proven (never on TIMEOUT)
    return res.status !== "INFEASIBLE";
  }

  /**
   * Returns true if the constrained zonotope is empty (infeasible).
   */
  public isEmpty(): boolean {
    return !this.isFeasible();
  }

  /**
   * Computes the bounding interval hull (axis-aligned bounding box).
   * Evaluates support functions along basis vectors e_i and -e_i for exact, tight intervals.
   */
  public toIntervals(): Interval[] {
    const n = this.dim;
    const p = this.numGenerators;
    const result: Interval[] = [];

    // Fast analytical path when unconstrained
    if (this.A.length === 0 && this.C.length === 0) {
      for (let i = 0; i < n; i++) {
        let radius = 0;
        for (let j = 0; j < p; j++) {
          radius += Math.abs(this.generators[j]![i] ?? 0);
        }
        const c = this.center[i] ?? 0;
        result.push(new Interval(c - radius, c + radius));
      }
      return result;
    }

    if (n > 0) {
      const wasm = getCzWasmExports();
      const pool = wasm && typeof wasm.cz_bounds === "function" ? getCzPool(wasm) : null;
      if (
        wasm &&
        pool &&
        typeof wasm.cz_create === "function" &&
        typeof wasm.cz_bounds === "function" &&
        typeof wasm.cz_destroy === "function"
      ) {
        const scope = pool.scope();
        let czPtr = 0;
        try {
          const outLoSlice = scope.allocF64(n);
          const outHiSlice = scope.allocF64(n);
          czPtr = packWasmCz(this, wasm, scope, true);
          if (czPtr) {
            const feasible = wasm.cz_bounds(czPtr, outLoSlice.ptr, outHiSlice.ptr);
            const loView = outLoSlice.view();
            const hiView = outHiSlice.view();
            if (feasible === 0) {
              for (let i = 0; i < n; i++) {
                result.push(new Interval(Infinity, -Infinity));
              }
            } else {
              for (let i = 0; i < n; i++) {
                const lo = loView[i]!;
                const hi = hiView[i]!;
                result.push(new Interval(Math.min(lo, hi), Math.max(lo, hi)));
              }
            }
            return result;
          }
        } catch {
          // Fallback to TS LP evaluation
        } finally {
          if (czPtr) wasm.cz_destroy(czPtr);
          scope.dispose();
        }
      }
    }

    // Exact LP evaluation along coordinate axes
    for (let i = 0; i < n; i++) {
      const ePos = new Array<number>(n).fill(0);
      ePos[i] = 1.0;
      const eNeg = new Array<number>(n).fill(0);
      eNeg[i] = -1.0;

      const supPos = this.supportFunction(ePos);
      const supNeg = this.supportFunction(eNeg);

      if (supPos === null || supNeg === null) {
        // Infeasible: empty set
        result.push(new Interval(Infinity, -Infinity));
      } else {
        const hi = supPos;
        const lo = -supNeg;
        result.push(new Interval(Math.min(lo, hi), Math.max(lo, hi)));
      }
    }

    return result;
  }

  /** Alias for {@link toIntervals} returning the coordinate axis-aligned interval box. */
  public bounds(): Interval[] {
    return this.toIntervals();
  }

  /** Alias for {@link toIntervals} returning the coordinate axis-aligned interval box. */
  public toIntervalBox(): Interval[] {
    return this.toIntervals();
  }

  /**
   * Reduces the number of generators to at most maxGenerators (order r = maxGenerators / dim)
   * using Girard's order reduction algorithm.
   *
   * 1. Sorts generators by Euclidean (L2) norm in descending order.
   * 2. Retains the top (maxGenerators - dim) generators unchanged.
   * 3. Aggregates the remaining smaller generators into an axis-aligned box (dim diagonal generators),
   *    guaranteeing that the reduced set is a strict outer-approximating super-set.
   */
  public reduce(maxGenerators: number): ConstrainedZonotope {
    const n = this.dim;
    const p = this.numGenerators;
    if (p <= maxGenerators || maxGenerators <= n) {
      return this.clone();
    }

    // Number of unreduced generators to keep
    const numKeep = maxGenerators - n;

    // Identify generators that appear with non-zero coefficients in equality constraints A \xi = b
    const inEquality = new Array<boolean>(p).fill(false);
    for (const row of this.A) {
      for (let j = 0; j < p; j++) {
        if (Math.abs(row[j] ?? 0) > 1e-15) {
          inEquality[j] = true;
        }
      }
    }

    // Compute generator norms; prioritize keeping equality-constrained generators first
    const generatorMetrics = this.generators.map((g, idx) => {
      let normSq = 0;
      for (let i = 0; i < n; i++) {
        normSq += (g[i] ?? 0) * (g[i] ?? 0);
      }
      return { idx, norm: Math.sqrt(normSq), inEq: inEquality[idx]!, g };
    });

    // Sort: equality-constrained generators first, then descending by norm
    generatorMetrics.sort((a, b) => {
      if (a.inEq !== b.inEq) return a.inEq ? -1 : 1;
      return b.norm - a.norm;
    });

    const keptIndices = generatorMetrics.slice(0, numKeep).map((m) => m.idx);
    const reducedIndices = generatorMetrics.slice(numKeep).map((m) => m.idx);

    const newGenerators: number[][] = keptIndices.map((i) => [...this.generators[i]!]);

    // Box the reduced generators into an axis-aligned box (n diagonal generators)
    const boxRadii = new Array<number>(n).fill(0);
    for (const rIdx of reducedIndices) {
      const g = this.generators[rIdx]!;
      for (let i = 0; i < n; i++) {
        boxRadii[i] = boxRadii[i]! + Math.abs(g[i] ?? 0);
      }
    }

    for (let i = 0; i < n; i++) {
      const boxGen = new Array<number>(n).fill(0);
      boxGen[i] = boxRadii[i] ?? 0;
      newGenerators.push(boxGen);
    }

    // Update constraints for the kept generators (unconstrained for the box generators)
    const newA: number[][] = [];
    const newB: number[] = [];
    const newC: number[][] = [];
    const newD: number[] = [];

    for (let r = 0; r < this.A.length; r++) {
      const row = this.A[r]!;
      const rhs = this.b[r] ?? 0;
      let reducedSlack = 0;
      for (const rIdx of reducedIndices) {
        reducedSlack += Math.abs(row[rIdx] ?? 0);
      }

      if (reducedSlack <= 1e-15) {
        const newRow = new Array<number>(newGenerators.length).fill(0);
        for (let k = 0; k < numKeep; k++) {
          newRow[k] = row[keptIndices[k]!] ?? 0;
        }
        newA.push(newRow);
        newB.push(rhs);
      } else {
        // Convert equality with reduced generators into two relaxed inequalities:
        //   +A_{r,K} \xi_K <= +b_r + \sum_{j \in R} |A_{r,j}|
        //   -A_{r,K} \xi_K <= -b_r + \sum_{j \in R} |A_{r,j}|
        const posRow = new Array<number>(newGenerators.length).fill(0);
        const negRow = new Array<number>(newGenerators.length).fill(0);
        for (let k = 0; k < numKeep; k++) {
          const val = row[keptIndices[k]!] ?? 0;
          posRow[k] = val;
          negRow[k] = -val;
        }
        newC.push(posRow);
        newD.push(rhs + reducedSlack);
        newC.push(negRow);
        newD.push(-rhs + reducedSlack);
      }
    }

    for (let r = 0; r < this.C.length; r++) {
      const row = this.C[r]!;
      const rhs = this.d[r] ?? 0;
      let reducedSlack = 0;
      for (const rIdx of reducedIndices) {
        reducedSlack += Math.abs(row[rIdx] ?? 0);
      }
      const newRow = new Array<number>(newGenerators.length).fill(0);
      for (let k = 0; k < numKeep; k++) {
        newRow[k] = row[keptIndices[k]!] ?? 0;
      }
      newC.push(newRow);
      newD.push(rhs + reducedSlack);
    }

    return new ConstrainedZonotope([...this.center], newGenerators, newA, newB, newC, newD);
  }
}

export interface BoundedLpResult {
  status: "OPTIMAL" | "INFEASIBLE" | "TIMEOUT";
  value: number;
  xi: number[];
}

/**
 * Solves the bounded linear program for Constrained Zonotopes:
 *   maximize \sum_{j=0}^{p-1} w[j] * \xi[j]
 *   subject to:
 *     -1 <= \xi[j] <= 1 for j = 0..p-1
 *     A \xi = b
 *     C \xi <= d
 */
export function solveBoundedLp(w: number[], A: number[][], b: number[], C: number[][], d: number[]): BoundedLpResult {
  const p = w.length;
  const me = A.length;
  const mi = C.length;

  if (p === 0) {
    return { status: "OPTIMAL", value: 0, xi: [] };
  }

  // Fast path: unconstrained
  if (me === 0 && mi === 0) {
    let val = 0;
    const xi = new Array<number>(p);
    for (let j = 0; j < p; j++) {
      if (w[j]! >= 0) {
        xi[j] = 1;
        val += w[j]!;
      } else {
        xi[j] = -1;
        val -= w[j]!;
      }
    }
    return { status: "OPTIMAL", value: val, xi };
  }

  // Variable shift: \zeta_j = \xi_j + 1 \in [0, 2] => \xi_j = \zeta_j - 1
  // A \xi = b  => A \zeta = b + A * 1 = b'
  // C \xi <= d => C \zeta <= d + C * 1 = d'
  // \zeta_j + u_j = 2, u_j >= 0
  const bPrime = new Array<number>(me);
  for (let i = 0; i < me; i++) {
    let sumA = 0;
    for (let j = 0; j < p; j++) sumA += A[i]![j]!;
    bPrime[i] = b[i]! + sumA;
  }

  const dPrime = new Array<number>(mi);
  for (let k = 0; k < mi; k++) {
    let sumC = 0;
    for (let j = 0; j < p; j++) sumC += C[k]![j]!;
    dPrime[k] = d[k]! + sumC;
  }

  const numRows = me + mi + p;
  const numStructuralVars = p + mi + p;

  const rowNeedsArtificial = new Array<boolean>(numRows).fill(false);
  for (let i = 0; i < me; i++) rowNeedsArtificial[i] = true;
  for (let k = 0; k < mi; k++) {
    if (dPrime[k]! < -1e-9) rowNeedsArtificial[me + k] = true;
  }

  let numArtificial = 0;
  const artificialColIdx = new Array<number>(numRows).fill(-1);
  for (let r = 0; r < numRows; r++) {
    if (rowNeedsArtificial[r]) {
      artificialColIdx[r] = numStructuralVars + numArtificial;
      numArtificial++;
    }
  }

  const numCols = numStructuralVars + numArtificial;
  const T: number[][] = Array.from({ length: numRows + 1 }, () => new Array<number>(numCols + 1).fill(0));
  const basic = new Array<number>(numRows);

  // Fill equality rows
  for (let i = 0; i < me; i++) {
    let rhs = bPrime[i]!;
    let sign = 1;
    if (rhs < -1e-9) {
      sign = -1;
      rhs = -rhs;
    }
    for (let j = 0; j < p; j++) {
      T[i]![j] = sign * A[i]![j]!;
    }
    T[i]![numCols] = Math.max(0, rhs);
    const aCol = artificialColIdx[i]!;
    T[i]![aCol] = 1;
    basic[i] = aCol;
  }

  // Fill inequality rows
  for (let k = 0; k < mi; k++) {
    const r = me + k;
    const sCol = p + k;
    let rhs = dPrime[k]!;
    if (rhs >= -1e-9) {
      for (let j = 0; j < p; j++) T[r]![j] = C[k]![j]!;
      T[r]![sCol] = 1;
      T[r]![numCols] = Math.max(0, rhs);
      basic[r] = sCol;
    } else {
      for (let j = 0; j < p; j++) T[r]![j] = -C[k]![j]!;
      T[r]![sCol] = -1;
      T[r]![numCols] = -rhs;
      const aCol = artificialColIdx[r]!;
      T[r]![aCol] = 1;
      basic[r] = aCol;
    }
  }

  // Fill upper bound rows: \zeta_j + u_j = 2
  for (let j = 0; j < p; j++) {
    const r = me + mi + j;
    const uCol = p + mi + j;
    T[r]![j] = 1;
    T[r]![uCol] = 1;
    T[r]![numCols] = 2.0;
    basic[r] = uCol;
  }

  const pivot = (leaveRow: number, enterCol: number) => {
    const pivotVal = T[leaveRow]![enterCol]!;
    for (let c = 0; c <= numCols; c++) {
      T[leaveRow]![c] = T[leaveRow]![c]! / pivotVal;
    }
    for (let r = 0; r <= numRows; r++) {
      if (r !== leaveRow) {
        const factor = T[r]![enterCol]!;
        if (Math.abs(factor) > 1e-15) {
          for (let c = 0; c <= numCols; c++) {
            T[r]![c] = T[r]![c]! - factor * T[leaveRow]![c]!;
          }
        }
      }
    }
    basic[leaveRow] = enterCol;
  };

  // Phase I: Maximize z_1 = - \sum artificial
  if (numArtificial > 0) {
    for (let r = 0; r < numRows; r++) {
      if (rowNeedsArtificial[r]) {
        for (let c = 0; c < numStructuralVars; c++) {
          T[numRows]![c] = T[numRows]![c]! - T[r]![c]!;
        }
        T[numRows]![numCols] = T[numRows]![numCols]! - T[r]![numCols]!;
      }
    }

    let iter = 0;
    let phase1TimedOut = false;
    while (iter < 200) {
      iter++;
      let enterCol = -1;
      let minCost = -1e-9;
      for (let c = 0; c < numStructuralVars; c++) {
        if (T[numRows]![c]! < minCost) {
          minCost = T[numRows]![c]!;
          enterCol = c;
        }
      }
      if (enterCol === -1) break;

      let leaveRow = -1;
      let minRatio = Infinity;
      for (let r = 0; r < numRows; r++) {
        const coeff = T[r]![enterCol]!;
        if (coeff > 1e-9) {
          const ratio = Math.max(0, T[r]![numCols]!) / coeff;
          if (ratio < minRatio - 1e-12) {
            minRatio = ratio;
            leaveRow = r;
          }
        }
      }
      if (leaveRow === -1) break;
      pivot(leaveRow, enterCol);
      if (iter === 200) phase1TimedOut = true;
    }

    if (T[numRows]![numCols]! < -1e-5) {
      if (phase1TimedOut) {
        return { status: "TIMEOUT", value: -Infinity, xi: [] };
      }
      return { status: "INFEASIBLE", value: -Infinity, xi: [] };
    }

    // Pivot out any zero-level artificial variables still remaining in the basis
    for (let r = 0; r < numRows; r++) {
      if (basic[r]! >= numStructuralVars) {
        let enterCol = -1;
        let maxAbs = 1e-9;
        for (let c = 0; c < numStructuralVars; c++) {
          const absVal = Math.abs(T[r]![c]!);
          if (absVal > maxAbs) {
            maxAbs = absVal;
            enterCol = c;
          }
        }
        if (enterCol !== -1) {
          pivot(r, enterCol);
        }
      }
    }
  }

  // Phase II: Maximize \sum_{j=0}^{p-1} w[j] * \zeta_j
  for (let c = 0; c <= numCols; c++) T[numRows]![c] = 0;

  for (let j = 0; j < p; j++) {
    T[numRows]![j] = -w[j]!;
  }

  for (let r = 0; r < numRows; r++) {
    const bVar = basic[r]!;
    if (bVar < p) {
      const coeff = T[numRows]![bVar]!;
      for (let c = 0; c <= numCols; c++) {
        T[numRows]![c] = T[numRows]![c]! - coeff * T[r]![c]!;
      }
    }
  }

  let converged = false;
  let iter = 0;
  while (iter++ < 300) {
    let enterCol = -1;
    let minCost = -1e-9;
    for (let c = 0; c < numStructuralVars; c++) {
      if (T[numRows]![c]! < minCost) {
        minCost = T[numRows]![c]!;
        enterCol = c;
      }
    }
    if (enterCol === -1) {
      converged = true;
      break;
    }

    let leaveRow = -1;
    let minRatio = Infinity;
    for (let r = 0; r < numRows; r++) {
      const coeff = T[r]![enterCol]!;
      if (basic[r]! >= numStructuralVars && Math.abs(coeff) > 1e-9) {
        minRatio = 0;
        leaveRow = r;
        break;
      }
      if (coeff > 1e-9) {
        const ratio = Math.max(0, T[r]![numCols]!) / coeff;
        if (ratio < minRatio - 1e-12) {
          minRatio = ratio;
          leaveRow = r;
        }
      }
    }
    if (leaveRow === -1) break;
    pivot(leaveRow, enterCol);
  }

  const zeta = new Array<number>(p).fill(0);
  for (let r = 0; r < numRows; r++) {
    if (basic[r]! < p) {
      zeta[basic[r]!] = Math.max(0, Math.min(2, T[r]![numCols]!));
    }
  }

  const xi = zeta.map((z) => z - 1);
  let optVal = 0;
  for (let j = 0; j < p; j++) {
    optVal += w[j]! * xi[j]!;
  }

  if (!converged) {
    return { status: "TIMEOUT", value: optVal, xi };
  }
  return { status: "OPTIMAL", value: optVal, xi };
}
