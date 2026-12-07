// SPDX-License-Identifier: AGPL-3.0-or-later

import { analyzeLinearSccBlock, solveLinearSccBlockDirect, type LinearSccPlan } from "@modelscript/formal";
import {
  BinOp,
  DAEBuilder,
  ExprKind,
  isolateSymbolicallyArena,
  sparseLuAnalyze,
  sparseLuRefactorize,
  UnaryOp,
  Variability,
  VarType,
  type ArenaExecutionBlock,
} from "@modelscript/runtime";
import {
  Dual,
  evaluateArenaDualExpression,
  evaluateArenaDualFlat,
  evaluateArenaRuntime,
} from "@modelscript/runtime/wasm_evaluator.js";
import { luFactorFlat, luSolveFlat, type LUFactorizationFlat } from "@modelscript/runtime/wasm_gaussian.js";
import { sparseLuFactor, sparseLuSolve, type SparseCCSMatrix, type SparseLU } from "../solvers/sparse-solver-bridge.js";
import { compileArenaTornPlan, compileMixedBlockFunctions } from "./arena-block-compiler.js";
import {
  NEWTON_MAX_ITER,
  NEWTON_TOL,
  SQRT_EPS,
  TORN_LINE_ALPHAS,
  type SystemExecutionBlock,
  type TornExecutionPlan,
} from "./arena-sim-types.js";

/** Block dimension threshold above which untorn SCCs bypass dense `m x m` LU for CSC Sparse LU. */
const SPARSE_SCC_THRESHOLD = 64;

interface SparseBlockCache {
  m: number;
  ccs: SparseCCSMatrix;
  lu?: SparseLU | undefined;
  luEpoch?: number | undefined;
  constEpoch?: number | undefined;
  hasSymbolic?: boolean | undefined;
  rhsScratch: Float64Array;
  solScratch: Float64Array;
  wasmValPtr?: number | undefined;
  wasmValCap?: number | undefined;
  wasmColEqPtr?: number | undefined;
  wasmColOutPtr?: number | undefined;
  wasmColCap?: number | undefined;
}

const sparseBlockCacheMap = new WeakMap<SystemExecutionBlock, SparseBlockCache>();
const singularLuEpochMap = new WeakMap<SystemExecutionBlock, number>();

interface MixedDiscreteAssignment {
  varPos: number;
  nameId: number;
  defExprId: number;
  isBool: boolean;
}

interface MixedModeLuEntry {
  d0: number;
  j0: number;
  j1: number;
  j2: number;
  j3: number;
  invDet: number;
  factJ: Float64Array | null;
  piv: Int32Array | null;
  scale: Float64Array | null;
  luFact: LUFactorizationFlat | null;
}

interface MixedBlockMeta {
  canSolveDecoupled: boolean;
  contPositions: Int32Array;
  contNameIds: Int32Array;
  contResIds: Int32Array;
  discAssignments: MixedDiscreteAssignment[];
  curDisc: Int32Array;
  nextDisc: Int32Array;
  bestDisc: Int32Array;
  candDisc: Int32Array;
  candNext: Int32Array;
  bestCont: Float64Array;
  modeLuCache: Map<string, MixedModeLuEntry>;
  compiledContRes?: ((env: Float64Array, x: Float64Array, R: Float64Array) => number) | undefined;
  compiledContJac?: ((env: Float64Array, x: Float64Array, R: Float64Array, J: Float64Array) => void) | undefined;
  compiledDiscSweep?: ((env: Float64Array, nextDisc: Int32Array) => boolean) | undefined;
}

const mixedBlockMetaMap = new WeakMap<SystemExecutionBlock, MixedBlockMeta | null>();

interface ZeroFlowSemiLinearMeta {
  flowNameIds: number[];
  isFlowVarZeroSignNegDefault: boolean;
  hFlowVarMask: Uint8Array;
  varNameIds: Int32Array;
  resExprIds: Int32Array;
}

const zeroFlowSemiLinearMetaMap = new WeakMap<SystemExecutionBlock, ZeroFlowSemiLinearMeta | null>();

/**
 * Guards continuous relational comparisons (`<`, `<=`, `>`, `>=`) in Boolean variable definitions
 * against sub-`1e-11` floating-point noise near exact analytical zero-crossings (e.g. `sin(2*pi*50*0.1)`),
 * holding the pre-event Boolean value until the zero-crossing actually clears `1e-11`.
 */
export function guardSubEpsBooleanRelations(
  arena: DAEBuilder,
  exprId: number,
  targetVarName: string,
  preReadyNameId: number,
): number {
  if (exprId < 0 || !targetVarName || preReadyNameId < 0) return exprId;
  const epsLit = arena.addRealLiteral(1e-9);
  const readyNameExpr = arena.addNameExpr(arena.interner.resolve(preReadyNameId) ?? "$ms_pre_ready");
  const readyCond = arena.addBinaryExpr(BinOp.Gt, readyNameExpr, arena.addRealLiteral(0.5));
  const targetNameExpr = arena.addNameExpr(targetVarName);
  const preTargetExpr = arena.addPreExpr(targetNameExpr);

  const hasContRealRef = (id: number, visited = new Set<number>()): boolean => {
    if (id < 0 || visited.has(id)) return false;
    visited.add(id);
    const k = arena.getExprKind(id);
    if (k === ExprKind.Name) {
      const nm = arena.interner.resolve(arena.getExprData1(id));
      if (!nm || nm === "time") return false;
      const vi = arena.getVarIdxByName(nm);
      if (vi < 0) return false;
      const vt = arena.getVarType(vi);
      const vb = arena.getVarVariability(vi);
      return vt === VarType.Real && vb !== Variability.Parameter && vb !== Variability.Constant;
    }
    if (k === ExprKind.Binary) {
      return hasContRealRef(arena.getExprLeft(id), visited) || hasContRealRef(arena.getExprRight(id), visited);
    }
    if (k === ExprKind.Unary || k === ExprKind.Negate) return hasContRealRef(arena.getExprLeft(id), visited);
    if (k === ExprKind.Der) return true;
    if (k === ExprKind.IfElse) {
      return (
        hasContRealRef(arena.getExprData1(id), visited) ||
        hasContRealRef(arena.getExprLeft(id), visited) ||
        hasContRealRef(arena.getExprRight(id), visited)
      );
    }
    if (k === ExprKind.Call) {
      const fn = arena.interner.resolve(arena.getExprData1(id));
      if (fn === "noEvent" || fn === "smooth") return false;
      const argc = arena.getExprRight(id);
      const first = arena.getExprLeft(id);
      for (let a = 0; a < argc; a++) {
        if (hasContRealRef(a === 0 ? first : arena.getExprLeft(id + a), visited)) return true;
      }
    }
    return false;
  };

  const isDirectTime = (id: number): boolean =>
    id >= 0 && arena.getExprKind(id) === ExprKind.Name && arena.interner.resolve(arena.getExprData1(id)) === "time";

  const rewrite = (id: number, topLevel: boolean, inverted: boolean): number => {
    if (id < 0) return id;
    const k = arena.getExprKind(id);
    if (k === ExprKind.Unary && arena.getExprData1(id) === UnaryOp.Not) {
      const inner = arena.getExprLeft(id);
      const next = rewrite(inner, topLevel, !inverted);
      return next !== inner ? arena.addUnaryExpr(UnaryOp.Not, next) : id;
    }
    if (k === ExprKind.Binary) {
      const op = arena.getExprData1(id) as BinOp;
      const lhs = arena.getExprLeft(id);
      const rhs = arena.getExprRight(id);
      if (op === BinOp.Or && topLevel && !inverted) {
        const nl = rewrite(lhs, false, false);
        const nr = rewrite(rhs, false, false);
        return nl !== lhs || nr !== rhs ? arena.addBinaryExpr(BinOp.Or, nl, nr) : id;
      }
      if (
        (op === BinOp.Lt || op === BinOp.Gt || (topLevel && (op === BinOp.Lte || op === BinOp.Gte))) &&
        !isDirectTime(lhs) &&
        !isDirectTime(rhs) &&
        (hasContRealRef(lhs) || hasContRealRef(rhs))
      ) {
        const diff = arena.addBinaryExpr(BinOp.Sub, lhs, rhs);
        const absDiff = arena.addCallExpr("abs", [diff]);
        const nearZero = arena.addBinaryExpr(BinOp.Lt, absDiff, epsLit);
        if (topLevel) {
          const cond = arena.addBinaryExpr(BinOp.And, readyCond, nearZero);
          const fallback = inverted ? arena.addUnaryExpr(UnaryOp.Not, preTargetExpr) : preTargetExpr;
          return arena.addIfElse(cond, fallback, id);
        }
        // Inside top-level Or (`off = s < 0 or ...`): suppress spurious firing from false -> true on < 1e-11 noise.
        const notPre = arena.addUnaryExpr(UnaryOp.Not, preTargetExpr);
        const holdFalse = arena.addBinaryExpr(BinOp.And, notPre, nearZero);
        const cond = arena.addBinaryExpr(BinOp.And, readyCond, holdFalse);
        return arena.addIfElse(cond, arena.addBoolLiteral(false), id);
      }
    }
    return id;
  };

  return rewrite(exprId, true, false);
}

function collectExprVarNameIds(arena: DAEBuilder, rootExprId: number, out: Set<number>): void {
  if (rootExprId < 0) return;
  const stack: number[] = [rootExprId];
  const visited = new Set<number>();
  while (stack.length > 0) {
    const exprId = stack.pop()!;
    if (exprId < 0 || visited.has(exprId)) continue;
    visited.add(exprId);
    const kind = arena.getExprKind(exprId);
    switch (kind) {
      case ExprKind.Name:
        out.add(arena.getExprData1(exprId));
        break;
      case ExprKind.Der: {
        const inner = arena.getExprData1(exprId);
        if (inner >= 0 && arena.getExprKind(inner) === ExprKind.Name) {
          const innerName = arena.interner.resolve(arena.getExprData1(inner));
          if (innerName) {
            out.add(arena.interner.intern(`der(${innerName})`));
          }
        }
        if (inner >= 0) stack.push(inner);
        break;
      }
      case ExprKind.Negate:
      case ExprKind.Unary: {
        const left = arena.getExprLeft(exprId);
        stack.push(left >= 0 ? left : arena.getExprData1(exprId));
        break;
      }
      case ExprKind.Binary:
        stack.push(arena.getExprLeft(exprId), arena.getExprRight(exprId));
        break;
      case ExprKind.IfElse:
      case ExprKind.Range:
        stack.push(arena.getExprData1(exprId), arena.getExprLeft(exprId), arena.getExprRight(exprId));
        break;
      case ExprKind.Call: {
        const argCount = arena.getExprRight(exprId);
        const firstArg = arena.getExprLeft(exprId);
        for (let a = 0; a < argCount; a++) {
          stack.push(a === 0 ? firstArg : arena.getExprLeft(exprId + a));
        }
        break;
      }
      case ExprKind.Subscript: {
        stack.push(arena.getExprData1(exprId));
        const subCount = Math.max(1, arena.getExprRight(exprId));
        const firstSub = arena.getExprLeft(exprId);
        for (let a = 0; a < subCount; a++) {
          stack.push(a === 0 ? firstSub : arena.getExprLeft(exprId + a));
        }
        break;
      }
      case ExprKind.ArrayCtor:
      case ExprKind.Tuple: {
        const count = arena.getExprData1(exprId);
        const firstElem = arena.getExprLeft(exprId);
        for (let a = 0; a < count; a++) {
          stack.push(a === 0 ? firstElem : arena.getExprLeft(exprId + a));
        }
        break;
      }
    }
  }
}

function getOrCreateSparseBlockCache(
  arena: DAEBuilder,
  sysBlock: SystemExecutionBlock,
  varNameIds: Int32Array,
  resExprIds: Int32Array,
  m: number,
): SparseBlockCache {
  const existing = sparseBlockCacheMap.get(sysBlock);
  if (existing && existing.m === m) {
    return existing;
  }

  const compiledSparse = sysBlock._compiledSparseJacobian;
  if (compiledSparse && compiledSparse.m === m) {
    const values = new Float64Array(compiledSparse.constValues);
    const cache: SparseBlockCache = {
      m,
      ccs: {
        nRows: m,
        nCols: m,
        colPtr: compiledSparse.colPtr,
        rowIndices: compiledSparse.rowIndices,
        values,
        nnz: compiledSparse.rowIndices.length,
      },
      rhsScratch: new Float64Array(m),
      solScratch: new Float64Array(m),
    };
    sparseBlockCacheMap.set(sysBlock, cache);
    return cache;
  }

  const varNameIdToCol = new Map<number, number>();
  for (let j = 0; j < m; j++) {
    varNameIdToCol.set(varNameIds[j]!, j);
  }

  const colRows: number[][] = Array.from({ length: m }, () => []);
  const rowDeps = new Set<number>();
  for (let i = 0; i < m; i++) {
    rowDeps.clear();
    collectExprVarNameIds(arena, resExprIds[i]!, rowDeps);
    for (const nid of rowDeps) {
      const col = varNameIdToCol.get(nid);
      if (col !== undefined) {
        colRows[col]!.push(i);
      }
    }
  }

  const colPtr = new Int32Array(m + 1);
  for (let j = 0; j < m; j++) {
    colPtr[j + 1] = colPtr[j]! + colRows[j]!.length;
  }
  const nnz = colPtr[m]!;
  const rowIndices = new Int32Array(nnz);
  const values = new Float64Array(nnz);
  let pos = 0;
  for (let j = 0; j < m; j++) {
    const rows = colRows[j]!;
    for (let k = 0; k < rows.length; k++) {
      rowIndices[pos++] = rows[k]!;
    }
  }

  const cache: SparseBlockCache = {
    m,
    ccs: {
      nRows: m,
      nCols: m,
      colPtr,
      rowIndices,
      values,
      nnz,
    },
    rhsScratch: new Float64Array(m),
    solScratch: new Float64Array(m),
  };
  sparseBlockCacheMap.set(sysBlock, cache);
  return cache;
}

