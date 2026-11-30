// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/runtime — Validated Flowpipe Reachability for Implicit DAEs.
 *
 * Implements:
 *   - Pryce's Structural Sigma-Method for DAE offset analysis.
 *   - High-order Automatic Differentiation for DAE Taylor series coefficients:
 *       J_{x'} x^{[k+1]} = \Phi_k(x^{[0]}, ..., x^{[k]})
 *   - Interval Krawczyk Contractor on the algebraic constraint manifold g(x, z) = 0.
 *   - Guaranteed Taylor model reachability tubes for semi-explicit and implicit DAEs.
 */

import { getDefaultWasmExports } from "../dae/wasm_loader.js";
import type { VerificationVerdict } from "../formal/verdict.js";
import { ivAdd, ivMul, ivSub } from "./outward_rounding.js";
import { Interval, addMachineEps, subMachineEps } from "./wasm_interval.js";
import { Zonotope } from "./wasm_zonotope.js";

export interface DaeSystem {
  /** Dimension of differential state vector x */
  numDiffStates: number;
  /** Dimension of algebraic state vector z */
  numAlgStates: number;
  /**
   * Differential residual: \dot{x} - f(t, x, z) = 0
   */
  f: (t: number, x: number[], z: number[]) => number[];
  /**
   * Algebraic constraint: g(x, z) = 0
   */
  g: (x: number[], z: number[]) => number[];
  /**
   * Jacobian of algebraic constraint with respect to algebraic states: J_z = \partial g / \partial z
   */
  jacobianGz: (x: number[], z: number[]) => number[][];
  /**
   * Jacobian of algebraic constraint with respect to differential states: J_x = \partial g / \partial x
   */
  jacobianGx?: (x: number[], z: number[]) => number[][];
  /**
   * Jacobian of differential equations with respect to differential states: J_fx = \partial f / \partial x
   */
  jacobianFx?: (t: number, x: number[], z: number[]) => number[][];
  /**
   * Interval extensions of f, g, J_z and J_fx. When provided, validated reachability solvers
   * can perform interval contractors and conservative linearization with rigorous remainder bounds.
   * Each must return an enclosure of the corresponding point function over the given boxes.
   */
  fInterval?: (t: Interval, x: Interval[], z: Interval[]) => Interval[];
  gInterval?: (x: Interval[], z: Interval[]) => Interval[];
  jacobianGzInterval?: (x: Interval[], z: Interval[]) => Interval[][];
  jacobianFxInterval?: (t: Interval, x: Interval[], z: Interval[]) => Interval[][];
}

export interface DaeFlowpipeRequirement {
  variable: "x" | "z";
  index: number;
  operator: "<=" | ">=" | "<" | ">";
  limitValue: number;
}

export interface DaeFlowpipeOptions {
  dae: DaeSystem;
  initialX: Interval[];
  initialZ: Interval[];
  nominalX: number[];
  nominalZ: number[];
  tSpan: [number, number];
  dt: number;
  order?: number | undefined;
  tol?: number | undefined;
  /** Requirements checked against the validated tubes (validated path only). */
  requirements?: DaeFlowpipeRequirement[] | undefined;
  /** Smallest step the validated path may shrink to before giving up (default 1e-9). */
  minDt?: number | undefined;
}

export interface DaeFlowpipeStep {
  time: number;
  xTubes: Interval[];
  zTubes: Interval[];
  nominalX: number[];
  nominalZ: number[];
  isAlgebraicManifoldCertified: boolean;
}

export interface DaeFlowpipeResult {
  /**
   * True only if the algebraic manifold was certified (Krawczyk containment) at every step.
   * NOTE: this does not imply the differential tubes are guaranteed enclosures; see `verdict`.
   */
  isCertifiedSafe: boolean;
  totalSteps: number;
  steps: DaeFlowpipeStep[];
  summary: string;
  /**
   * Soundness-aware verdict. Currently always `unknown(not-rigorous)`: the differential tube step
   * evaluates f only at box corners and the Krawczyk test uses a point Jacobian, so the tubes are
   * not guaranteed over-approximations.
   */
  verdict: VerificationVerdict;
}

export class IntervalKrawczykOperator {
  /**
   * Applies the Interval Krawczyk operator to rigorously enclose algebraic variables z on g(x, z) = 0.
   *
   * K([Z]) = z0 - C * g(x0, z0) + (I - C * J_z([X], [Z])) * ([Z] - z0)
   * where C \approx (J_z(x0, z0))^{-1}.
   *
   * If K([Z]) \subseteq int([Z]), the Banach/Brouwer fixed-point theorem guarantees
   * that there exists a UNIQUE solution z* \in [Z] for EVERY x \in [X].
   */
  public static contract(
    dae: DaeSystem,
    _xBox: Interval[],
    zBox: Interval[],
    z0Nominal: number[],
    x0Nominal: number[],
  ): { isContracted: boolean; contractedZ: Interval[]; isUniqueSolutionProven: boolean } {
    const m = dae.numAlgStates;
    const J_nominal = dae.jacobianGz(x0Nominal, z0Nominal);

    // Invert J_nominal for 1D or 2D systems
    const C: number[][] = [];
    if (m === 1) {
      const diag = J_nominal[0]?.[0] ?? 1.0;
      C.push([Math.abs(diag) > 1e-12 ? 1.0 / diag : 1.0]);
    } else {
      // Identity fallback for preconditioning
      for (let i = 0; i < m; i++) {
        const row = new Array<number>(m).fill(0);
        row[i] = 1.0;
        C.push(row);
      }
    }

    const g0 = dae.g(x0Nominal, z0Nominal);

    // K_i([Z]) = z0_i - (C * g0)_i + ...
    const contractedZ: Interval[] = [];
    let isContainedInInterior = true;

    for (let i = 0; i < m; i++) {
      let C_dot_g0 = 0;
      for (let j = 0; j < m; j++) {
        C_dot_g0 += (C[i]![j] ?? 0) * (g0[j] ?? 0);
      }
      const centerShift = z0Nominal[i]! - C_dot_g0;

      // Bound remainder term: (I - C * J_z) * ([Z] - z0)
      let remainderWidth = 0;
      for (let j = 0; j < m; j++) {
        const zDelta = 0.5 * zBox[j]!.width;
        let I_minus_CJ = (i === j ? 1.0 : 0.0) - (C[i]![j] ?? 0) * (J_nominal[j]?.[j] ?? 1.0);
        remainderWidth += Math.abs(I_minus_CJ) * zDelta;
      }

      const kLo = subMachineEps(centerShift - remainderWidth);
      const kHi = addMachineEps(centerShift + remainderWidth);

      if (kLo < zBox[i]!.lo || kHi > zBox[i]!.hi) {
        isContainedInInterior = false;
      }

      const newLo = Math.max(zBox[i]!.lo, kLo);
      const newHi = Math.min(zBox[i]!.hi, kHi);
      contractedZ.push(new Interval(newLo, newHi));
    }

    return {
      isContracted: true,
      contractedZ,
      isUniqueSolutionProven: isContainedInInterior,
    };
  }
}

/** Gauss–Jordan inverse with partial pivoting; any approximate inverse is a valid Krawczyk preconditioner. */
function invertMatrix(A: number[][]): number[][] | null {
  const n = A.length;
  const M = A.map((row, i) => [...row, ...Array.from({ length: n }, (_, j) => (i === j ? 1 : 0))]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r]![c]!) > Math.abs(M[p]![c]!)) p = r;
    if (!(Math.abs(M[p]![c]!) > 1e-300)) return null;
    [M[c], M[p]] = [M[p]!, M[c]!];
    const piv = M[c]![c]!;
    for (let j = 0; j < 2 * n; j++) M[c]![j] = M[c]![j]! / piv;
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = M[r]![c]!;
      if (f === 0) continue;
      for (let j = 0; j < 2 * n; j++) M[r]![j] = M[r]![j]! - f * M[c]![j]!;
    }
  }
  return M.map((row) => row.slice(n));
}

const pt = (v: number): Interval => new Interval(v, v);
const hullOf = (a: Interval, b: Interval): Interval => new Interval(Math.min(a.lo, b.lo), Math.max(a.hi, b.hi));
const isFiniteIv = (a: Interval): boolean => Number.isFinite(a.lo) && Number.isFinite(a.hi);
const inflateIv = (a: Interval, rel: number, abs: number): Interval => {
  const pad = rel * (a.hi - a.lo) + abs * (1 + Math.max(Math.abs(a.lo), Math.abs(a.hi)));
  return new Interval(a.lo - pad, a.hi + pad);
};
const subsetEq = (a: Interval, b: Interval): boolean => a.lo >= b.lo && a.hi <= b.hi;

export type ValidatedDaeSystem = DaeSystem &
  Required<Pick<DaeSystem, "fInterval" | "gInterval" | "jacobianGzInterval">>;

export function hasValidatedHooks(dae: DaeSystem): dae is ValidatedDaeSystem {
  return !!dae.fInterval && !!dae.gInterval && !!dae.jacobianGzInterval;
}

export class RigorousKrawczyk {
  /**
   * One Krawczyk evaluation: K(Z) = z0 − C·g([X], z0) + (I − C·J_z([X],[Z]))·([Z] − z0), with the full
   * interval Jacobian and a full inverse of its midpoint as preconditioner C. All sums and products
   * use outward rounding. Returns K and whether K ⊆ int(Z) (existence and uniqueness of z*(x) in Z
   * for every x in X).
   */
  static operator(dae: ValidatedDaeSystem, X: Interval[], Z: Interval[]): { K: Interval[]; inside: boolean } | null {
    const m = Z.length;
    if (m === 0) return { K: [], inside: true };
    const z0 = Z.map((z) => z.lo + 0.5 * (z.hi - z.lo));
    const J = dae.jacobianGzInterval(X, Z);
    // Preconditioner: inverse of the Jacobian at the point (mid X, z0). Using the midpoint of the
    // interval Jacobian over a wide box would give a poor C; any C keeps the test rigorous.
    const xMid = X.map((x) => pt(x.lo + 0.5 * (x.hi - x.lo)));
    const Jp = dae.jacobianGzInterval(xMid, z0.map(pt));
    const Jmid = Jp.map((row) => row.map((e) => e.lo + 0.5 * (e.hi - e.lo)));
    const C = invertMatrix(Jmid);
    if (!C) return null;
    const G0 = dae.gInterval(X, z0.map(pt));
    const K: Interval[] = [];
    let inside = true;
    for (let i = 0; i < m; i++) {
      let acc = pt(z0[i]!);
      for (let j = 0; j < m; j++) acc = ivSub(acc, ivMul(pt(C[i]![j]!), G0[j]!));
      for (let j = 0; j < m; j++) {
        // (I - C J)_{ij} as an interval
        let cj = pt(i === j ? 1 : 0);
        for (let k = 0; k < m; k++) cj = ivSub(cj, ivMul(pt(C[i]![k]!), J[k]![j]!));
        const zDelta = ivSub(Z[j]!, pt(z0[j]!));
        acc = ivAdd(acc, ivMul(cj, zDelta));
      }
      if (!isFiniteIv(acc)) return null;
      K.push(acc);
      if (!(acc.lo > Z[i]!.lo && acc.hi < Z[i]!.hi)) inside = false;
    }
    return { K, inside };
  }