export interface ArenaAlgebraicSolverHost {
  arena: DAEBuilder;
  preValuesByStringId: Float64Array;
  getDiscreteEventEpoch(): number;
  isInAdaptiveTrialStage(): boolean;
  markAlgebraicDivergedInTrialStage(): void;
  readonly preBufferInitialized?: boolean;
}

/**
 * Zero-allocation algebraic loop solver for simultaneous BLT `system` blocks.
 *
 * Owns pre-allocated typed-array scratch buffers and an L1-friendly warm-start cache
 * indexed directly by interned StringId. Supports:
 * - Kron/Cellier tearing with JIT-compiled forward causal chains and Chord-Newton reuse
 * - Direct linear SCC fast-path solving (`solveLinearSccBlockDirect`)
 * - Damped Newton-Raphson with flat forward-mode AD (`evaluateArenaDualFlat`), epoch-cached LU
 *   (`luFactorFlat`/`luSolveFlat`), Armijo line search, and mixed Boolean/Real systems
 * - Implicit Function Theorem forward-mode dual sensitivity propagation (`propagateSystemBlockDual`)
 */
export class ArenaAlgebraicSolver {
  /** Flat L1-friendly warm-start cache for algebraic loop variables indexed directly by interned StringId. */
  public algWarmStartVals = new Float64Array(4096);
  public algWarmStartValid = new Uint8Array(4096);
  private lastWarmStartEpoch = -1;

  // ── Pre-allocated zero-allocation scratch buffers for Newton algebraic loops ──
  /** Scratch vector for current algebraic iterate $x_k$. */
  private newtonScratchX = new Float64Array(32);
  /** Scratch vector for best finite algebraic iterate $x_{\text{best}}$. */
  private newtonScratchBestX = new Float64Array(32);
  /** Scratch vector for residual evaluation $r(x_k)$. */
  private newtonScratchR = new Float64Array(32);
  /** Scratch vector for negated residual $-r(x_k)$ (overwritten with Newton step $\Delta x$). */
  private newtonScratchNegR = new Float64Array(32);
  /** Scratch vector for Armijo line-search / Chord trial iterate $x_{\text{trial}}$. */
  private newtonScratchTrialX = new Float64Array(32);
  /** Scratch vector for Armijo line-search / Chord trial residual $r(x_{\text{trial}})$. */
  private newtonScratchTrialR = new Float64Array(32);
  /** Scratch array mapping block variable indices to interned string IDs. */
  private newtonScratchVarIds = new Int32Array(32);
  /** Scratch flat row-major buffer for the $m \times m$ block Jacobian matrix $J$. */
  private newtonScratchMat = new Float64Array(32 * 32);
  /** Scratch pivot index array for LU decomposition with partial pivoting. */
  private newtonScratchPiv = new Int32Array(32);
  /** Scratch row-scaling array for implicit equilibration in LU factorization. */
  private newtonScratchScale = new Float64Array(32);
  /** Scratch stack for forward-mode dual-number automatic differentiation (`[val, der]` pairs). */
  public readonly newtonScratchDualStack = new Float64Array(128);

  constructor(private readonly host: ArenaAlgebraicSolverHost) {}

  public resetWarmStart(): void {
    this.algWarmStartValid.fill(0);
  }

  public ensureWarmStartCapacity(minLen: number): void {
    if (this.algWarmStartVals.length < minLen) {
      let cap = this.algWarmStartVals.length * 2;
      if (cap < minLen) cap = minLen + 256;
      const nextVals = new Float64Array(cap);
      nextVals.set(this.algWarmStartVals);
      const nextValid = new Uint8Array(cap);
      nextValid.set(this.algWarmStartValid);
      this.algWarmStartVals = nextVals;
      this.algWarmStartValid = nextValid;
    }
  }

  public restoreWarmStart(vals: Float64Array, valid: Uint8Array): void {
    this.ensureWarmStartCapacity(vals.length);
    this.algWarmStartVals.fill(0);
    this.algWarmStartValid.fill(0);
    this.algWarmStartVals.set(vals);
    this.algWarmStartValid.set(valid);
  }

  /**
   * Ensures pre-allocated Newton-Raphson scratch buffers have capacity for an $m \times m$ algebraic block.
   * Skips dense $m \times m$ matrix allocation when `allocateDenseMat` is false (e.g. sparse SCCs with $m \ge 24$).
   *
   * @param m - Number of algebraic unknowns in the block.
   * @param allocateDenseMat - Whether to ensure dense $m \times m$ scratch matrix capacity (default: `m < SPARSE_SCC_THRESHOLD`).
   */
  public ensureNewtonCapacity(m: number, allocateDenseMat = m < SPARSE_SCC_THRESHOLD): void {
    if (this.newtonScratchX.length < m) {
      const cap = Math.max(m, this.newtonScratchX.length * 2);
      this.newtonScratchX = new Float64Array(cap);
      this.newtonScratchBestX = new Float64Array(cap);
      this.newtonScratchR = new Float64Array(cap);
      this.newtonScratchNegR = new Float64Array(cap);
      this.newtonScratchTrialX = new Float64Array(cap);
      this.newtonScratchTrialR = new Float64Array(cap);
      this.newtonScratchVarIds = new Int32Array(cap);
      if (allocateDenseMat) {
        this.newtonScratchMat = new Float64Array(cap * cap);
      }
      this.newtonScratchPiv = new Int32Array(cap);
      this.newtonScratchScale = new Float64Array(cap);
    } else if (allocateDenseMat && this.newtonScratchMat.length < m * m) {
      const cap = Math.max(m, this.newtonScratchX.length);
      this.newtonScratchMat = new Float64Array(cap * cap);
    }
  }

  /**
   * Assembles the sparse CSC Jacobian `cache.ccs` using flat dual-number AD with FD fallback
   * over only the structural nonzero entries `(colPtr, rowIndices)`.
   */
  private assembleSparseBlockJacobian(
    arena: DAEBuilder,
    sysBlock: SystemExecutionBlock,
    cache: SparseBlockCache,
    varNameIds: Int32Array,
    resExprIds: Int32Array,
    valuesByStringId: Float64Array,
    x: Float64Array,
    R: Float64Array | null,
    discreteEventEpoch: number,
  ): void {
    const compiledSparse = sysBlock._compiledSparseJacobian;
    if (compiledSparse && compiledSparse.m === cache.m) {
      if (cache.constEpoch !== discreteEventEpoch) {
        if (compiledSparse.evalConst) {
          compiledSparse.evalConst(valuesByStringId, cache.ccs.values);
        }
        cache.constEpoch = discreteEventEpoch;
      }
      compiledSparse.evalDynamic(valuesByStringId, x, R ?? cache.rhsScratch, cache.ccs.values);
      return;
    }
    const m = cache.m;
    const { colPtr, rowIndices, values } = cache.ccs;

    // Zero-ceiling WASM linear-memory sparse Jacobian fallback for ultra-large blocks (m > 4096)
    // or blocks with opaque helpers that skip JS JIT: copies `valuesByStringId` once and evaluates
    // each sparse CSC column directly in WASM via `dae_evalDualJacobianColumn`.
    const exp = arena.exports;
    if (
      arena.ptr !== 0 &&
      exp &&
      typeof exp.dae_evalDualJacobianColumn === "function" &&
      sysBlock.eqIdxs.length === m
    ) {
      let maxColLen = 0;
      for (let j = 0; j < m; j++) {
        const len = colPtr[j + 1]! - colPtr[j]!;
        if (len > maxColLen) maxColLen = len;
      }
      if (maxColLen > 0) {
        if (!cache.wasmValPtr || (cache.wasmValCap ?? 0) < valuesByStringId.length) {
          if (cache.wasmValPtr) exp.free(cache.wasmValPtr);
          cache.wasmValCap = valuesByStringId.length + 256;
          cache.wasmValPtr = exp.alloc(cache.wasmValCap * 8);
        }
        if (!cache.wasmColEqPtr || !cache.wasmColOutPtr || (cache.wasmColCap ?? 0) < maxColLen) {
          if (cache.wasmColEqPtr) exp.free(cache.wasmColEqPtr);
          if (cache.wasmColOutPtr) exp.free(cache.wasmColOutPtr);
          cache.wasmColCap = maxColLen + 16;
          cache.wasmColEqPtr = exp.alloc(cache.wasmColCap * 4);
          cache.wasmColOutPtr = exp.alloc(cache.wasmColCap * 8);
        }
        const valPtr = cache.wasmValPtr;
        const eqPtr = cache.wasmColEqPtr;
        const outPtr = cache.wasmColOutPtr;
        new Float64Array(exp.memory.buffer, valPtr, valuesByStringId.length).set(valuesByStringId);
        const dualStack = this.newtonScratchDualStack;
        for (let j = 0; j < m; j++) {
          const cStart = colPtr[j]!;
          const cEnd = colPtr[j + 1]!;
          const colLen = cEnd - cStart;
          if (colLen === 0) continue;
          const nid = varNameIds[j] as number;
          const eqView = new Int32Array(exp.memory.buffer, eqPtr, colLen);
          for (let k = 0; k < colLen; k++) {
            eqView[k] = sysBlock.eqIdxs[rowIndices[cStart + k]!]!;
          }
          exp.dae_evalDualJacobianColumn(arena.ptr, colLen, eqPtr, valPtr, nid, outPtr);
          const outView = new Float64Array(exp.memory.buffer, outPtr, colLen);
          for (let k = 0; k < colLen; k++) {
            const p = cStart + k;
            const dVal = outView[k]!;
            if (Number.isFinite(dVal)) {
              values[p] = dVal;
            } else {
              const i = rowIndices[p]!;
              const resId = resExprIds[i] as number;
              const ok = evaluateArenaDualFlat(arena, resId, valuesByStringId, nid, dualStack, 0);
              values[p] = ok && Number.isFinite(dualStack[1] as number) ? (dualStack[1] as number) : 0;
            }
          }
        }
        return;
      }
    }
    const dualStack = this.newtonScratchDualStack;
    for (let j = 0; j < m; j++) {
      const nid = varNameIds[j] as number;
      const cStart = colPtr[j]!;
      const cEnd = colPtr[j + 1]!;
      for (let p = cStart; p < cEnd; p++) {
        const i = rowIndices[p]!;
        const resId = resExprIds[i] as number;
        const ok = evaluateArenaDualFlat(arena, resId, valuesByStringId, nid, dualStack, 0);
        if (ok && Number.isFinite(dualStack[1] as number)) {
          values[p] = dualStack[1] as number;
        } else {
          const xj = valuesByStringId[nid] ?? 0;
          const baseR = R
            ? (R[i] as number)
            : evaluateArenaRuntime(arena, resId, valuesByStringId, this.host.preValuesByStringId);
          const eps = SQRT_EPS * Math.max(Math.abs(xj), 1.0);
          valuesByStringId[nid] = xj + eps;
          const perturbedVal = evaluateArenaRuntime(arena, resId, valuesByStringId, this.host.preValuesByStringId);
          const rPerturbed = Number.isFinite(perturbedVal) ? perturbedVal : Number.isFinite(baseR) ? baseR : 0;
          values[p] = (rPerturbed - (Number.isFinite(baseR) ? baseR : 0)) / eps;
          valuesByStringId[nid] = xj;
        }
      }
    }
  }

  /**
   * Factorizes (or refactorizes in-place when the sparsity pattern is unchanged in the same epoch)
   * the cached sparse CSC matrix and solves $J \cdot \text{sol} = \text{rhs}$.
   */
  private factorAndSolveSparseBlock(cache: SparseBlockCache, discreteEventEpoch: number, reuseCache: boolean): void {
    let lu: SparseLU;
    if (reuseCache) {
      if (cache.lu && cache.luEpoch === discreteEventEpoch && cache.hasSymbolic) {
        if (!sparseLuRefactorize(cache.ccs, cache.lu, { allowPerturbation: false })) {
          cache.lu = sparseLuAnalyze(cache.ccs, { allowPerturbation: true }) ?? sparseLuFactor(cache.ccs);
        }
      } else {
        cache.lu = sparseLuAnalyze(cache.ccs, { allowPerturbation: true }) ?? sparseLuFactor(cache.ccs);
        cache.luEpoch = discreteEventEpoch;
        cache.hasSymbolic = true;
      }
      lu = cache.lu;
    } else {
      lu = sparseLuFactor(cache.ccs);
    }
    sparseLuSolve(lu, cache.rhsScratch, cache.solScratch);
  }

  /**
   * Attempts to solve an algebraic loop block using Kron/Cellier tearing.
   * Partitions the block into $k$ tearing variables iterated by Newton-Raphson,
   * an explicit forward assignment causal chain ($m-k$ variables), and $k$ residuals.
   * Employs compiled forward chain execution, Jacobian reuse (Chord Newton), and flat LU factorization.
   * Returns true if the torn solve succeeded, or false to fall back to untorn Newton.
   */
  public trySolveTornBlock(sysBlock: SystemExecutionBlock, valuesByStringId: Float64Array): boolean {
    if (sysBlock._tornPlan === null) {
      return false;
    }
    const arena = this.host.arena;
    const tearing = sysBlock.tearing;
    const m = sysBlock.vars.length;
    if (!tearing || m <= 2 || tearing.tearingVars.length === 0 || tearing.tearingVars.length >= m) {
      return false;
    }
    for (let i = 0; i < m; i++) {
      const vt = arena.getVarType(sysBlock.vars[i] as number);
      if (vt === VarType.Boolean || vt === VarType.Integer) {
        sysBlock._tornPlan = null;
        return false;
      }
    }
    if (sysBlock._isJacInvariantBetweenEvents === true && tearing.tearingVars.length > 2) {
      return false;
    }
    const useSparse = m >= SPARSE_SCC_THRESHOLD;
    const sparseCache = useSparse ? sparseBlockCacheMap.get(sysBlock) : undefined;
    const epoch = this.host.getDiscreteEventEpoch();
    const hasCachedInvariantLu =
      sysBlock._isLinearSystem === true &&
      sysBlock._isJacInvariantBetweenEvents === true &&
      (useSparse
        ? sparseCache?.lu !== undefined && sparseCache.luEpoch === epoch
        : sysBlock._cachedLuFact !== undefined && sysBlock._luEpoch === epoch);
    if (hasCachedInvariantLu) {
      return false;
    }
    if (sysBlock._compiledJacobian !== undefined && tearing.tearingVars.length * 4 > m * 3) {
      sysBlock._tornPlan = null;
      return false;
    }
    // Large sparse networks (e.g. OpenIPSL PwPin Y-bus grids) with many tearing variables (k > 24)
    // are much faster via compiled analytical sparse CSC + KLU than dense O(k^3) FD tearing.
    if (useSparse && sysBlock._compiledSparseJacobian !== undefined && tearing.tearingVars.length > 24) {
      sysBlock._tornPlan = null;
      return false;
    }

    if (sysBlock._tornPlan === undefined) {
      let canTear = true;
      const causalPlan: Array<{
        eqIdx: number;
        solvedVarIdx: number;
        solvedVarNameId: number;
        isolatedExprId: number;
      }> = [];
      for (const step of tearing.causalChain) {
        const isoId = isolateSymbolicallyArena(arena, step.eqIdx, step.solvedVar);
        if (isoId < 0) {
          canTear = false;
          break;
        }
        causalPlan.push({
          eqIdx: step.eqIdx,
          solvedVarIdx: step.solvedVar,
          solvedVarNameId: arena.getVarNameId(step.solvedVar),
          isolatedExprId: isoId,
        });
      }
      if (!canTear) {
        sysBlock._tornPlan = null;
        return false;
      }
      const k = tearing.tearingVars.length;
      const tearVarNameIds = new Int32Array(k);
      const tearVarIndices = new Int32Array(k);
      for (let i = 0; i < k; i++) {
        tearVarIndices[i] = tearing.tearingVars[i]!;
        tearVarNameIds[i] = arena.getVarNameId(tearing.tearingVars[i]!);
      }
      const resExprIds = new Int32Array(k);
      for (let i = 0; i < k; i++) {
        const eqIdx = tearing.residualEqs[i]!;
        const lhs = arena.getEqLhs(eqIdx);
        const rhs = arena.getEqRhs(eqIdx);
        resExprIds[i] = arena.addBinaryExpr(BinOp.Sub, lhs, rhs);
      }
      const plan: TornExecutionPlan = {
        k,
        tearingVarIndices: tearVarIndices,
        tearingVarNameIds: tearVarNameIds,
        residualExprIds: resExprIds,
        causalChain: causalPlan,
        fallbackCount: 0,
        scratchXTear: new Float64Array(k),
        scratchR: new Float64Array(k),
        scratchRPert: new Float64Array(k),
        scratchDeltaX: new Float64Array(k),
        scratchXTrial: new Float64Array(k),
        scratchBestXTear: new Float64Array(k),
        scratchOrigVals: new Float64Array(k + causalPlan.length),
      };
      compileArenaTornPlan(this.host, plan);
      if (!plan.compiledResiduals) {
        plan.compiledResiduals = (env: Float64Array, xT: Float64Array, R_out: Float64Array): number => {
          for (let i = 0; i < k; i++) {
            env[plan.tearingVarNameIds[i]!] = xT[i]!;
          }
          for (let c = 0; c < plan.causalChain.length; c++) {
            const step = plan.causalChain[c]!;
            const val = evaluateArenaRuntime(this.host.arena, step.isolatedExprId, env, this.host.preValuesByStringId);
            env[step.solvedVarNameId] = Number.isFinite(val) ? val : 0;
          }
          let maxR = 0;
          for (let j = 0; j < k; j++) {
            const r = evaluateArenaRuntime(
              this.host.arena,
              plan.residualExprIds[j]!,
              env,
              this.host.preValuesByStringId,
            );
            const ar = Math.abs(r);
            R_out[j] = Number.isFinite(r) ? r : 1e10;
            if (ar > maxR) maxR = ar;
          }
          return maxR;
        };
      }
      sysBlock._tornPlan = plan;
    }

    if (sysBlock._tornPlan === null) return false;

    this.ensureWarmStartCapacity(valuesByStringId.length);
    const wsVals = this.algWarmStartVals;
    const wsValid = this.algWarmStartValid;
    const discreteEventEpoch = this.host.getDiscreteEventEpoch();
    if (discreteEventEpoch !== this.lastWarmStartEpoch) {
      this.lastWarmStartEpoch = discreteEventEpoch;
      this.resetWarmStart();
    }

    const plan = sysBlock._tornPlan;
    const k = plan.k;
    const xTear = plan.scratchXTear ?? (plan.scratchXTear = new Float64Array(k));
    const origVals = plan.scratchOrigVals ?? (plan.scratchOrigVals = new Float64Array(k + plan.causalChain.length));
    for (let i = 0; i < k; i++) {
      const nid = plan.tearingVarNameIds[i]!;
      const envVal = valuesByStringId[nid] ?? 0;
      origVals[i] = envVal;
      const v = wsValid[nid] === 1 ? wsVals[nid]! : envVal;
      xTear[i] = Number.isFinite(v) ? v : 0;
    }
    for (let c = 0; c < plan.causalChain.length; c++) {
      origVals[k + c] = valuesByStringId[plan.causalChain[c]!.solvedVarNameId] ?? 0;
    }

    const evalRes = plan.compiledResiduals!;
    const R = plan.scratchR ?? (plan.scratchR = new Float64Array(k));
    const R_pert = plan.scratchRPert ?? (plan.scratchRPert = new Float64Array(k));
    const deltaX = plan.scratchDeltaX ?? (plan.scratchDeltaX = new Float64Array(k));
    const xTrial = plan.scratchXTrial ?? (plan.scratchXTrial = new Float64Array(k));

    const tearTol = 1e-10;
    let currentMaxR = evalRes(valuesByStringId, xTear, R);
    if (currentMaxR < tearTol) {
      plan.fallbackCount = 0;
      for (let i = 0; i < k; i++) {
        const nid = plan.tearingVarNameIds[i]!;
        wsVals[nid] = xTear[i]!;
        wsValid[nid] = 1;
      }
      return true;
    }

    let bestMaxR = currentMaxR;
    const bestXTear = plan.scratchBestXTear ?? (plan.scratchBestXTear = new Float64Array(k));
    bestXTear.set(xTear);

    if (!plan.cachedPiv) plan.cachedPiv = new Int32Array(k);
    if (!plan.cachedScale) plan.cachedScale = new Float64Array(k);
    if (!plan.cachedJ) plan.cachedJ = new Float64Array(k * k);
    if (!plan.cachedFactJ) plan.cachedFactJ = new Float64Array(k * k);

    const piv = plan.cachedPiv;
    const scale = plan.cachedScale;
    const J = plan.cachedJ;
    const factJ = plan.cachedFactJ;

    let haveFact = plan.cachedFact !== undefined && plan.luEpoch === discreteEventEpoch;
    let chordSteps = 0;

    for (let iter = 0; iter < 25; iter++) {
      const prevMaxR = currentMaxR;
      let solvedStep = false;

      // ── Try full Chord Step (alpha = 1) if we have a valid factored Jacobian near the root ──
      if (haveFact && chordSteps < 4 && currentMaxR < 1e-2) {
        for (let i = 0; i < k; i++) deltaX[i] = -R[i]!;
        luSolveFlat(plan.cachedFact!, deltaX);
        let stepFinite = true;
        for (let i = 0; i < k; i++) {
          if (!Number.isFinite(deltaX[i]!)) {
            stepFinite = false;
            break;
          }
        }
        if (stepFinite) {
          for (let i = 0; i < k; i++) xTrial[i] = xTear[i]! + deltaX[i]!;
          const trialR = evalRes(valuesByStringId, xTrial, R_pert);
          if (trialR < currentMaxR * 0.5 || trialR < tearTol) {
            for (let i = 0; i < k; i++) {
              xTear[i] = xTrial[i]!;
              R[i] = R_pert[i]!;
            }
            currentMaxR = trialR;
            if (currentMaxR < bestMaxR) {
              bestMaxR = currentMaxR;
              bestXTear.set(xTear);
            }
            solvedStep = true;
            chordSteps++;
          }
        }
      }

      // If Chord step did not succeed, recompute Jacobian & factorize
      if (!solvedStep) {
        chordSteps = 0;
        if (k === 1) {
          const origX = xTear[0]!;
          const eps = SQRT_EPS * Math.max(1.0, Math.abs(origX));
          xTear[0] = origX + eps;
          evalRes(valuesByStringId, xTear, R_pert);
          let diag = (R_pert[0]! - R[0]!) / eps;
          if (Math.abs(diag) < 1e-14) {
            // Probe opposite direction in case origX + eps stepped into a min/max saturation plateau
            xTear[0] = origX - eps;
            evalRes(valuesByStringId, xTear, R_pert);
            diag = (R[0]! - R_pert[0]!) / eps;
          }
          xTear[0] = origX;
          if (Math.abs(diag) < 1e-14) break;
          deltaX[0] = -R[0]! / diag;
        } else if (k === 2) {
          for (let j = 0; j < 2; j++) {
            const origXj = xTear[j]!;
            const eps = SQRT_EPS * Math.max(1.0, Math.abs(origXj));
            xTear[j] = origXj + eps;
            evalRes(valuesByStringId, xTear, R_pert);
            const invEps = 1.0 / eps;
            let d0 = (R_pert[0]! - R[0]!) * invEps;
            let d1 = (R_pert[1]! - R[1]!) * invEps;
            if (Math.abs(d0) < 1e-14 && Math.abs(d1) < 1e-14) {
              xTear[j] = origXj - eps;
              evalRes(valuesByStringId, xTear, R_pert);
              d0 = (R[0]! - R_pert[0]!) * invEps;
              d1 = (R[1]! - R_pert[1]!) * invEps;
            }
            xTear[j] = origXj;
            J[0 * 2 + j] = d0;
            J[1 * 2 + j] = d1;
          }
          const j00 = J[0]!,
            j01 = J[1]!,
            j10 = J[2]!,
            j11 = J[3]!;
          const det = j00 * j11 - j01 * j10;
          if (Math.abs(det) < 1e-14) break;
          const invDet = 1.0 / det;
          deltaX[0] = (-R[0]! * j11 + R[1]! * j01) * invDet;
          deltaX[1] = (-R[1]! * j00 + R[0]! * j10) * invDet;
        } else {
          for (let j = 0; j < k; j++) {
            const origXj = xTear[j]!;
            const eps = SQRT_EPS * Math.max(1.0, Math.abs(origXj));
            xTear[j] = origXj + eps;
            evalRes(valuesByStringId, xTear, R_pert);
            const invEps = 1.0 / eps;
            let colMax = 0;
            for (let i = 0; i < k; i++) {
              const d = (R_pert[i]! - R[i]!) * invEps;
              J[i * k + j] = d;
              const ad = Math.abs(d);
              if (ad > colMax) colMax = ad;
            }
            if (colMax < 1e-14) {
              xTear[j] = origXj - eps;
              evalRes(valuesByStringId, xTear, R_pert);
              for (let i = 0; i < k; i++) {
                J[i * k + j] = (R[i]! - R_pert[i]!) * invEps;
              }
            }
            xTear[j] = origXj;
          }

          try {
            factJ.set(J);
            plan.cachedFact = luFactorFlat(factJ, k, piv, scale);
            plan.luEpoch = discreteEventEpoch;
            haveFact = true;
            for (let i = 0; i < k; i++) deltaX[i] = -R[i]!;
            luSolveFlat(plan.cachedFact, deltaX);
            let stepFinite = true;
            for (let i = 0; i < k; i++) {
              if (!Number.isFinite(deltaX[i]!)) {
                stepFinite = false;
                break;
              }
            }
            if (!stepFinite) break;
          } catch {
            plan.cachedFact = undefined;
            haveFact = false;
            break;
          }
        }

        let stepAccepted = false;
        for (let aIdx = 0; aIdx < TORN_LINE_ALPHAS.length; aIdx++) {
          const alpha = TORN_LINE_ALPHAS[aIdx]!;
          for (let i = 0; i < k; i++) xTrial[i] = xTear[i]! + alpha * deltaX[i]!;
          const trialR = evalRes(valuesByStringId, xTrial, R_pert);
          if (trialR < currentMaxR) {
            for (let i = 0; i < k; i++) {
              xTear[i] = xTrial[i]!;
              R[i] = R_pert[i]!;
            }
            currentMaxR = trialR;
            if (currentMaxR < bestMaxR) {
              bestMaxR = currentMaxR;
              bestXTear.set(xTear);
            }
            stepAccepted = true;
            break;
          }
        }

        if (!stepAccepted) {
          for (let i = 0; i < k; i++) xTear[i] = xTear[i]! + deltaX[i]!;
          currentMaxR = evalRes(valuesByStringId, xTear, R);
          if (currentMaxR < bestMaxR) {
            bestMaxR = currentMaxR;
            bestXTear.set(xTear);
          }
        }
      }

      if (currentMaxR < tearTol) {
        plan.fallbackCount = 0;
        for (let i = 0; i < k; i++) {
          const nid = plan.tearingVarNameIds[i]!;
          wsVals[nid] = xTear[i]!;
          wsValid[nid] = 1;
        }
        return true;
      }

      // Stagnation check on non-smooth / finite-difference-limited blocks: bail out to analytical Newton
      if (iter >= 12 && currentMaxR >= prevMaxR * 0.99) {
        break;
      }
    }

    if (bestMaxR < 1e-8) {
      plan.fallbackCount = 0;
      evalRes(valuesByStringId, bestXTear, R);
      for (let i = 0; i < k; i++) {
        const nid = plan.tearingVarNameIds[i]!;
        wsVals[nid] = bestXTear[i]!;
        wsValid[nid] = 1;
      }
      return true;
    }

    // Restore pre-tear environment values and disable torn plan only if it fails 8 times consecutively
    for (let i = 0; i < k; i++) {
      valuesByStringId[plan.tearingVarNameIds[i]!] = origVals[i]!;
    }
    for (let c = 0; c < plan.causalChain.length; c++) {
      valuesByStringId[plan.causalChain[c]!.solvedVarNameId] = origVals[k + c]!;
    }
    const fbCount = (plan.fallbackCount ?? 0) + 1;
    plan.fallbackCount = fbCount;
    if (fbCount >= 8) {
      sysBlock._tornPlan = null;
    }
    return false;
  }