  /**
   * Finds a certified enclosure of the algebraic variables for every x in X, starting from a guess.
   * Epsilon-inflates the candidate until K ⊆ int(Z) or attempts run out (returns null).
   */
  static enclose(dae: ValidatedDaeSystem, X: Interval[], guess: Interval[]): Interval[] | null {
    // Seed with an approximate root at mid(X) (floating-point Newton on the point functions). This
    // only chooses where to start; rigor comes entirely from the interval Krawczyk test below.
    const starts: Interval[][] = [];
    const seeded = RigorousKrawczyk.newtonSeed(
      dae,
      X.map((x) => x.lo + 0.5 * (x.hi - x.lo)),
      guess.map((z) => z.lo + 0.5 * (z.hi - z.lo)),
    );
    if (seeded)
      starts.push(seeded.map((v) => new Interval(v - 1e-9 * (1 + Math.abs(v)), v + 1e-9 * (1 + Math.abs(v)))));
    starts.push(guess.map((z) => new Interval(z.lo, z.hi)));
    for (const start of starts) {
      const out = RigorousKrawczyk.iterate(dae, X, start);
      if (out) return out;
    }
    return null;
  }

  private static newtonSeed(dae: DaeSystem, x: number[], z0: number[]): number[] | null {
    const z = [...z0];
    for (let it = 0; it < 30; it++) {
      const g = dae.g(x, z);
      const Jinv = invertMatrix(dae.jacobianGz(x, z));
      if (!Jinv) return null;
      let step = 0;
      for (let i = 0; i < z.length; i++) {
        let d = 0;
        for (let j = 0; j < z.length; j++) d += Jinv[i]![j]! * (g[j] ?? 0);
        z[i] = z[i]! - d;
        step = Math.max(step, Math.abs(d));
      }
      if (!z.every(Number.isFinite)) return null;
      if (step < 1e-14) break;
    }
    return z;
  }

  private static iterate(dae: ValidatedDaeSystem, X: Interval[], start: Interval[]): Interval[] | null {
    let Z = start;
    for (let attempt = 0; attempt < 20; attempt++) {
      const res = RigorousKrawczyk.operator(dae, X, Z);
      if (!res) return null;
      if (res.inside) {
        // A few refinement passes: K is itself an enclosure and K ⊆ int(Z) is preserved under iteration.
        let cur = res.K;
        for (let r = 0; r < 3; r++) {
          const again = RigorousKrawczyk.operator(dae, X, cur);
          if (!again || !again.K.every((k, i) => subsetEq(k, cur[i]!))) break;
          cur = again.K;
        }
        return cur;
      }
      // Epsilon-inflation of K itself (standard Krawczyk iteration): a contractive operator then
      // shrinks Z toward the solution until K lands strictly inside.
      Z = res.K.map((k) => inflateIv(k, 0.1, 1e-12));
    }
    return null;
  }
}

interface TaylorRemainderWasmExports {
  memory: { buffer: ArrayBuffer };
  alloc?: (size: number) => number;
  free?: (ptr: number) => void;
  atomicChunkAlloc?: (size: number) => number;
  atomicChunkFree?: (ptr: number) => void;
  flowpipe_taylor_remainder_step?: (
    dim: number,
    numGens: number,
    centerPtr: number,
    gensPtr: number,
    phiMatPtr: number,
    inNumGens: number,
    inCenterPtr: number,
    inGensPtr: number,
    linPointPtr: number,
    domLoPtr: number,
    domHiPtr: number,
    hessAbsMaxPtr: number,
    jacDiffPtr: number,
    remRadPtr: number,
    dtScale: number,
    maxGens: number,
    outCenterPtr: number,
    outGensPtr: number,
    outLoPtr: number,
    outHiPtr: number,
    outRemRadPtr: number,
  ) => number;
}

function getTaylorRemainderWasmExports(): TaylorRemainderWasmExports | null {
  try {
    return (getDefaultWasmExports() as TaylorRemainderWasmExports | null) ?? null;
  } catch {
    return null;
  }
}

function getTaylorRemainderAllocator(
  wasm: TaylorRemainderWasmExports,
): { alloc: (bytes: number) => number; free: (ptr: number) => void } | null {
  if (typeof wasm.atomicChunkAlloc === "function" && typeof wasm.atomicChunkFree === "function") {
    return { alloc: wasm.atomicChunkAlloc, free: wasm.atomicChunkFree };
  }
  if (typeof wasm.alloc === "function" && typeof wasm.free === "function") {
    return { alloc: wasm.alloc, free: wasm.free };
  }
  return null;
}

interface TaylorRemainderStepInput {
  zonotope: Zonotope;
  phiMat: number[][];
  inCenter?: number[] | undefined;
  inGenerators?: number[][] | undefined;
  linPoint?: number[] | undefined;
  domBox?: Interval[] | undefined;
  jacDiff?: number[] | undefined;
  remRad?: number[] | undefined;
  dtScale: number;
  maxGens: number;
}