  private getOrBuildZeroFlowSemiLinearMeta(
    arena: DAEBuilder,
    sysBlock: SystemExecutionBlock,
  ): ZeroFlowSemiLinearMeta | null {
    const cached = zeroFlowSemiLinearMetaMap.get(sysBlock);
    if (cached !== undefined) return cached;

    const m = sysBlock.vars.length;
    if (m < 2 || m > 24 || sysBlock.eqIdxs.length !== m) {
      zeroFlowSemiLinearMetaMap.set(sysBlock, null);
      return null;
    }
    for (let i = 0; i < m; i++) {
      if (arena.getVarType(sysBlock.vars[i] as number) !== VarType.Real) {
        zeroFlowSemiLinearMetaMap.set(sysBlock, null);
        return null;
      }
    }

    const flowNameIdSet = new Set<number>();
    const varIdxByNid = new Map<number, number>();
    const varNameIds = new Int32Array(m);
    for (let i = 0; i < m; i++) {
      const nid = arena.getVarNameId(sysBlock.vars[i] as number);
      varNameIds[i] = nid;
      varIdxByNid.set(nid, i);
    }
    const hFlowVarMask = new Uint8Array(m);
    const resExprIds = new Int32Array(m);

    const scanSemiLinear = (exprId: number, eqLhsId: number): boolean => {
      if (exprId < 0 || exprId === 0xffffffff) return false;
      const k = arena.getExprKind(exprId);
      if (k === ExprKind.Call) {
        const fn = arena.interner.resolve(arena.getExprData1(exprId)) ?? "";
        const cleanFn = fn.replace(/^(Modelica\.(Math|ComplexMath)\.|Math\.)/, "");
        if (cleanFn === "semiLinear" && arena.getExprRight(exprId) >= 3) {
          const mArg = arena.getExprLeft(exprId);
          if (arena.getExprKind(mArg) === ExprKind.Name) {
            const mNid = arena.getExprData1(mArg);
            if (!varIdxByNid.has(mNid)) {
              flowNameIdSet.add(mNid);
              if (arena.getExprKind(eqLhsId) === ExprKind.Name) {
                const pos = varIdxByNid.get(arena.getExprData1(eqLhsId));
                if (pos !== undefined) hFlowVarMask[pos] = 1;
              }
              return true;
            }
          }
        }
        const argc = arena.getExprRight(exprId);
        let found = false;
        for (let a = 0; a < argc; a++) {
          if (scanSemiLinear(arena.getExprLeft(exprId + a), eqLhsId)) found = true;
        }
        return found;
      }
      if (k === ExprKind.Binary) {
        const l = scanSemiLinear(arena.getExprLeft(exprId), eqLhsId);
        const r = scanSemiLinear(arena.getExprRight(exprId), eqLhsId);
        return l || r;
      }
      if (k === ExprKind.Unary || k === ExprKind.Negate) {
        return scanSemiLinear(arena.getExprLeft(exprId), eqLhsId);
      }
      if (k === ExprKind.IfElse) {
        const c = scanSemiLinear(arena.getExprData1(exprId), eqLhsId);
        const l = scanSemiLinear(arena.getExprLeft(exprId), eqLhsId);
        const r = scanSemiLinear(arena.getExprRight(exprId), eqLhsId);
        return c || l || r;
      }
      return false;
    };

    let hasSemiLinear = false;
    const eqHasSemiLinear = new Uint8Array(m);
    for (let i = 0; i < m; i++) {
      const eqIdx = sysBlock.eqIdxs[i] as number;
      const lhsId = arena.getEqLhs(eqIdx);
      const rhsId = arena.getEqRhs(eqIdx);
      resExprIds[i] = arena.addBinaryExpr(BinOp.Sub, lhsId, rhsId);
      if (scanSemiLinear(lhsId, lhsId) || scanSemiLinear(rhsId, lhsId)) {
        hasSemiLinear = true;
        eqHasSemiLinear[i] = 1;
      }
    }

    if (!hasSemiLinear || flowNameIdSet.size === 0) {
      zeroFlowSemiLinearMetaMap.set(sysBlock, null);
      return null;
    }

    // Ensure every enthalpy balance equation in this block connects at most 2 H_flow ports so
    // replacing (±0) with (±1) preserves mass conservation (KCL) and skips 3+ port mixers/splitters.
    const countHFlowVars = (exprId: number, outSet: Set<number>): void => {
      if (exprId < 0 || exprId === 0xffffffff) return;
      const k = arena.getExprKind(exprId);
      if (k === ExprKind.Name) {
        const pos = varIdxByNid.get(arena.getExprData1(exprId));
        if (pos !== undefined && hFlowVarMask[pos]) outSet.add(pos);
        return;
      }
      if (k === ExprKind.Binary) {
        countHFlowVars(arena.getExprLeft(exprId), outSet);
        countHFlowVars(arena.getExprRight(exprId), outSet);
      } else if (k === ExprKind.Unary || k === ExprKind.Negate) {
        countHFlowVars(arena.getExprLeft(exprId), outSet);
      } else if (k === ExprKind.IfElse) {
        countHFlowVars(arena.getExprData1(exprId), outSet);
        countHFlowVars(arena.getExprLeft(exprId), outSet);
        countHFlowVars(arena.getExprRight(exprId), outSet);
      }
    };
    for (let i = 0; i < m; i++) {
      if (eqHasSemiLinear[i]) continue;
      const seen = new Set<number>();
      countHFlowVars(resExprIds[i]!, seen);
      if (seen.size > 2) {
        zeroFlowSemiLinearMetaMap.set(sysBlock, null);
        return null;
      }
    }

    const meta: ZeroFlowSemiLinearMeta = {
      flowNameIds: Array.from(flowNameIdSet),
      isFlowVarZeroSignNegDefault: false,
      hFlowVarMask,
      varNameIds,
      resExprIds,
    };
    zeroFlowSemiLinearMetaMap.set(sysBlock, meta);
    return meta;
  }

  /**
   * Resolves port-enthalpy degeneracy in `semiLinear(m, h_port, h_inner)` thermal networks when all
   * incident mass flows are identically zero (`±0`) by taking the directional `m -> ±0` limit.
   */
  private trySolveZeroFlowSemiLinearBlock(sysBlock: SystemExecutionBlock, valuesByStringId: Float64Array): boolean {
    const arena = this.host.arena;
    const meta = this.getOrBuildZeroFlowSemiLinearMeta(arena, sysBlock);
    if (!meta) return false;

    const flowIds = meta.flowNameIds;
    let hasNegZero = false;
    for (let k = 0; k < flowIds.length; k++) {
      const mv = valuesByStringId[flowIds[k]!] ?? 0;
      if (mv !== 0) return false;
      if (Object.is(mv, -0)) hasNegZero = true;
    }
    if (!hasNegZero) return false;

    const m = sysBlock.vars.length;
    this.ensureNewtonCapacity(m, true);
    this.ensureWarmStartCapacity(valuesByStringId.length);

    const origFlows = new Float64Array(flowIds.length);
    for (let k = 0; k < flowIds.length; k++) {
      origFlows[k] = valuesByStringId[flowIds[k]!] ?? 0;
    }
    const origVars = new Float64Array(m);
    for (let i = 0; i < m; i++) {
      origVars[i] = valuesByStringId[meta.varNameIds[i]!] ?? 0;
    }

    const solveScaled = (scaleMag: number, outSol: Float64Array): boolean => {
      for (let k = 0; k < flowIds.length; k++) {
        valuesByStringId[flowIds[k]!] = Object.is(origFlows[k]!, -0) ? -scaleMag : scaleMag;
      }
      for (let i = 0; i < m; i++) {
        outSol[i] = Number.isFinite(origVars[i]!) ? origVars[i]! : 0;
        valuesByStringId[meta.varNameIds[i]!] = outSol[i]!;
      }

      const R = this.newtonScratchR;
      const negR = this.newtonScratchNegR;
      const J = this.newtonScratchMat;
      const piv = this.newtonScratchPiv;
      const scale = this.newtonScratchScale;
      const preEnv = this.host.preValuesByStringId;

      for (let iter = 0; iter < 4; iter++) {
        let maxR = 0;
        for (let i = 0; i < m; i++) {
          const v = evaluateArenaRuntime(arena, meta.resExprIds[i]!, valuesByStringId, preEnv);
          R[i] = v;
          const av = Math.abs(v);
          if (av > maxR) maxR = av;
        }
        if (maxR < NEWTON_TOL) return true;
        J.fill(0, 0, m * m);
        for (let j = 0; j < m; j++) {
          const nid = meta.varNameIds[j]!;
          const xj = outSol[j]!;
          const eps = SQRT_EPS * Math.max(Math.abs(xj), 1.0);
          valuesByStringId[nid] = xj + eps;
          for (let i = 0; i < m; i++) {
            const rp = evaluateArenaRuntime(arena, meta.resExprIds[i]!, valuesByStringId, preEnv);
            J[i * m + j] = Number.isFinite(rp) ? (rp - R[i]!) / eps : 0;
          }
          valuesByStringId[nid] = xj;
        }
        const fact = luFactorFlat(J, m, piv, scale);
        if (!fact) return false;
        for (let i = 0; i < m; i++) negR[i] = -R[i]!;
        luSolveFlat(fact, negR);
        for (let i = 0; i < m; i++) {
          if (!Number.isFinite(negR[i]!)) return false;
          outSol[i]! += negR[i]!;
          valuesByStringId[meta.varNameIds[i]!] = outSol[i]!;
        }
      }
      return false;
    };

    const sol1 = new Float64Array(m);
    const sol2 = new Float64Array(m);
    const ok1 = solveScaled(1.0, sol1);
    const ok2 = ok1 ? solveScaled(2.0, sol2) : false;

    for (let k = 0; k < flowIds.length; k++) {
      valuesByStringId[flowIds[k]!] = origFlows[k]!;
    }

    if (!ok1 || !ok2) {
      for (let i = 0; i < m; i++) valuesByStringId[meta.varNameIds[i]!] = origVars[i]!;
      return false;
    }

    for (let i = 0; i < m; i++) {
      if (meta.hFlowVarMask[i]) continue;
      const diff = Math.abs(sol1[i]! - sol2[i]!);
      if (diff > 1e-5 * Math.max(1.0, Math.abs(sol1[i]!))) {
        for (let j = 0; j < m; j++) valuesByStringId[meta.varNameIds[j]!] = origVars[j]!;
        return false;
      }
    }

    const wsVals = this.algWarmStartVals;
    const wsValid = this.algWarmStartValid;
    for (let i = 0; i < m; i++) {
      const nid = meta.varNameIds[i]!;
      const finalV = meta.hFlowVarMask[i] ? 0 : sol1[i]!;
      valuesByStringId[nid] = finalV;
      wsVals[nid] = finalV;
      wsValid[nid] = 1;
    }
    return true;
  }

  /**
   * Solves a simultaneous algebraic loop (`type: "system"`) using damped Newton-Raphson
   * with pre-allocated scratch buffers, forward-mode AD / JIT-compiled Jacobians,
   * epoch-cached flat LU factorization (`luFactorFlat`), Chord-Newton reuse, and warm-starting.
   */
  public solveNewtonBlock(
    block: Extract<ArenaExecutionBlock, { type: "system" }>,
    valuesByStringId: Float64Array,
  ): void {
    const m = block.vars.length;
    if (m === 0) return;

    const arena = this.host.arena;
    const sysBlock = block as SystemExecutionBlock & { _linearSccPlan?: LinearSccPlan | null };

    const mixedMeta = this.getOrBuildMixedBlockMeta(arena, sysBlock);
    if (mixedMeta?.canSolveDecoupled) {
      this.solveMixedDiscreteBlock(sysBlock, mixedMeta, valuesByStringId);
      return;
    }

    const discreteEventEpoch = this.host.getDiscreteEventEpoch();
    if (discreteEventEpoch !== this.lastWarmStartEpoch) {
      this.lastWarmStartEpoch = discreteEventEpoch;
      this.resetWarmStart();
    }

    if (this.trySolveZeroFlowSemiLinearBlock(sysBlock, valuesByStringId)) {
      return;
    }

    if (this.trySolveTornBlock(sysBlock, valuesByStringId)) {
      return;
    }
    if (m <= 16 && !mixedMeta) {
      if (sysBlock._linearSccPlan === undefined) {
        const plan = analyzeLinearSccBlock(arena, block.eqIdxs as number[], block.vars as number[]);
        sysBlock._linearSccPlan = plan.isLinear ? plan : null;
      }
      if (
        sysBlock._linearSccPlan &&
        solveLinearSccBlockDirect(arena, sysBlock._linearSccPlan, valuesByStringId).solved
      ) {
        return;
      }
    }

    const useSparse = m >= SPARSE_SCC_THRESHOLD;
    this.ensureNewtonCapacity(m, !useSparse);
    this.ensureWarmStartCapacity(valuesByStringId.length);
    const wsVals = this.algWarmStartVals;
    const wsValid = this.algWarmStartValid;
    const x = this.newtonScratchX;
    const bestX = this.newtonScratchBestX;
    const R = this.newtonScratchR;
    const negR = this.newtonScratchNegR;
    const trialX = this.newtonScratchTrialX;
    const trialR = this.newtonScratchTrialR;
    const varNameIds = this.newtonScratchVarIds;
    const J = this.newtonScratchMat;
    const piv = this.newtonScratchPiv;
    const scale = this.newtonScratchScale;
    const dualStack = this.newtonScratchDualStack;

    let cachedVarIds: Int32Array | undefined = sysBlock._varNameIds;
    let cachedResIds: Int32Array | undefined = sysBlock._resExprIds;
    if (!cachedVarIds || !cachedResIds) {
      cachedVarIds = new Int32Array(m);
      cachedResIds = new Int32Array(m);
      for (let i = 0; i < m; i++) {
        cachedVarIds[i] = arena.getVarNameId(block.vars[i] as number);
        const eqIdx = block.eqIdxs[i] as number;
        const lhsId = arena.getEqLhs(eqIdx);
        const rhsId = arena.getEqRhs(eqIdx);
        cachedResIds[i] = arena.addBinaryExpr(BinOp.Sub, lhsId, rhsId);
      }
      sysBlock._varNameIds = cachedVarIds;
      sysBlock._resExprIds = cachedResIds;
    }

    let cachedIsBoolVar: Uint8Array | undefined = sysBlock._isBoolVar;
    let cachedIsBoolEq: Uint8Array | undefined = sysBlock._isBoolEq;
    let hasBoolVars: boolean | undefined = sysBlock._hasBoolVars;
    if (!cachedIsBoolVar || !cachedIsBoolEq || hasBoolVars === undefined) {
      cachedIsBoolVar = new Uint8Array(m);
      cachedIsBoolEq = new Uint8Array(m);
      hasBoolVars = false;
      const boolNameIds = new Set<number>();
      for (let i = 0; i < m; i++) {
        const vt = arena.getVarType(block.vars[i] as number);
        if (vt === VarType.Boolean || vt === VarType.Integer) {
          cachedIsBoolVar[i] = 1;
          hasBoolVars = true;
          boolNameIds.add(cachedVarIds[i] as number);
        }
      }
      if (hasBoolVars) {
        for (let i = 0; i < m; i++) {
          const eqIdx = block.eqIdxs[i] as number;
          const lhsId = arena.getEqLhs(eqIdx);
          const rhsId = arena.getEqRhs(eqIdx);
          const lhsIsBool = arena.getExprKind(lhsId) === ExprKind.Name && boolNameIds.has(arena.getExprData1(lhsId));
          const rhsIsBool = arena.getExprKind(rhsId) === ExprKind.Name && boolNameIds.has(arena.getExprData1(rhsId));
          if (lhsIsBool || rhsIsBool) {
            cachedIsBoolEq[i] = 1;
          }
        }
      }
      sysBlock._isBoolVar = cachedIsBoolVar;
      sysBlock._isBoolEq = cachedIsBoolEq;
      sysBlock._hasBoolVars = hasBoolVars;
    }

    // Collect variable name StringIds & warm-start iterate
    for (let i = 0; i < m; i++) {
      const nid = cachedVarIds[i] as number;
      varNameIds[i] = nid;
      const initVal = wsValid[nid] === 1 ? wsVals[nid]! : (valuesByStringId[nid] ?? 0);
      x[i] = Number.isFinite(initVal) ? initVal : 0;
    }

    const compiledRes = sysBlock._compiledResiduals;
    const compiledJac = useSparse ? undefined : sysBlock._compiledJacobian;
    const isLinearSystem = sysBlock._isLinearSystem === true && !hasBoolVars;
    const sparseCache = useSparse ? getOrCreateSparseBlockCache(arena, sysBlock, cachedVarIds, cachedResIds, m) : null;

    const evalBlockResiduals = (xVec: Float64Array, RVec: Float64Array): number => {
      for (let i = 0; i < m; i++) valuesByStringId[varNameIds[i] as number] = xVec[i] as number;
      if (compiledRes) {
        return compiledRes(valuesByStringId, xVec, RVec);
      }
      const wasmExp = sparseCache && arena.ptr !== 0 ? arena.exports : undefined;
      if (sparseCache && wasmExp && typeof wasmExp.dae_evalExpr === "function") {
        if (!sparseCache.wasmValPtr || (sparseCache.wasmValCap ?? 0) < valuesByStringId.length) {
          if (sparseCache.wasmValPtr) wasmExp.free(sparseCache.wasmValPtr);
          sparseCache.wasmValCap = valuesByStringId.length + 256;
          sparseCache.wasmValPtr = wasmExp.alloc(sparseCache.wasmValCap * 8);
        }
        const valPtr = sparseCache.wasmValPtr;
        new Float64Array(wasmExp.memory.buffer, valPtr, valuesByStringId.length).set(valuesByStringId);
        let mr = 0;
        for (let i = 0; i < m; i++) {
          const resId = cachedResIds![i] as number;
          let exprVal = wasmExp.dae_evalExpr(arena.ptr, resId, valPtr);
          if (!Number.isFinite(exprVal)) {
            exprVal = evaluateArenaRuntime(arena, resId, valuesByStringId, this.host.preValuesByStringId);
          }
          if (Number.isFinite(exprVal)) {
            RVec[i] = exprVal;
            const absR = Math.abs(exprVal);
            if (absR > mr) mr = absR;
          } else {
            RVec[i] = 1e10;
            mr = Infinity;
          }
        }
        return mr;
      }
      let mr = 0;
      for (let i = 0; i < m; i++) {
        const resId = cachedResIds![i] as number;
        const exprVal = evaluateArenaRuntime(arena, resId, valuesByStringId, this.host.preValuesByStringId);
        if (Number.isFinite(exprVal)) {
          RVec[i] = exprVal;
          const absR = Math.abs(exprVal);
          if (absR > mr) mr = absR;
        } else {
          RVec[i] = 1e10;
          mr = Infinity;
        }
      }
      return mr;
    };

    // Fast path for affine linear blocks whose Jacobian is invariant between discrete events:
    // Reuse pre-factored LU in O(m^2) / O(nnz) without recomputing J or re-factorizing.
    const hasInvariantCachedLu = useSparse
      ? sparseCache?.lu !== undefined && sparseCache.luEpoch === discreteEventEpoch
      : sysBlock._cachedLuFact !== undefined && sysBlock._luEpoch === discreteEventEpoch;
    if (isLinearSystem && sysBlock._isJacInvariantBetweenEvents === true && hasInvariantCachedLu) {
      const initMaxR = evalBlockResiduals(x, R);
      if (initMaxR < NEWTON_TOL) {
        for (let i = 0; i < m; i++) {
          const nid = varNameIds[i] as number;
          wsVals[nid] = x[i] as number;
          wsValid[nid] = 1;
        }
        return;
      }
      if (Number.isFinite(initMaxR)) {
        if (useSparse && sparseCache?.lu) {
          for (let i = 0; i < m; i++) sparseCache.rhsScratch[i] = -(R[i] as number);
          sparseLuSolve(sparseCache.lu, sparseCache.rhsScratch, sparseCache.solScratch);
          for (let i = 0; i < m; i++) negR[i] = sparseCache.solScratch[i]!;
        } else {
          for (let i = 0; i < m; i++) negR[i] = -(R[i] as number);
          luSolveFlat(sysBlock._cachedLuFact!, negR);
        }
        let stepFinite = true;
        for (let i = 0; i < m; i++) {
          if (!Number.isFinite(negR[i] as number)) {
            stepFinite = false;
            break;
          }
        }
        if (stepFinite) {
          for (let i = 0; i < m; i++) {
            const nid = varNameIds[i] as number;
            const nx = (x[i] as number) + (negR[i] as number);
            valuesByStringId[nid] = nx;
            wsVals[nid] = nx;
            wsValid[nid] = 1;
          }
          return;
        }
      }
    }
    if (
      isLinearSystem &&
      sysBlock._isJacInvariantBetweenEvents === true &&
      singularLuEpochMap.get(sysBlock) === discreteEventEpoch
    ) {
      for (let i = 0; i < m; i++) {
        const nid = varNameIds[i] as number;
        const val = x[i] as number;
        valuesByStringId[nid] = val;
        wsVals[nid] = val;
        wsValid[nid] = 1;
      }
      return;
    }

    for (let i = 0; i < m; i++) bestX[i] = x[i]!;
    let bestMaxR = Infinity;
    let bestBoolConsistent = false;

    let converged = false;
    let haveResidual = false;
    let maxR = 0;
    let chordSteps = 0;
    const chordSkip = sysBlock._chordSkipRemaining ?? 0;
    if (chordSkip > 0) {
      sysBlock._chordSkipRemaining = chordSkip - 1;
    }

    for (let iter = 0; iter < NEWTON_MAX_ITER; iter++) {
      if (!haveResidual) {
        maxR = evalBlockResiduals(x, R);
      } else {
        for (let i = 0; i < m; i++) valuesByStringId[varNameIds[i] as number] = x[i] as number;
        haveResidual = false;
      }

      let maxContR = maxR;
      let maxBoolR = 0;
      if (hasBoolVars) {
        maxContR = 0;
        for (let i = 0; i < m; i++) {
          const absR = Math.abs(R[i] as number);
          if (cachedIsBoolEq[i] === 1) {
            if (absR > maxBoolR) maxBoolR = absR;
          } else {
            if (absR > maxContR) maxContR = absR;
          }
        }
      }

      const boolConsistent = !hasBoolVars || maxBoolR < 0.5;
      if (
        Number.isFinite(maxR) &&
        ((boolConsistent && !bestBoolConsistent) || (boolConsistent === bestBoolConsistent && maxR < bestMaxR))
      ) {
        bestMaxR = maxR;
        bestBoolConsistent = boolConsistent;
        for (let i = 0; i < m; i++) bestX[i] = x[i] as number;
      }

      const isSystemConverged = hasBoolVars ? maxContR < NEWTON_TOL && maxBoolR < 0.5 : maxR < NEWTON_TOL;
      if (isSystemConverged) {
        converged = true;
        break;
      }

      if (!Number.isFinite(maxR)) {
        for (let i = 0; i < m; i++) {
          x[i] = bestX[i]!;
          valuesByStringId[varNameIds[i] as number] = bestX[i]!;
        }
        break;
      }

      // Chord-Newton reuse for smooth nonlinear blocks (O(m^2) / O(nnz) triangular solve)
      const hasChordCachedLu = useSparse
        ? sparseCache?.lu !== undefined && sparseCache.luEpoch === discreteEventEpoch
        : sysBlock._cachedLuFact !== undefined && sysBlock._luEpoch === discreteEventEpoch;
      const maxChordSteps = useSparse ? 6 : 3;
      const maxChordResidual = useSparse ? 1e1 : 1e-2;
      if (
        !hasBoolVars &&
        !isLinearSystem &&
        (chordSteps > 0 || chordSkip === 0) &&
        chordSteps < maxChordSteps &&
        maxR < maxChordResidual &&
        hasChordCachedLu
      ) {
        if (useSparse && sparseCache?.lu) {
          for (let i = 0; i < m; i++) sparseCache.rhsScratch[i] = -(R[i] as number);
          sparseLuSolve(sparseCache.lu, sparseCache.rhsScratch, sparseCache.solScratch);
          for (let i = 0; i < m; i++) negR[i] = sparseCache.solScratch[i]!;
        } else {
          for (let i = 0; i < m; i++) negR[i] = -(R[i] as number);
          luSolveFlat(sysBlock._cachedLuFact!, negR);
        }
        let chordFinite = true;
        for (let i = 0; i < m; i++) {
          if (!Number.isFinite(negR[i] as number)) {
            chordFinite = false;
            break;
          }
        }
        if (chordFinite) {
          for (let i = 0; i < m; i++) trialX[i] = (x[i] as number) + (negR[i] as number);
          const trialMaxR = evalBlockResiduals(trialX, trialR);
          if (trialMaxR < NEWTON_TOL) {
            for (let i = 0; i < m; i++) {
              x[i] = trialX[i]!;
              bestX[i] = trialX[i]!;
            }
            if (chordSteps === 0) sysBlock._chordFailStreak = 0;
            converged = true;
            break;
          }
          if (trialMaxR < 0.25 * maxR) {
            for (let i = 0; i < m; i++) {
              x[i] = trialX[i]!;
              R[i] = trialR[i]!;
            }
            if (trialMaxR < bestMaxR) {
              bestMaxR = trialMaxR;
              for (let i = 0; i < m; i++) bestX[i] = trialX[i]!;
            }
            maxR = trialMaxR;
            haveResidual = true;
            if (chordSteps === 0) sysBlock._chordFailStreak = 0;
            chordSteps++;
            continue;
          }
        }
        if (chordSteps === 0) {
          const streak = (sysBlock._chordFailStreak ?? 0) + 1;
          if (streak >= 2) {
            sysBlock._chordSkipRemaining = 12;
            sysBlock._chordFailStreak = 0;
          } else {
            sysBlock._chordFailStreak = streak;
          }
        }
        for (let i = 0; i < m; i++) valuesByStringId[varNameIds[i] as number] = x[i] as number;
      }

      chordSteps = 0;

      // Compute Jacobian & solve J · Δx = -R
      try {
        if (useSparse && sparseCache) {
          this.assembleSparseBlockJacobian(
            arena,
            sysBlock,
            sparseCache,
            cachedVarIds,
            cachedResIds,
            valuesByStringId,
            x,
            R,
            discreteEventEpoch,
          );
          for (let i = 0; i < m; i++) sparseCache.rhsScratch[i] = -(R[i] as number);
          this.factorAndSolveSparseBlock(sparseCache, discreteEventEpoch, !hasBoolVars);
          for (let i = 0; i < m; i++) negR[i] = sparseCache.solScratch[i]!;
        } else {
          if (compiledJac && !hasBoolVars) {
            compiledJac(valuesByStringId, x, R, J);
          } else {
            for (let j = 0; j < m; j++) {
              const nid = varNameIds[j] as number;

              for (let i = 0; i < m; i++) {
                const resId = cachedResIds[i] as number;
                const ok = evaluateArenaDualFlat(arena, resId, valuesByStringId, nid, dualStack, 0);
                if (ok && Number.isFinite(dualStack[1] as number)) {
                  J[i * m + j] = dualStack[1] as number;
                } else {
                  const xj = x[j] as number;
                  const eps = SQRT_EPS * Math.max(Math.abs(xj), 1.0);
                  valuesByStringId[nid] = xj + eps;
                  const perturbedVal = evaluateArenaRuntime(
                    arena,
                    resId,
                    valuesByStringId,
                    this.host.preValuesByStringId,
                  );
                  const R_perturbed = Number.isFinite(perturbedVal) ? perturbedVal : (R[i] as number);
                  J[i * m + j] = (R_perturbed - (R[i] as number)) / eps;
                  valuesByStringId[nid] = xj;
                }
              }
            }
          }

          let singular = false;
          if (m === 1 && !hasBoolVars && sysBlock._isJacInvariantBetweenEvents !== true) {
            const d0 = J[0] as number;
            if (!Number.isFinite(d0) || Math.abs(d0) < 1e-15) {
              singular = true;
            } else {
              negR[0] = -(R[0] as number) / d0;
            }
          } else if (m === 2 && !hasBoolVars && sysBlock._isJacInvariantBetweenEvents !== true) {
            const j00 = J[0] as number,
              j01 = J[1] as number,
              j10 = J[2] as number,
              j11 = J[3] as number;
            const det = j00 * j11 - j01 * j10;
            if (!Number.isFinite(det) || Math.abs(det) < 1e-15) {
              singular = true;
            } else {
              const invDet = 1.0 / det;
              const r0 = R[0] as number,
                r1 = R[1] as number;
              negR[0] = (-r0 * j11 + r1 * j01) * invDet;
              negR[1] = (-r1 * j00 + r0 * j10) * invDet;
            }
          } else {
            let fact: LUFactorizationFlat;
            if (!hasBoolVars) {
              if (!sysBlock._cachedFactJ || sysBlock._cachedFactJ.length !== m * m) {
                sysBlock._cachedFactJ = new Float64Array(m * m);
                sysBlock._cachedPiv = new Int32Array(m);
                sysBlock._cachedScale = new Float64Array(m);
              }
              const factJ = sysBlock._cachedFactJ;
              for (let k = 0; k < m * m; k++) factJ[k] = J[k] as number;
              fact = luFactorFlat(factJ, m, sysBlock._cachedPiv!, sysBlock._cachedScale!);
              sysBlock._cachedLuFact = fact;
              sysBlock._luEpoch = discreteEventEpoch;
            } else {
              fact = luFactorFlat(J, m, piv, scale);
            }

            for (let i = 0; i < m; i++) negR[i] = -(R[i] as number);
            luSolveFlat(fact, negR);
          }
          if (singular) {
            sysBlock._cachedLuFact = undefined;
            if (isLinearSystem && sysBlock._isJacInvariantBetweenEvents === true) {
              singularLuEpochMap.set(sysBlock, discreteEventEpoch);
            }
            for (let i = 0; i < m; i++) {
              x[i] = bestX[i]!;
              valuesByStringId[varNameIds[i] as number] = bestX[i]!;
            }
            break;
          }
        }
        let stepFinite = true;
        for (let i = 0; i < m; i++) {
          if (!Number.isFinite(negR[i] as number)) {
            stepFinite = false;
            break;
          }
        }
        if (!stepFinite) {
          for (let i = 0; i < m; i++) {
            x[i] = bestX[i]!;
            valuesByStringId[varNameIds[i] as number] = bestX[i]!;
          }
          break;
        }
        if (hasBoolVars) {
          if (maxContR > NEWTON_TOL) {
            for (let i = 0; i < m; i++) {
              if (cachedIsBoolVar[i] === 0) {
                let nx = (x[i] as number) + (negR[i] as number);
                if (Math.abs(nx) < 1e-13) nx = 0;
                x[i] = nx;
                valuesByStringId[varNameIds[i] as number] = nx;
              }
            }
          } else {
            let anyBoolChanged = false;
            for (let i = 0; i < m; i++) {
              if (cachedIsBoolVar[i] === 1) {
                const raw = (x[i] as number) + (negR[i] as number);
                const nx = Math.abs(raw) >= 0.5 ? 1 : 0;
                if (nx !== (x[i] as number)) {
                  anyBoolChanged = true;
                  x[i] = nx;
                  valuesByStringId[varNameIds[i] as number] = nx;
                }
              }
            }
            if (!anyBoolChanged && maxContR < NEWTON_TOL) {
              converged = true;
              for (let i = 0; i < m; i++) bestX[i] = x[i] as number;
              break;
            }
          }
        } else if (isLinearSystem) {
          for (let i = 0; i < m; i++) {
            const nx = (x[i] as number) + (negR[i] as number);
            x[i] = nx;
            bestX[i] = nx;
            valuesByStringId[varNameIds[i] as number] = nx;
          }
          converged = true;
          break;
        } else {
          // Armijo backtracking line search (reuses trialR on next iter so alpha=1 costs 0 extra evals)
          let accepted = false;
          let fullStepFinite = false;
          for (let alpha = 1.0; alpha >= 0.125; alpha *= 0.5) {
            for (let i = 0; i < m; i++) {
              trialX[i] = (x[i] as number) + alpha * (negR[i] as number);
            }
            const trialMaxR = evalBlockResiduals(trialX, trialR);
            if (alpha === 1.0 && Number.isFinite(trialMaxR)) {
              fullStepFinite = true;
            }
            if (trialMaxR < NEWTON_TOL) {
              for (let i = 0; i < m; i++) {
                x[i] = trialX[i]!;
                bestX[i] = trialX[i]!;
              }
              converged = true;
              accepted = true;
              break;
            }
            if (trialMaxR < (1 - 1e-4 * alpha) * maxR) {
              for (let i = 0; i < m; i++) {
                x[i] = trialX[i]!;
                R[i] = trialR[i]!;
              }
              if (trialMaxR < bestMaxR) {
                bestMaxR = trialMaxR;
                for (let i = 0; i < m; i++) bestX[i] = trialX[i]!;
              }
              maxR = trialMaxR;
              haveResidual = true;
              accepted = true;
              break;
            }
          }
          if (converged) break;
          if (!accepted) {
            if (fullStepFinite) {
              for (let i = 0; i < m; i++) {
                const nx = (x[i] as number) + (negR[i] as number);
                x[i] = nx;
                valuesByStringId[varNameIds[i] as number] = nx;
              }
            } else {
              for (let i = 0; i < m; i++) {
                x[i] = bestX[i]!;
                valuesByStringId[varNameIds[i] as number] = bestX[i]!;
              }
              break;
            }
          }
        }
      } catch {
        sysBlock._cachedLuFact = undefined;
        if (isLinearSystem && sysBlock._isJacInvariantBetweenEvents === true) {
          singularLuEpochMap.set(sysBlock, discreteEventEpoch);
        }
        if (sparseCache) {
          sparseCache.lu = undefined;
          sparseCache.luEpoch = undefined;
          sparseCache.hasSymbolic = false;
        }
        // Singular Jacobian — restore best finite iterate
        for (let i = 0; i < m; i++) {
          x[i] = bestX[i]!;
          valuesByStringId[varNameIds[i] as number] = bestX[i]!;
        }
        break;
      }
    }

    if (!converged) {
      for (let i = 0; i < m; i++) {
        x[i] = bestX[i]!;
      }
      if (this.host.isInAdaptiveTrialStage() && bestMaxR > 1e-2) {
        this.host.markAlgebraicDivergedInTrialStage();
      }
    }

    // Write converged/best finite values and update warm-start cache
    for (let i = 0; i < m; i++) {
      const nid = varNameIds[i] as number;
      const finalVal = Number.isFinite(x[i] as number) ? (x[i] as number) : (bestX[i] ?? 0);
      valuesByStringId[nid] = finalVal;
      wsVals[nid] = finalVal;
      wsValid[nid] = 1;
    }
  }