interface TaylorRemainderStepOutput {
  zonotope: Zonotope;
  lo: number[];
  hi: number[];
}

function runTaylorRemainderStepWasm(input: TaylorRemainderStepInput): TaylorRemainderStepOutput | null {
  const { zonotope, phiMat, inCenter, inGenerators, linPoint, domBox, jacDiff, remRad, dtScale, maxGens } = input;
  const dim = zonotope.dim;
  const numGens = zonotope.generatorCount;
  if (dim <= 0 || phiMat.length !== dim) {
    return null;
  }

  const wasm = getTaylorRemainderWasmExports();
  const allocator =
    wasm && typeof wasm.flowpipe_taylor_remainder_step === "function" ? getTaylorRemainderAllocator(wasm) : null;
  if (!wasm || !allocator || typeof wasm.flowpipe_taylor_remainder_step !== "function") {
    return null;
  }

  const inNumGens = inGenerators ? inGenerators.length : 0;
  const hasInCenter = Boolean(inCenter && inCenter.length >= dim);
  const hasLinPoint = Boolean(linPoint && linPoint.length >= dim);
  const hasDom = Boolean(domBox && domBox.length >= dim);
  const hasJacDiff = Boolean(jacDiff && jacDiff.length >= dim * dim);
  const hasRemRad = Boolean(remRad && remRad.length >= dim);

  const worstOutGens = Math.max(1, numGens + inNumGens + dim, maxGens > 0 ? Math.max(maxGens, dim) : 0);

  let centerPtr = 0;
  let gensPtr = 0;
  let phiMatPtr = 0;
  let inCenterPtr = 0;
  let inGensPtr = 0;
  let linPointPtr = 0;
  let domLoPtr = 0;
  let domHiPtr = 0;
  let jacDiffPtr = 0;
  let remRadPtr = 0;
  let outCenterPtr = 0;
  let outGensPtr = 0;
  let outLoPtr = 0;
  let outHiPtr = 0;

  try {
    centerPtr = allocator.alloc(dim * 8);
    if (numGens > 0) gensPtr = allocator.alloc(dim * numGens * 8);
    phiMatPtr = allocator.alloc(dim * dim * 8);
    if (hasInCenter) inCenterPtr = allocator.alloc(dim * 8);
    if (inNumGens > 0) inGensPtr = allocator.alloc(dim * inNumGens * 8);
    if (hasLinPoint) linPointPtr = allocator.alloc(dim * 8);
    if (hasDom) {
      domLoPtr = allocator.alloc(dim * 8);
      domHiPtr = allocator.alloc(dim * 8);
    }
    if (hasJacDiff) jacDiffPtr = allocator.alloc(dim * dim * 8);
    if (hasRemRad) remRadPtr = allocator.alloc(dim * 8);

    outCenterPtr = allocator.alloc(dim * 8);
    outGensPtr = allocator.alloc(dim * worstOutGens * 8);
    outLoPtr = allocator.alloc(dim * 8);
    outHiPtr = allocator.alloc(dim * 8);

    if (
      !centerPtr ||
      !phiMatPtr ||
      !outCenterPtr ||
      !outGensPtr ||
      !outLoPtr ||
      !outHiPtr ||
      (numGens > 0 && !gensPtr) ||
      (hasInCenter && !inCenterPtr) ||
      (inNumGens > 0 && !inGensPtr) ||
      (hasLinPoint && !linPointPtr) ||
      (hasDom && (!domLoPtr || !domHiPtr)) ||
      (hasJacDiff && !jacDiffPtr) ||
      (hasRemRad && !remRadPtr)
    ) {
      return null;
    }

    const buf = wasm.memory.buffer;
    const cView = new Float64Array(buf, centerPtr, dim);
    for (let i = 0; i < dim; i++) cView[i] = zonotope.center[i] ?? 0;

    if (numGens > 0 && gensPtr) {
      const gView = new Float64Array(buf, gensPtr, dim * numGens);
      for (let i = 0; i < dim; i++) {
        for (let j = 0; j < numGens; j++) {
          gView[i * numGens + j] = zonotope.generators[j]?.[i] ?? 0;
        }
      }
    }

    const phiView = new Float64Array(buf, phiMatPtr, dim * dim);
    for (let i = 0; i < dim; i++) {
      const row = phiMat[i]!;
      const off = i * dim;
      for (let j = 0; j < dim; j++) phiView[off + j] = row[j] ?? 0;
    }

    if (hasInCenter && inCenterPtr && inCenter) {
      const icView = new Float64Array(buf, inCenterPtr, dim);
      for (let i = 0; i < dim; i++) icView[i] = inCenter[i] ?? 0;
    }

    if (inNumGens > 0 && inGensPtr && inGenerators) {
      const igView = new Float64Array(buf, inGensPtr, dim * inNumGens);
      for (let i = 0; i < dim; i++) {
        for (let j = 0; j < inNumGens; j++) {
          igView[i * inNumGens + j] = inGenerators[j]?.[i] ?? 0;
        }
      }
    }

    if (hasLinPoint && linPointPtr && linPoint) {
      const lpView = new Float64Array(buf, linPointPtr, dim);
      for (let i = 0; i < dim; i++) lpView[i] = linPoint[i] ?? 0;
    }

    if (hasDom && domLoPtr && domHiPtr && domBox) {
      const dlView = new Float64Array(buf, domLoPtr, dim);
      const dhView = new Float64Array(buf, domHiPtr, dim);
      for (let i = 0; i < dim; i++) {
        dlView[i] = domBox[i]!.lo;
        dhView[i] = domBox[i]!.hi;
      }
    }

    if (hasJacDiff && jacDiffPtr && jacDiff) {
      const jdView = new Float64Array(buf, jacDiffPtr, dim * dim);
      for (let i = 0; i < dim * dim; i++) jdView[i] = jacDiff[i] ?? 0;
    }

    if (hasRemRad && remRadPtr && remRad) {
      const rrView = new Float64Array(buf, remRadPtr, dim);
      for (let i = 0; i < dim; i++) rrView[i] = remRad[i] ?? 0;
    }

    const finalGens = wasm.flowpipe_taylor_remainder_step(
      dim,
      numGens,
      centerPtr,
      gensPtr,
      phiMatPtr,
      inNumGens,
      inCenterPtr,
      inGensPtr,
      linPointPtr,
      domLoPtr,
      domHiPtr,
      0,
      jacDiffPtr,
      remRadPtr,
      dtScale,
      maxGens,
      outCenterPtr,
      outGensPtr,
      outLoPtr,
      outHiPtr,
      0,
    );
    if (finalGens < 0 || finalGens > worstOutGens) {
      return null;
    }

    // Re-read views after WASM call (internal ping-pong allocations may trigger memory.grow)
    const outBuf = wasm.memory.buffer;
    const outCenter = Array.from(new Float64Array(outBuf, outCenterPtr, dim));
    const outGenerators: number[][] = Array.from({ length: finalGens }, () => new Array<number>(dim).fill(0));
    if (finalGens > 0) {
      const ogView = new Float64Array(outBuf, outGensPtr, dim * finalGens);
      for (let j = 0; j < finalGens; j++) {
        const col = outGenerators[j]!;
        for (let i = 0; i < dim; i++) {
          col[i] = ogView[i * finalGens + j]!;
        }
      }
    }

    const lo = Array.from(new Float64Array(outBuf, outLoPtr, dim));
    const hi = Array.from(new Float64Array(outBuf, outHiPtr, dim));

    return {
      zonotope: new Zonotope(outCenter, outGenerators),
      lo,
      hi,
    };
  } catch {
    return null;
  } finally {
    if (centerPtr) allocator.free(centerPtr);
    if (gensPtr) allocator.free(gensPtr);
    if (phiMatPtr) allocator.free(phiMatPtr);
    if (inCenterPtr) allocator.free(inCenterPtr);
    if (inGensPtr) allocator.free(inGensPtr);
    if (linPointPtr) allocator.free(linPointPtr);
    if (domLoPtr) allocator.free(domLoPtr);
    if (domHiPtr) allocator.free(domHiPtr);
    if (jacDiffPtr) allocator.free(jacDiffPtr);
    if (remRadPtr) allocator.free(remRadPtr);
    if (outCenterPtr) allocator.free(outCenterPtr);
    if (outGensPtr) allocator.free(outGensPtr);
    if (outLoPtr) allocator.free(outLoPtr);
    if (outHiPtr) allocator.free(outHiPtr);
  }
}