  /**
   * Propagates forward-mode dual sensitivities through a coupled algebraic system block
   * $F(z, y(s), s) = \text{lhs} - \text{rhs} = 0$ via the Implicit Function Theorem:
   * $$J_{\text{alg}} \dot{z} = -\left.\frac{\partial F}{\partial s}\right|_{\dot{z}=0}$$
   */
  public propagateSystemBlockDual(
    block: Extract<ArenaExecutionBlock, { type: "system" }>,
    valuesByStringId: Float64Array,
    dualEnv: Dual[],
  ): void {
    const m = block.vars.length;
    if (m === 0) return;

    const arena = this.host.arena;
    const useSparse = m >= SPARSE_SCC_THRESHOLD;
    this.ensureNewtonCapacity(m, !useSparse);

    const J = this.newtonScratchMat;
    const rhsVec = this.newtonScratchNegR;
    const piv = this.newtonScratchPiv;
    const scale = this.newtonScratchScale;
    const dualStack = this.newtonScratchDualStack;

    const sysBlock = block as SystemExecutionBlock;
    let cachedVarIds: Int32Array | undefined = sysBlock._varNameIds;
    let cachedResIds: Int32Array | undefined = sysBlock._resExprIds;
    if (!cachedVarIds || !cachedResIds) {
      cachedVarIds = new Int32Array(m);
      cachedResIds = new Int32Array(m);
      for (let i = 0; i < m; i++) {
        cachedVarIds[i] = arena.getVarNameId(block.vars[i] as number);
        const eqIdx = block.eqIdxs[i] as number;
        const lhsId = arena.getEqLhs(eqIdx);
        const rhsId = arena.getEqRhs(eqIdx);
        cachedResIds[i] = arena.addBinaryExpr(BinOp.Sub, lhsId, rhsId);
      }
      sysBlock._varNameIds = cachedVarIds;
      sysBlock._resExprIds = cachedResIds;
    }

    // 1. Freeze block unknown dual derivatives to 0 to evaluate partial derivative wrt upstream variables/seed
    for (let j = 0; j < m; j++) {
      const nid = cachedVarIds[j] as number;
      dualEnv[nid] = Dual.constant(valuesByStringId[nid] ?? 0);
    }

    for (let i = 0; i < m; i++) {
      const resId = cachedResIds[i] as number;
      const resDual = evaluateArenaDualExpression(arena, resId, dualEnv);
      rhsVec[i] = -(resDual ? resDual.dot : 0);
    }

    // 2. Assemble & solve J * z_dot = -dF/ds
    try {
      if (useSparse) {
        const sparseCache = getOrCreateSparseBlockCache(arena, sysBlock, cachedVarIds, cachedResIds, m);
        this.assembleSparseBlockJacobian(
          arena,
          sysBlock,
          sparseCache,
          cachedVarIds,
          cachedResIds,
          valuesByStringId,
          sparseCache.solScratch,
          null,
          this.host.getDiscreteEventEpoch(),
        );
        for (let i = 0; i < m; i++) sparseCache.rhsScratch[i] = rhsVec[i] as number;
        this.factorAndSolveSparseBlock(sparseCache, this.host.getDiscreteEventEpoch(), true);
        for (let j = 0; j < m; j++) {
          const nid = cachedVarIds[j] as number;
          const dotVal = sparseCache.solScratch[j] as number;
          dualEnv[nid] = new Dual(valuesByStringId[nid] ?? 0, isFinite(dotVal) ? dotVal : 0);
        }
      } else {
        for (let j = 0; j < m; j++) {
          const nid = cachedVarIds[j] as number;
          const xj = valuesByStringId[nid] ?? 0;
          for (let i = 0; i < m; i++) {
            const resId = cachedResIds[i] as number;
            const ok = evaluateArenaDualFlat(arena, resId, valuesByStringId, nid, dualStack, 0);
            if (ok) {
              J[i * m + j] = dualStack[1] as number;
            } else {
              const baseVal = evaluateArenaRuntime(arena, resId, valuesByStringId);
              const eps = SQRT_EPS * Math.max(Math.abs(xj), 1.0);
              valuesByStringId[nid] = xj + eps;
              const pertVal = evaluateArenaRuntime(arena, resId, valuesByStringId);
              valuesByStringId[nid] = xj;
              J[i * m + j] = ((isFinite(pertVal) ? pertVal : 0) - (isFinite(baseVal) ? baseVal : 0)) / eps;
            }
          }
        }

        const fact = luFactorFlat(J, m, piv, scale);
        luSolveFlat(fact, rhsVec);
        for (let j = 0; j < m; j++) {
          const nid = cachedVarIds[j] as number;
          const dotVal = rhsVec[j] as number;
          dualEnv[nid] = new Dual(valuesByStringId[nid] ?? 0, isFinite(dotVal) ? dotVal : 0);
        }
      }
    } catch {
      // Fallback if block Jacobian is singular: fixed-point dual propagation on RHS
      for (let iter = 0; iter < 5; iter++) {
        for (let i = 0; i < m; i++) {
          const varIdx = block.vars[i]!;
          const eqIdx = block.eqIdxs[i]!;
          const rhsId = arena.getEqRhs(eqIdx);
          const val = evaluateArenaDualExpression(arena, rhsId, dualEnv);
          if (val !== null) {
            const varNameId = arena.getVarNameId(varIdx);
            dualEnv[varNameId] = val;
          }
        }
      }
    }
  }

  /**
   * Inspects a coupled `system` block for Boolean/Integer discrete variables and partitions it
   * into a continuous $c \times c$ subsystem plus explicit discrete definitions when matched 1-to-1.
   */
  private getOrBuildMixedBlockMeta(arena: DAEBuilder, sysBlock: SystemExecutionBlock): MixedBlockMeta | null {
    const cached = mixedBlockMetaMap.get(sysBlock);
    if (cached !== undefined) return cached;

    const m = sysBlock.vars.length;
    const discByNameId = new Map<number, { varPos: number; isBool: boolean }>();
    const contPosList: number[] = [];

    for (let i = 0; i < m; i++) {
      const vIdx = sysBlock.vars[i] as number;
      const vt = arena.getVarType(vIdx);
      const nid = arena.getVarNameId(vIdx);
      if (vt === VarType.Boolean || vt === VarType.Integer) {
        discByNameId.set(nid, { varPos: i, isBool: vt === VarType.Boolean });
      } else {
        contPosList.push(i);
      }
    }

    if (discByNameId.size === 0) {
      mixedBlockMetaMap.set(sysBlock, null);
      return null;
    }

    const assignedDiscNameIds = new Set<number>();
    const discAssignments: MixedDiscreteAssignment[] = [];
    const contEqIndices: number[] = [];

    for (let k = 0; k < m; k++) {
      const eqIdx = sysBlock.eqIdxs[k] as number;
      const lhsId = arena.getEqLhs(eqIdx);
      const rhsId = arena.getEqRhs(eqIdx);

      let matchedNid: number | undefined;
      let defExprId = -1;

      if (lhsId >= 0 && arena.getExprKind(lhsId) === ExprKind.Name) {
        const lid = arena.getExprData1(lhsId);
        if (discByNameId.has(lid) && !assignedDiscNameIds.has(lid)) {
          matchedNid = lid;
          defExprId = rhsId;
        }
      }
      if (matchedNid === undefined && rhsId >= 0 && arena.getExprKind(rhsId) === ExprKind.Name) {
        const rid = arena.getExprData1(rhsId);
        if (discByNameId.has(rid) && !assignedDiscNameIds.has(rid)) {
          matchedNid = rid;
          defExprId = lhsId;
        }
      }

      if (matchedNid !== undefined && defExprId >= 0) {
        const info = discByNameId.get(matchedNid)!;
        assignedDiscNameIds.add(matchedNid);
        let effDefExprId = defExprId;
        if (info.isBool) {
          const vName = arena.interner.resolve(matchedNid) ?? "";
          const preReadyId = arena.interner.intern("$ms_pre_ready");
          effDefExprId = guardSubEpsBooleanRelations(arena, defExprId, vName, preReadyId);
        }
        discAssignments.push({
          varPos: info.varPos,
          nameId: matchedNid,
          defExprId: effDefExprId,
          isBool: info.isBool,
        });
      } else {
        contEqIndices.push(eqIdx);
      }
    }

    const canSolveDecoupled =
      discAssignments.length === discByNameId.size && contEqIndices.length === contPosList.length;

    const contPositions = Int32Array.from(contPosList);
    const contNameIds = new Int32Array(contPosList.length);
    const contResIds = new Int32Array(contEqIndices.length);
    for (let i = 0; i < contPosList.length; i++) {
      contNameIds[i] = arena.getVarNameId(sysBlock.vars[contPosList[i]!] as number);
    }
    for (let i = 0; i < contEqIndices.length; i++) {
      const eqIdx = contEqIndices[i]!;
      contResIds[i] = arena.addBinaryExpr(BinOp.Sub, arena.getEqLhs(eqIdx), arena.getEqRhs(eqIdx));
    }

    const cLen = contPosList.length;
    const dLen = discAssignments.length;
    const solverHost = this.host;
    const compiled = compileMixedBlockFunctions(
      {
        arena,
        get preValuesByStringId() {
          return solverHost.preValuesByStringId;
        },
        getNewtonScratchDualStack: () => this.newtonScratchDualStack,
      },
      contNameIds,
      contResIds,
      discAssignments,
    );
    const meta: MixedBlockMeta = {
      canSolveDecoupled,
      contPositions,
      contNameIds,
      contResIds,
      discAssignments,
      curDisc: new Int32Array(dLen),
      nextDisc: new Int32Array(dLen),
      bestDisc: new Int32Array(dLen),
      candDisc: new Int32Array(dLen),
      candNext: new Int32Array(dLen),
      bestCont: new Float64Array(cLen),
      modeLuCache: new Map<string, MixedModeLuEntry>(),
      compiledContRes: compiled.compiledContRes,
      compiledContJac: compiled.compiledContJac,
      compiledDiscSweep: compiled.compiledDiscSweep,
    };
    mixedBlockMetaMap.set(sysBlock, meta);
    return meta;
  }