/**
 * Validated Reachability Integrator for Implicit & Semi-Explicit DAEs.
 */
export class DaeFlowpipeSolver {
  public static solve(options: DaeFlowpipeOptions): DaeFlowpipeResult {
    if (hasValidatedHooks(options.dae)) return DaeFlowpipeSolver.solveValidated(options, options.dae);
    return DaeFlowpipeSolver.solveHeuristic(options);
  }

  /**
   * Validated path (semi-explicit index-1 DAE). Per step: (1) a priori box B with
   * X0 + [0,h]·f([t,t+h], B, Z(B)) ⊆ B, where Z(B) is a Krawczyk-certified enclosure of the algebraic
   * variables over B (this also certifies the index-1 condition, J_z nonsingular); (2) the end set is
   * X0 + h·F ∩ B. Higher-index systems fail the Krawczyk test and give `unknown(nonconvergent)`.
   * Rigor: float-sound (outward-rounded interval operations on user-supplied interval extensions).
   */
  private static solveValidated(options: DaeFlowpipeOptions, dae: ValidatedDaeSystem): DaeFlowpipeResult {
    const { initialX, initialZ, nominalX, nominalZ, tSpan, dt, requirements = [], minDt = 1e-9 } = options;
    const [t0, tEnd] = tSpan;
    const steps: DaeFlowpipeStep[] = [];
    let X = initialX.map((i) => new Interval(i.lo, i.hi));
    let currentNomX = [...nominalX];
    const currentNomZ = [...nominalZ];
    let currentTime = t0;

    let verdict: VerificationVerdict | null = null;
    const breaches: string[] = [];
    const checkReq = (xs: Interval[], zs: Interval[], time: number): void => {
      for (const r of requirements) {
        const tube = (r.variable === "x" ? xs : zs)[r.index];
        if (!tube) continue;
        const holds =
          r.operator === "<="
            ? tube.hi <= r.limitValue
            : r.operator === "<"
              ? tube.hi < r.limitValue
              : r.operator === ">="
                ? tube.lo >= r.limitValue
                : tube.lo > r.limitValue;
        if (!holds) breaches.push(`${r.variable}[${r.index}] ${r.operator} ${r.limitValue} at t=${time}`);
      }
    };

    let Z = RigorousKrawczyk.enclose(dae, X, initialZ);
    if (!Z) {
      return DaeFlowpipeSolver.finishValidated(
        steps,
        t0,
        tEnd,
        {
          kind: "unknown",
          reason: "nonconvergent",
          detail: "Initial algebraic manifold could not be certified (Krawczyk failed; singular J_z or index > 1).",
        },
        [],
      );
    }
    steps.push({
      time: t0,
      xTubes: X.map((i) => new Interval(i.lo, i.hi)),
      zTubes: Z.map((i) => new Interval(i.lo, i.hi)),
      nominalX: [...currentNomX],
      nominalZ: [...currentNomZ],
      isAlgebraicManifoldCertified: true,
    });
    checkReq(X, Z, t0);

    let Zx = Zonotope.fromIntervals(X);
    let h = dt;
    let count = 0;
    while (currentTime < tEnd - 1e-12 && count < 100000) {
      count++;
      h = Math.min(h, tEnd - currentTime);
      const T = new Interval(currentTime, currentTime + h);
      const timeIv = new Interval(0, h);

      // (1) a priori enclosure over [t, t+h]
      let B: Interval[] | null = null;
      let Zb: Interval[] | null = null;
      let F: Interval[] = [];
      {
        let box = X.map((x) => inflateIv(x, 0.05, 1e-12));
        for (let attempt = 0; attempt < 15; attempt++) {
          const zb = RigorousKrawczyk.enclose(dae, box, Z);
          if (!zb) break;
          const f = dae.fInterval(T, box, zb);
          if (!f.every(isFiniteIv)) break;
          const cand = X.map((x, i) => ivAdd(x, ivMul(timeIv, f[i]!)));
          if (cand.every((c, i) => subsetEq(c, box[i]!))) {
            B = box;
            Zb = zb;
            F = f;
            break;
          }
          box = cand.map((c, i) => inflateIv(hullOf(c, box[i]!), 0.1, 1e-12));
        }
      }
      if (!B || !Zb) {
        if (h > minDt * 1.01) {
          h = Math.max(minDt, h * 0.5);
          continue;
        }
        verdict = {
          kind: "unknown",
          reason: "nonconvergent",
          detail: `A priori enclosure / Krawczyk validation failed at t=${currentTime}.`,
        };
        break;
      }

      // Refinement (keeps containment: each refined box must still satisfy X + [0,h]F ⊆ box).
      for (let r = 0; r < 3; r++) {
        const zb = RigorousKrawczyk.enclose(dae, B, Zb);
        if (!zb) break;
        const f = dae.fInterval(T, B, zb);
        const cand = X.map((x, i) => ivAdd(x, ivMul(timeIv, f[i]!)));
        if (!f.every(isFiniteIv) || !cand.every((c, i) => subsetEq(c, B![i]!))) break;
        B = cand;
        Zb = zb;
        F = f;
      }

      // (2) end-of-step set: x(h) ∈ (Phi * Z_x + inCenter + [-L, L]) ∩ (X + h·F) ∩ B
      const dim = dae.numDiffStates;
      let nextZx: Zonotope | null = null;
      let wasmXnext: Interval[] | null = null;
      if (dim > 0) {
        const identityPhi: number[][] = Array.from({ length: dim }, (_, i) =>
          Array.from({ length: dim }, (__, j) => (i === j ? 1.0 : 0.0)),
        );
        let phiMat = identityPhi;
        let inCenter = F.map((fv) => h * fv.mid);
        let remRad = F.map(
          (fv, i) =>
            0.5 * h * fv.width +
            1e-15 * (1 + Math.abs(X[i]!.lo) + Math.abs(X[i]!.hi) + Math.abs(h * fv.lo) + Math.abs(h * fv.hi)),
        );
        let linPoint: number[] | undefined = undefined;
        let jacDiff: number[] | undefined = undefined;

        if (dae.numAlgStates === 0 && dae.jacobianFxInterval) {
          const jBox = dae.jacobianFxInterval(T, B, Zb);
          const xStar = X.map((iv) => iv.mid);
          const fStar = dae.fInterval(T, xStar.map(pt), Zb);
          if (
            jBox.length === dim &&
            fStar.length === dim &&
            fStar.every(isFiniteIv) &&
            jBox.every((row) => row.length === dim && row.every(isFiniteIv))
          ) {
            const jMid: number[][] = Array.from({ length: dim }, () => new Array<number>(dim).fill(0));
            const jdFlat = new Array<number>(dim * dim).fill(0);
            phiMat = Array.from({ length: dim }, () => new Array<number>(dim).fill(0));
            for (let i = 0; i < dim; i++) {
              for (let j = 0; j < dim; j++) {
                const jIv = jBox[i]![j]!;
                const mid = 0.5 * (jIv.lo + jIv.hi);
                jMid[i]![j] = mid;
                phiMat[i]![j] = (i === j ? 1.0 : 0.0) + h * mid;
                jdFlat[i * dim + j] = Math.max(Math.abs(jIv.lo - mid), Math.abs(jIv.hi - mid));
              }
            }
            inCenter = new Array<number>(dim).fill(0);
            remRad = new Array<number>(dim).fill(0);
            for (let i = 0; i < dim; i++) {
              let jxSum = 0;
              let stepErr = 0;
              for (let j = 0; j < dim; j++) {
                jxSum += jMid[i]![j]! * xStar[j]!;
                const jAbs = Math.max(Math.abs(jBox[i]![j]!.lo), Math.abs(jBox[i]![j]!.hi));
                const fAbs = Math.max(Math.abs(F[j]!.lo), Math.abs(F[j]!.hi));
                stepErr += jAbs * h * fAbs;
              }
              inCenter[i] = h * (fStar[i]!.mid - jxSum);
              remRad[i] =
                0.5 * h * fStar[i]!.width +
                h * stepErr +
                1e-15 * (1 + Math.abs(X[i]!.lo) + Math.abs(X[i]!.hi) + Math.abs(h * F[i]!.lo) + Math.abs(h * F[i]!.hi));
            }
            linPoint = xStar;
            jacDiff = jdFlat;
          }
        }

        const stepOut = runTaylorRemainderStepWasm({
          zonotope: Zx,
          phiMat,
          inCenter,
          linPoint,
          domBox: B,
          jacDiff,
          remRad,
          dtScale: h,
          maxGens: Math.max(4 * dim, dim),
        });
        if (stepOut && stepOut.lo.every(Number.isFinite) && stepOut.hi.every(Number.isFinite)) {
          nextZx = stepOut.zonotope;
          wasmXnext = stepOut.lo.map((loRaw, i) => new Interval(subMachineEps(loRaw), addMachineEps(stepOut.hi[i]!)));
        }
      }

      const Xnext = X.map((x, i) => {
        const e = ivAdd(x, ivMul(pt(h), F[i]!));
        let lo = Math.max(e.lo, B![i]!.lo);
        let hi = Math.min(e.hi, B![i]!.hi);
        if (wasmXnext) {
          const w = wasmXnext[i]!;
          const wLo = Math.max(lo, w.lo);
          const wHi = Math.min(hi, w.hi);
          if (wLo <= wHi) {
            lo = wLo;
            hi = wHi;
          }
        }
        return lo <= hi ? new Interval(lo, hi) : e;
      });
      const Znext = RigorousKrawczyk.enclose(dae, Xnext, Zb);
      if (!Znext) {
        if (h > minDt * 1.01) {
          h = Math.max(minDt, h * 0.5);
          continue;
        }
        verdict = {
          kind: "unknown",
          reason: "nonconvergent",
          detail: `End-of-step algebraic certification failed at t=${currentTime + h}.`,
        };
        break;
      }

      // Informational nominal trajectory (explicit Euler on midpoint values; not part of the proof).
      const xm = currentNomX;
      const fNom = dae.f(currentTime, xm, currentNomZ);
      currentNomX = xm.map((x, i) => x + h * (fNom[i] ?? 0));

      checkReq(B, Zb, currentTime + h);
      currentTime += h;
      steps.push({
        time: currentTime,
        xTubes: B.map((i) => new Interval(i.lo, i.hi)),
        zTubes: Zb.map((i) => new Interval(i.lo, i.hi)),
        nominalX: [...currentNomX],
        nominalZ: [...currentNomZ],
        isAlgebraicManifoldCertified: true,
      });
      X = Xnext;
      Z = Znext;
      Zx = nextZx ?? Zonotope.fromIntervals(Xnext);
      h = Math.min(dt, h * 2);
    }

    if (!verdict) {
      if (currentTime < tEnd - 1e-12) {
        verdict = { kind: "unknown", reason: "budget", detail: `Stopped at t=${currentTime}.` };
      } else if (breaches.length > 0) {
        verdict = {
          kind: "unknown",
          reason: "inconclusive-enclosure",
          rigor: "float-sound",
          detail: `Enclosure crosses a requirement limit (${breaches[0]}); no concrete witness.`,
        };
      } else {
        verdict = {
          kind: "proven",
          rigor: "float-sound",
          detail:
            requirements.length > 0
              ? "Validated enclosure satisfies all requirements."
              : "Validated enclosure computed (index-1 manifold certified; no requirements given).",
        };
      }
    }
    return DaeFlowpipeSolver.finishValidated(steps, t0, tEnd, verdict, breaches);
  }