  /**
   * Solves a mixed discrete (Boolean/Integer) + continuous algebraic block by decoupling the
   * $c \times c$ continuous Newton solve (no discontinuous discrete Jacobian columns) from outer
   * fixed-point mode updates on the discrete definitions until both subsystems agree.
   */
  private solveMixedDiscreteBlock(
    _sysBlock: SystemExecutionBlock,
    meta: MixedBlockMeta,
    valuesByStringId: Float64Array,
  ): void {
    const arena = this.host.arena;
    const preEnv = this.host.preValuesByStringId;
    const { contNameIds, contResIds, discAssignments } = meta;
    const c = contNameIds.length;
    const d = discAssignments.length;

    this.ensureWarmStartCapacity(valuesByStringId.length);
    const wsVals = this.algWarmStartVals;
    const wsValid = this.algWarmStartValid;

    if (c > 0) {
      this.ensureNewtonCapacity(c, true);
    }

    const normalizeDiscrete = (raw: number, isBool: boolean): number => {
      if (!Number.isFinite(raw)) return 0;
      return isBool ? (raw >= 0.5 ? 1 : 0) : Math.round(raw);
    };

    const modeKeyOf = (arr: Int32Array): string => {
      let k = "";
      for (let i = 0; i < d; i++) {
        k += i === 0 ? `${arr[i]}` : `,${arr[i]}`;
      }
      return k;
    };

    const solveContinuousSubSystem = (modeDisc: Int32Array, modeKey?: string): number => {
      if (c === 0) return 0;

      const x = this.newtonScratchX;
      const bestX = this.newtonScratchBestX;
      const R = this.newtonScratchR;
      const negR = this.newtonScratchNegR;
      const trialX = this.newtonScratchTrialX;
      const trialR = this.newtonScratchTrialR;
      const J = this.newtonScratchMat;
      const dualStack = this.newtonScratchDualStack;

      for (let i = 0; i < c; i++) {
        const nid = contNameIds[i]!;
        const initVal = wsValid[nid] === 1 ? wsVals[nid]! : (valuesByStringId[nid] ?? 0);
        const finite = Number.isFinite(initVal) ? initVal : 0;
        x[i] = finite;
        bestX[i] = finite;
      }

      const compiledContRes = meta.compiledContRes;
      const evalContR = compiledContRes
        ? (xVec: Float64Array, RVec: Float64Array): number => compiledContRes(valuesByStringId, xVec, RVec)
        : (xVec: Float64Array, RVec: Float64Array): number => {
            for (let i = 0; i < c; i++) valuesByStringId[contNameIds[i]!] = xVec[i]!;
            let mr = 0;
            for (let i = 0; i < c; i++) {
              const val = evaluateArenaRuntime(arena, contResIds[i]!, valuesByStringId, preEnv);
              if (Number.isFinite(val)) {
                RVec[i] = val;
                const a = Math.abs(val);
                if (a > mr) mr = a;
              } else {
                RVec[i] = 1e10;
                mr = Infinity;
              }
            }
            return mr;
          };

      let bestMaxR = Infinity;
      let haveR = false;
      let maxR = 0;
      const maxContIter = Math.min(NEWTON_MAX_ITER, 25);
      const mKey = modeKey ?? modeKeyOf(modeDisc);

      for (let iter = 0; iter < maxContIter; iter++) {
        if (!haveR) {
          maxR = evalContR(x, R);
        } else {
          for (let i = 0; i < c; i++) valuesByStringId[contNameIds[i]!] = x[i]!;
          haveR = false;
        }

        if (Number.isFinite(maxR) && maxR < bestMaxR) {
          bestMaxR = maxR;
          for (let i = 0; i < c; i++) bestX[i] = x[i]!;
        }
        if (maxR < NEWTON_TOL) {
          return maxR;
        }
        if (!Number.isFinite(maxR)) {
          for (let i = 0; i < c; i++) {
            x[i] = bestX[i]!;
            valuesByStringId[contNameIds[i]!] = bestX[i]!;
          }
          return bestMaxR;
        }

        // Mode-cached Chord-Newton fast path: reuse LU for this discrete mode across steps.
        let prevChordMaxR = Infinity;
        if (iter < 4) {
          const luEntry = meta.modeLuCache.get(mKey);
          const hasCachedLu = Boolean(luEntry && (c === 1 || c === 2 || luEntry.luFact));
          if (luEntry && hasCachedLu && (iter === 0 || maxR < prevChordMaxR * 0.25)) {
            prevChordMaxR = maxR;
            if (c === 1) {
              negR[0] = -R[0]! / luEntry.d0;
            } else if (c === 2) {
              negR[0] = (-R[0]! * luEntry.j3 + R[1]! * luEntry.j1) * luEntry.invDet;
              negR[1] = (-R[1]! * luEntry.j0 + R[0]! * luEntry.j2) * luEntry.invDet;
            } else if (luEntry.luFact) {
              for (let i = 0; i < c; i++) negR[i] = -R[i]!;
              luSolveFlat(luEntry.luFact, negR);
            }
            let chordOk = true;
            for (let i = 0; i < c; i++) {
              const stepVal = negR[i]!;
              if (!Number.isFinite(stepVal)) {
                chordOk = false;
                break;
              }
              trialX[i] = x[i]! + stepVal;
            }
            if (chordOk) {
              const trialMaxR = evalContR(trialX, trialR);
              if (trialMaxR < NEWTON_TOL) {
                for (let i = 0; i < c; i++) {
                  x[i] = trialX[i]!;
                  bestX[i] = trialX[i]!;
                  valuesByStringId[contNameIds[i]!] = trialX[i]!;
                }
                return trialMaxR;
              }
              if (trialMaxR < bestMaxR) {
                bestMaxR = trialMaxR;
                for (let i = 0; i < c; i++) {
                  bestX[i] = trialX[i]!;
                  x[i] = trialX[i]!;
                  R[i] = trialR[i]!;
                }
                maxR = trialMaxR;
                if (trialMaxR < prevChordMaxR * 0.25 && iter < 3) {
                  haveR = true;
                  continue;
                }
              } else {
                for (let i = 0; i < c; i++) valuesByStringId[contNameIds[i]!] = x[i]!;
              }
            }
          }
        }

        try {
          if (meta.compiledContJac) {
            meta.compiledContJac(valuesByStringId, x, R, J);
          } else {
            for (let j = 0; j < c; j++) {
              const nid = contNameIds[j]!;
              const xj = x[j]!;
              for (let i = 0; i < c; i++) {
                const resId = contResIds[i]!;
                const ok = evaluateArenaDualFlat(arena, resId, valuesByStringId, nid, dualStack, 0);
                if (ok && Number.isFinite(dualStack[1]!)) {
                  J[i * c + j] = dualStack[1]!;
                } else {
                  const eps = SQRT_EPS * Math.max(Math.abs(xj), 1.0);
                  valuesByStringId[nid] = xj + eps;
                  const pv = evaluateArenaRuntime(arena, resId, valuesByStringId, preEnv);
                  const rPert = Number.isFinite(pv) ? pv : R[i]!;
                  J[i * c + j] = (rPert - R[i]!) / eps;
                  valuesByStringId[nid] = xj;
                }
              }
            }
          }

          let luEntry = meta.modeLuCache.get(mKey);
          if (!luEntry && meta.modeLuCache.size < 32) {
            luEntry = {
              d0: 0,
              j0: 0,
              j1: 0,
              j2: 0,
              j3: 0,
              invDet: 0,
              factJ: null,
              piv: null,
              scale: null,
              luFact: null,
            };
            meta.modeLuCache.set(mKey, luEntry);
          }

          if (c === 1) {
            const d0 = J[0]!;
            if (!Number.isFinite(d0) || Math.abs(d0) < 1e-15) {
              for (let i = 0; i < c; i++) {
                x[i] = bestX[i]!;
                valuesByStringId[contNameIds[i]!] = bestX[i]!;
              }
              return bestMaxR;
            }
            negR[0] = -R[0]! / d0;
            if (luEntry) luEntry.d0 = d0;
          } else if (c === 2) {
            const j0 = J[0]!,
              j1 = J[1]!,
              j2 = J[2]!,
              j3 = J[3]!;
            const det = j0 * j3 - j1 * j2;
            if (!Number.isFinite(det) || Math.abs(det) < 1e-15) {
              for (let i = 0; i < c; i++) {
                x[i] = bestX[i]!;
                valuesByStringId[contNameIds[i]!] = bestX[i]!;
              }
              return bestMaxR;
            }
            const invDet = 1.0 / det;
            negR[0] = (-R[0]! * j3 + R[1]! * j1) * invDet;
            negR[1] = (-R[1]! * j0 + R[0]! * j2) * invDet;
            if (luEntry) {
              luEntry.invDet = invDet;
              luEntry.j0 = j0;
              luEntry.j1 = j1;
              luEntry.j2 = j2;
              luEntry.j3 = j3;
            }
          } else {
            const factJ = luEntry?.factJ && luEntry.factJ.length === c * c ? luEntry.factJ : new Float64Array(c * c);
            const pivBuf = luEntry?.piv && luEntry.piv.length === c ? luEntry.piv : new Int32Array(c);
            const scaleBuf = luEntry?.scale && luEntry.scale.length === c ? luEntry.scale : new Float64Array(c);
            for (let k = 0; k < c * c; k++) factJ[k] = J[k]!;
            const fact = luFactorFlat(factJ, c, pivBuf, scaleBuf);
            if (luEntry) {
              luEntry.factJ = factJ;
              luEntry.piv = pivBuf;
              luEntry.scale = scaleBuf;
              luEntry.luFact = fact;
            }
            for (let i = 0; i < c; i++) negR[i] = -R[i]!;
            luSolveFlat(fact, negR);
          }

          let stepFinite = true;
          for (let i = 0; i < c; i++) {
            if (!Number.isFinite(negR[i]!)) {
              stepFinite = false;
              break;
            }
          }
          if (!stepFinite) {
            for (let i = 0; i < c; i++) {
              x[i] = bestX[i]!;
              valuesByStringId[contNameIds[i]!] = bestX[i]!;
            }
            return bestMaxR;
          }

          let accepted = false;
          let fullFinite = false;
          for (let alpha = 1.0; alpha >= 0.125; alpha *= 0.5) {
            for (let i = 0; i < c; i++) {
              trialX[i] = x[i]! + alpha * negR[i]!;
            }
            const trialMaxR = evalContR(trialX, trialR);
            if (alpha === 1.0 && Number.isFinite(trialMaxR)) fullFinite = true;
            if (trialMaxR < NEWTON_TOL) {
              for (let i = 0; i < c; i++) {
                x[i] = trialX[i]!;
                bestX[i] = trialX[i]!;
                valuesByStringId[contNameIds[i]!] = trialX[i]!;
              }
              return trialMaxR;
            }
            if (trialMaxR < (1 - 1e-4 * alpha) * maxR) {
              for (let i = 0; i < c; i++) {
                x[i] = trialX[i]!;
                R[i] = trialR[i]!;
              }
              if (trialMaxR < bestMaxR) {
                bestMaxR = trialMaxR;
                for (let i = 0; i < c; i++) bestX[i] = trialX[i]!;
              }
              maxR = trialMaxR;
              haveR = true;
              accepted = true;
              break;
            }
          }
          if (!accepted) {
            if (fullFinite) {
              for (let i = 0; i < c; i++) {
                const nx = x[i]! + negR[i]!;
                x[i] = nx;
                valuesByStringId[contNameIds[i]!] = nx;
              }
            } else {
              for (let i = 0; i < c; i++) {
                x[i] = bestX[i]!;
                valuesByStringId[contNameIds[i]!] = bestX[i]!;
              }
              return bestMaxR;
            }
          }
        } catch {
          for (let i = 0; i < c; i++) {
            x[i] = bestX[i]!;
            valuesByStringId[contNameIds[i]!] = bestX[i]!;
          }
          return bestMaxR;
        }
      }

      for (let i = 0; i < c; i++) {
        valuesByStringId[contNameIds[i]!] = bestX[i]!;
      }
      return bestMaxR;
    };

    const { curDisc, nextDisc, bestDisc, candDisc, candNext, bestCont } = meta;

    const usePreDisc =
      !this.host.isInAdaptiveTrialStage() &&
      this.host.preBufferInitialized === true &&
      preEnv !== undefined &&
      preEnv.length > 0;
    for (let i = 0; i < d; i++) {
      const da = discAssignments[i]!;
      const rawSeed =
        usePreDisc && da.nameId < preEnv.length ? (preEnv[da.nameId] ?? 0) : (valuesByStringId[da.nameId] ?? 0);
      const norm = normalizeDiscrete(rawSeed, da.isBool);
      curDisc[i] = norm;
      bestDisc[i] = norm;
      valuesByStringId[da.nameId] = norm;
    }

    let visitedModes: Set<string> | null = null;

    let bestContR = Infinity;
    let bestMismatch = d + 1;
    let converged = false;

    for (let outer = 0; outer < 16; outer++) {
      const contR = solveContinuousSubSystem(curDisc);

      // Snapshot solved continuous values for current discrete mode
      for (let i = 0; i < c; i++) {
        const v = valuesByStringId[contNameIds[i]!] ?? 0;
        if (Number.isFinite(v)) {
          wsVals[contNameIds[i]!] = v;
          wsValid[contNameIds[i]!] = 1;
        }
      }

      // Sweep discrete assignments (Gauss-Seidel up to min(d, 4) passes for chained discrete defs)
      for (let i = 0; i < d; i++) nextDisc[i] = curDisc[i]!;
      const gsPasses = Math.min(d, 4);
      const compiledDiscSweep = meta.compiledDiscSweep;
      for (let pass = 0; pass < gsPasses; pass++) {
        let passChanged = false;
        if (compiledDiscSweep) {
          passChanged = compiledDiscSweep(valuesByStringId, nextDisc);
        } else {
          for (let i = 0; i < d; i++) {
            const da = discAssignments[i]!;
            const raw = evaluateArenaRuntime(arena, da.defExprId, valuesByStringId, preEnv);
            const nv = normalizeDiscrete(raw, da.isBool);
            if (nv !== nextDisc[i]!) {
              nextDisc[i] = nv;
              valuesByStringId[da.nameId] = nv;
              passChanged = true;
            }
          }
        }
        if (!passChanged) break;
      }

      let changedCount = 0;
      for (let i = 0; i < d; i++) {
        if (nextDisc[i] !== curDisc[i]) changedCount++;
      }

      // Track best mode seen (prefer small continuous residual + minimal discrete inconsistency)
      const contOk = contR < 1e-4;
      const bestContOk = bestContR < 1e-4;
      if (
        (contOk && !bestContOk) ||
        (contOk === bestContOk && (changedCount < bestMismatch || (changedCount === bestMismatch && contR < bestContR)))
      ) {
        bestContR = contR;
        bestMismatch = changedCount;
        for (let i = 0; i < d; i++) bestDisc[i] = curDisc[i]!;
        for (let i = 0; i < c; i++) bestCont[i] = valuesByStringId[contNameIds[i]!] ?? 0;
      }

      if (changedCount === 0 && contR < NEWTON_TOL) {
        converged = true;
        break;
      }

      if (changedCount === 0) {
        // Discrete mode settled, restore best continuous if needed and exit
        break;
      }

      if (!visitedModes) {
        visitedModes = new Set<string>();
        visitedModes.add(modeKeyOf(curDisc));
      }
      const key = modeKeyOf(nextDisc);
      if (visitedModes.has(key)) {
        // Discrete cycle (e.g., Coulomb friction stick-slip sf<->sb oscillation while locked=1 was skipped).
        // Search untried Boolean discrete configurations (prioritizing locked=1) for an exact fixed point.
        // For multi-device blocks (e.g., CoupledClutches with 3 clutches in series), restrict search to
        // Boolean variables that varied in the cycle or share their component prefix (<= 5 slots).
        let escapedToExact = false;
        const allBoolSlots: number[] = [];
        for (let i = 0; i < d; i++) {
          if (discAssignments[i]!.isBool) allBoolSlots.push(i);
        }
        let searchBoolSlots = allBoolSlots;
        if (allBoolSlots.length > 5) {
          const variedPrefixes = new Set<string>();
          const variedSlotSet = new Set<number>();
          const firstModeStr = visitedModes.values().next().value as string | undefined;
          const refVals = firstModeStr ? firstModeStr.split(",").map(Number) : [];
          for (const mStr of visitedModes) {
            const parts = mStr.split(",").map(Number);
            for (const slot of allBoolSlots) {
              if (parts[slot] !== refVals[slot]) {
                variedSlotSet.add(slot);
                const nm = arena.interner.resolve(discAssignments[slot]!.nameId) ?? "";
                const dot = nm.lastIndexOf(".");
                if (dot > 0) variedPrefixes.add(nm.slice(0, dot + 1));
              }
            }
          }
          const focused: number[] = [];
          for (const slot of allBoolSlots) {
            if (variedSlotSet.has(slot)) {
              focused.push(slot);
              continue;
            }
            const nm = arena.interner.resolve(discAssignments[slot]!.nameId) ?? "";
            const dot = nm.lastIndexOf(".");
            if (dot > 0 && variedPrefixes.has(nm.slice(0, dot + 1))) {
              focused.push(slot);
            }
          }
          if (focused.length > 0 && focused.length <= 5) {
            searchBoolSlots = focused;
          }
        }

        if (searchBoolSlots.length > 0 && searchBoolSlots.length <= 5) {
          const lockedMaskBits = searchBoolSlots.map((slot) => {
            const nm = arena.interner.resolve(discAssignments[slot]!.nameId) ?? "";
            return nm.endsWith(".locked") || nm === "locked" ? 1 : 0;
          });
          const numMasks = 1 << searchBoolSlots.length;
          const masks: number[] = [];
          for (let m = 0; m < numMasks; m++) masks.push(m);
          masks.sort((a, b) => {
            // Put pure locked=1 mask(s) first, then fewer active flags
            let aLocked = 0;
            let bLocked = 0;
            let aBits = 0;
            let bBits = 0;
            for (let k = 0; k < searchBoolSlots.length; k++) {
              const aOn = (a >> k) & 1;
              const bOn = (b >> k) & 1;
              if (aOn) aBits++;
              if (bOn) bBits++;
              if (lockedMaskBits[k] === 1) {
                aLocked += aOn;
                bLocked += bOn;
              }
            }
            if (aLocked !== bLocked) return bLocked - aLocked;
            return aBits - bBits;
          });

          for (const mask of masks) {
            for (let i = 0; i < d; i++) candDisc[i] = curDisc[i]!;
            for (let k = 0; k < searchBoolSlots.length; k++) {
              const slot = searchBoolSlots[k]!;
              candDisc[slot] = (mask >> k) & 1;
            }
            for (let i = 0; i < d; i++) {
              valuesByStringId[discAssignments[i]!.nameId] = candDisc[i]!;
            }
            for (let i = 0; i < d; i++) {
              const da = discAssignments[i]!;
              if (!da.isBool) {
                const nv = normalizeDiscrete(
                  evaluateArenaRuntime(arena, da.defExprId, valuesByStringId, preEnv),
                  false,
                );
                candDisc[i] = nv;
                valuesByStringId[da.nameId] = nv;
              }
            }
            const candKey = modeKeyOf(candDisc);
            if (visitedModes.has(candKey)) continue;
            visitedModes.add(candKey);

            const candContR = solveContinuousSubSystem(candDisc);
            for (let i = 0; i < d; i++) candNext[i] = candDisc[i]!;
            for (let pass = 0; pass < gsPasses; pass++) {
              let passChanged = false;
              for (let i = 0; i < d; i++) {
                const da = discAssignments[i]!;
                const nv = normalizeDiscrete(
                  evaluateArenaRuntime(arena, da.defExprId, valuesByStringId, preEnv),
                  da.isBool,
                );
                if (nv !== candNext[i]!) {
                  candNext[i] = nv;
                  valuesByStringId[da.nameId] = nv;
                  passChanged = true;
                }
              }
              if (!passChanged) break;
            }
            let candChanged = 0;
            for (let i = 0; i < d; i++) {
              if (candNext[i] !== candDisc[i]) candChanged++;
            }
            if (candChanged === 0 && candContR < NEWTON_TOL) {
              converged = true;
              escapedToExact = true;
              break;
            }
            if (
              candContR < 1e-4 &&
              (bestContR >= 1e-4 ||
                candChanged < bestMismatch ||
                (candChanged === bestMismatch && candContR < bestContR))
            ) {
              bestContR = candContR;
              bestMismatch = candChanged;
              for (let i = 0; i < d; i++) bestDisc[i] = candDisc[i]!;
              for (let i = 0; i < c; i++) bestCont[i] = valuesByStringId[contNameIds[i]!] ?? 0;
            }
          }
        }
        if (!escapedToExact) {
          for (let i = 0; i < d; i++) {
            valuesByStringId[discAssignments[i]!.nameId] = bestDisc[i]!;
          }
          for (let i = 0; i < c; i++) {
            valuesByStringId[contNameIds[i]!] = bestCont[i]!;
          }
          solveContinuousSubSystem(bestDisc);
        }
        break;
      }

      visitedModes.add(key);
      for (let i = 0; i < d; i++) {
        curDisc[i] = nextDisc[i]!;
        valuesByStringId[discAssignments[i]!.nameId] = nextDisc[i]!;
      }
    }

    if (!converged && this.host.isInAdaptiveTrialStage() && bestContR > 1e-2) {
      this.host.markAlgebraicDivergedInTrialStage();
    }

    for (let i = 0; i < d; i++) {
      const da = discAssignments[i]!;
      const finalDisc = normalizeDiscrete(valuesByStringId[da.nameId] ?? 0, da.isBool);
      valuesByStringId[da.nameId] = finalDisc;
      wsVals[da.nameId] = finalDisc;
      wsValid[da.nameId] = 1;
    }
    for (let i = 0; i < c; i++) {
      const nid = contNameIds[i]!;
      const finalCont = valuesByStringId[nid] ?? 0;
      wsVals[nid] = finalCont;
      wsValid[nid] = 1;
    }
  }
}