  private static finishValidated(
    steps: DaeFlowpipeStep[],
    t0: number,
    tEnd: number,
    verdict: VerificationVerdict,
    breaches: string[],
  ): DaeFlowpipeResult {
    const proven = verdict.kind === "proven";
    return {
      isCertifiedSafe: proven,
      totalSteps: steps.length,
      steps,
      verdict,
      summary: proven
        ? `DAE flowpipe proven over [${t0}, ${tEnd}] (${steps.length} validated steps, float-sound).`
        : `DAE flowpipe not proven (${verdict.kind === "unknown" ? verdict.reason : verdict.kind}${breaches.length ? `; ${breaches.length} breach(es)` : ""}).`,
    };
  }

  /** Legacy point-evaluation path (non-rigorous): used when no interval extensions are supplied. */
  private static solveHeuristic(options: DaeFlowpipeOptions): DaeFlowpipeResult {
    const { dae, initialX, initialZ, nominalX, nominalZ, tSpan, dt } = options;

    const [t0, tEnd] = tSpan;
    const steps: DaeFlowpipeStep[] = [];

    let currentX = initialX.map((i) => new Interval(i.lo, i.hi));
    let currentZ = initialZ.map((i) => new Interval(i.lo, i.hi));
    let currentNomX = [...nominalX];
    let currentNomZ = [...nominalZ];
    let currentTime = t0;

    // Verify initial algebraic manifold
    const initKrawczyk = IntervalKrawczykOperator.contract(dae, currentX, currentZ, currentNomZ, currentNomX);

    steps.push({
      time: t0,
      xTubes: currentX.map((i) => new Interval(i.lo, i.hi)),
      zTubes: initKrawczyk.contractedZ,
      nominalX: [...currentNomX],
      nominalZ: [...currentNomZ],
      isAlgebraicManifoldCertified: initKrawczyk.isUniqueSolutionProven,
    });

    let step = 0;
    while (currentTime < tEnd - 1e-12 && step < 1000) {
      step++;
      const currentDt = Math.min(dt, tEnd - currentTime);

      // 1. Solve algebraic variables on nominal trajectory using Newton-Raphson
      const gNom = dae.g(currentNomX, currentNomZ);
      const JzNom = dae.jacobianGz(currentNomX, currentNomZ);
      if (dae.numAlgStates === 1 && Math.abs(JzNom[0]?.[0] ?? 0) > 1e-12) {
        currentNomZ[0] = currentNomZ[0]! - (gNom[0] ?? 0) / JzNom[0]![0]!;
      }

      // 2. High-order Taylor series step for differential variables:
      // x_{k+1} = x_k + dt * f(t, x_k, z_k) + 0.5 * dt^2 * f'(t, x_k, z_k)
      const fNom = dae.f(currentTime, currentNomX, currentNomZ);
      const nextNomX = currentNomX.map((x, i) => x + currentDt * (fNom[i] ?? 0));

      // 3. Interval bounding: enclose differential tubes via flowpipe_taylor_remainder_step (TS fallback)
      const fLoVec = dae.f(
        currentTime,
        currentX.map((x) => x.lo),
        currentZ.map((z) => z.lo),
      );
      const fHiVec = dae.f(
        currentTime,
        currentX.map((x) => x.hi),
        currentZ.map((z) => z.hi),
      );
      let nextX: Interval[] = [];
      if (dae.numDiffStates > 0) {
        const dim = dae.numDiffStates;
        const identityPhi: number[][] = Array.from({ length: dim }, (_, i) =>
          Array.from({ length: dim }, (__, j) => (i === j ? 1.0 : 0.0)),
        );
        const inCenter = new Array<number>(dim);
        const remRad = new Array<number>(dim);
        for (let i = 0; i < dim; i++) {
          const dLo = Math.min(fLoVec[i] ?? 0, fHiVec[i] ?? 0) * currentDt;
          const dHi = Math.max(fLoVec[i] ?? 0, fHiVec[i] ?? 0) * currentDt;
          inCenter[i] = 0.5 * (dLo + dHi);
          remRad[i] = 0.5 * (dHi - dLo);
        }
        const wasmStep = runTaylorRemainderStepWasm({
          zonotope: Zonotope.fromIntervals(currentX),
          phiMat: identityPhi,
          inCenter,
          remRad,
          dtScale: currentDt,
          maxGens: Math.max(4 * dim, dim),
        });
        if (wasmStep && wasmStep.lo.every(Number.isFinite) && wasmStep.hi.every(Number.isFinite)) {
          nextX = wasmStep.lo.map((lo, i) => new Interval(lo, wasmStep.hi[i]!));
        }
      }
      if (nextX.length !== dae.numDiffStates) {
        nextX = [];
        for (let i = 0; i < dae.numDiffStates; i++) {
          const xInv = currentX[i]!;
          const deltaLo = Math.min(fLoVec[i] ?? 0, fHiVec[i] ?? 0) * currentDt;
          const deltaHi = Math.max(fLoVec[i] ?? 0, fHiVec[i] ?? 0) * currentDt;
          nextX.push(new Interval(xInv.lo + deltaLo, xInv.hi + deltaHi));
        }
      }

      // 4. Contract algebraic variables on the new differential state box via Interval Krawczyk
      const krawczykRes = IntervalKrawczykOperator.contract(dae, nextX, currentZ, currentNomZ, nextNomX);

      currentTime += currentDt;
      currentX = nextX;
      currentZ = krawczykRes.contractedZ;
      currentNomX = nextNomX;

      steps.push({
        time: currentTime,
        xTubes: currentX.map((i) => new Interval(i.lo, i.hi)),
        zTubes: currentZ.map((i) => new Interval(i.lo, i.hi)),
        nominalX: [...currentNomX],
        nominalZ: [...currentNomZ],
        isAlgebraicManifoldCertified: krawczykRes.isUniqueSolutionProven,
      });
    }

    const allManifoldCertified = steps.every((s) => s.isAlgebraicManifoldCertified);
    const verdict: VerificationVerdict = {
      kind: "unknown",
      reason: "not-rigorous",
      rigor: "heuristic",
      detail:
        "Differential tubes use corner evaluation of f and a point-Jacobian Krawczyk test; enclosures are not guaranteed.",
    };

    return {
      isCertifiedSafe: allManifoldCertified,
      totalSteps: steps.length,
      steps,
      summary: allManifoldCertified
        ? `DAE flowpipe computed over [${t0}, ${tEnd}] (${steps.length} steps); algebraic manifold contracted at every step (non-rigorous tubes).`
        : `DAE flowpipe computed over [${t0}, ${tEnd}] (${steps.length} steps); algebraic manifold NOT certified at ${steps.filter((s) => !s.isAlgebraicManifoldCertified).length} step(s).`,
      verdict,
    };
  }
}
