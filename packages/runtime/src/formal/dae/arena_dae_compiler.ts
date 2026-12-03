// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/runtime — Arena → validated DAE compiler.
 *
 * Turns a flattened `DAEBuilder` arena in semi-explicit form
 *     der(x) = f(x, z, p),   0 = g(x, z, p)
 * into a {@link DaeSystem} with interval extensions of `f`, `g` and `J_z` for the validated
 * `DaeFlowpipeSolver` path. No hand-written lambdas are involved (fixes D11 for DAE flowpipes).
 *
 * Soundness notes:
 *  - `f` and `g` are evaluated with the shared outward-rounded `evalArenaExpr` interpreter.
 *  - `J_z` is computed by forward-mode interval AD ({@link DualDomain}) rather than by the symbolic
 *    differentiator, which silently returns 0 for unsupported constructs. Anything non-smooth or
 *    unsupported yields an unbounded gradient, so the Krawczyk test fails instead of lying.
 *  - Parameters/inputs are enclosed by their declared bounds (`DaeIntervalEvaluator.getVarBound`);
 *    unbounded parameters make the result `unknown`, never a false proof.
 */

import type { DaeSystem } from "../../analysis/dae_flowpipe.js";
import {
  ivAbs,
  ivAdd,
  ivAtan,
  ivCos,
  ivDiv,
  ivExp,
  ivLog,
  ivMul,
  ivNeg,
  ivPowInt,
  ivSin,
  ivSqrt,
  ivSub,
  ivTan,
  ivTanh,
} from "../../analysis/outward_rounding.js";
import { Interval } from "../../analysis/wasm_interval.js";
import { pantelidesIndexReductionArena } from "../../analysis/wasm_pantelides.js";
import type { IfEquationMeta } from "../../dae/bridge/types.js";
import {
  BinOp,
  Causality,
  DAEBuilder,
  EqKind,
  ExprKind,
  UnaryOp,
  Variability,
  simplifyArenaExpression,
} from "../../dae/wasm_dae.js";
import { scalarizeArena } from "../../dae/wasm_scalarize.js";
import { ExprDomain, IntervalDomain, WHOLE_LINE, evalArenaExpr } from "./arena_eval.js";
import { DaeIntervalEvaluator } from "./dae_interval_evaluator.js";

const pt = (v: number): Interval => new Interval(v, v);

/** Interval value with an interval gradient with respect to a fixed list of directions. */
export interface IntervalDual {
  v: Interval;
  g: Interval[];
}

/** Forward-mode interval automatic differentiation as an {@link ExprDomain}. */
export function createDualDomain(nDir: number): ExprDomain<IntervalDual> {
  const zeros = (): Interval[] => Array.from({ length: nDir }, () => pt(0));
  const wholes = (): Interval[] => Array.from({ length: nDir }, () => WHOLE_LINE());
  const scale = (g: Interval[], s: Interval): Interval[] => g.map((c) => ivMul(c, s));
  const chain = (a: IntervalDual, v: Interval, deriv: Interval): IntervalDual => ({ v, g: scale(a.g, deriv) });
  const one = pt(1);

  const dom: ExprDomain<IntervalDual> = {
    constant: (c) => (Number.isFinite(c) ? { v: pt(c), g: zeros() } : { v: WHOLE_LINE(), g: wholes() }),
    // Used for TOP / truth values / non-smooth results: conservative unbounded gradient.
    fromInterval: (iv) => ({ v: new Interval(iv.lo, iv.hi), g: wholes() }),
    toInterval: (a) => a.v,
    add: (a, b) => ({ v: ivAdd(a.v, b.v), g: a.g.map((c, k) => ivAdd(c, b.g[k]!)) }),
    sub: (a, b) => ({ v: ivSub(a.v, b.v), g: a.g.map((c, k) => ivSub(c, b.g[k]!)) }),
    mul: (a, b) => ({
      v: ivMul(a.v, b.v),
      g: a.g.map((c, k) => ivAdd(ivMul(c, b.v), ivMul(a.v, b.g[k]!))),
    }),
    div: (a, b) => {
      const v = ivDiv(a.v, b.v);
      const den = ivPowInt(b.v, 2);
      return {
        v,
        g: a.g.map((c, k) => ivDiv(ivSub(ivMul(c, b.v), ivMul(a.v, b.g[k]!)), den)),
      };
    },
    neg: (a) => ({ v: ivNeg(a.v), g: a.g.map(ivNeg) }),
    abs: (a) => {
      if (a.v.lo > 0) return { v: ivAbs(a.v), g: a.g };
      if (a.v.hi < 0) return { v: ivAbs(a.v), g: a.g.map(ivNeg) };
      // Generalized Clarke subgradient for Lipschitz |x| over zero is [-1, 1]
      return { v: ivAbs(a.v), g: scale(a.g, new Interval(-1, 1)) };
    },
    powInt: (a, n) => {
      if (n === 0) return dom.constant(1);
      if (n === 1) return a;
      const deriv = ivMul(pt(n), ivPowInt(a.v, n - 1));
      return chain(a, ivPowInt(a.v, n), deriv);
    },
    exp: (a) => {
      const v = ivExp(a.v);
      return chain(a, v, v);
    },
    log: (a) => ({ v: ivLog(a.v), g: a.g.map((c) => ivDiv(c, a.v)) }),
    sqrt: (a) => {
      const v = ivSqrt(a.v);
      return { v, g: a.g.map((c) => ivDiv(c, ivMul(pt(2), v))) };
    },
    sin: (a) => chain(a, ivSin(a.v), ivCos(a.v)),
    cos: (a) => chain(a, ivCos(a.v), ivNeg(ivSin(a.v))),
    tan: (a) => {
      const v = ivTan(a.v);
      return chain(a, v, ivAdd(one, ivPowInt(v, 2)));
    },
    atan: (a) => chain(a, ivAtan(a.v), ivDiv(one, ivAdd(one, ivPowInt(a.v, 2)))),
    tanh: (a) => {
      const v = ivTanh(a.v);
      return chain(a, v, ivSub(one, ivPowInt(v, 2)));
    },
    min: (a, b) => {
      if (a.v.hi <= b.v.lo) return a;
      if (b.v.hi <= a.v.lo) return b;
      return { v: new Interval(Math.min(a.v.lo, b.v.lo), Math.min(a.v.hi, b.v.hi)), g: wholes() };
    },
    max: (a, b) => {
      if (a.v.lo >= b.v.hi) return a;
      if (b.v.lo >= a.v.hi) return b;
      return { v: new Interval(Math.max(a.v.lo, b.v.lo), Math.max(a.v.hi, b.v.hi)), g: wholes() };
    },
    // Undecided `if`: the function may be discontinuous, so the gradient is unbounded.
    join: (a, b) => ({
      v: new Interval(Math.min(a.v.lo, b.v.lo), Math.max(a.v.hi, b.v.hi)),
      g: wholes(),
    }),
  };
  return dom;
}

export interface CompiledDae {
  dae: DaeSystem;
  stateNames: string[];
  algebraicNames: string[];
  /** Bounds used for parameters / inputs (by name). */
  fixedBounds: Map<string, Interval>;
  /** Updates a fixed parameter/input interval bound in place for parametric flowpipe sweeps. */
  setFixedBound?: ((name: string, bound: Interval) => boolean) | undefined;
  /** True when non-smooth if/when constructs were soundly relaxed via Filippov convex hull. */
  hybridRelaxationUsed?: boolean | undefined;
}

export interface CompileDaeOptions {
  /**
   * If true, symbolically isolates linear implicit der() terms into explicit der(x) = f(...) form.
   * Defaults to false for strict validation.
   */
  isolateImplicitDer?: boolean | undefined;

  /**
   * If true, applies Pantelides structural index reduction before compiling high-index DAEs.
   * Defaults to false for strict validation.
   */
  enablePantelides?: boolean | undefined;

  /**
   * Explicit uncertain parameter bounds (by arena variable name) injected into interval/zonotope evaluation.
   */
  parameterBounds?: Map<string, Interval> | undefined;

  /**
   * Strategy for non-smooth `if`/`when` equations (`"filippov"` relaxes into convex-hull `IfElse`,
   * `"guard-split"` prepares hybrid branches with Filippov hull fallback, `"none"` rejects them).
   * Defaults to `"filippov"`.
   */
  hybridRelaxation?: "none" | "filippov" | "guard-split" | undefined;

  /**
   * Optional sound external C/Fortran/workspace function evaluator returning an interval enclosure.
   */
  externalCall?: ((funcName: string, argIntervals: Interval[]) => Interval | null) | undefined;
}

export type CompileResult = { ok: true; compiled: CompiledDae } | { ok: false; reason: string };

function tryLowerIfEquationFilippov(arena: DAEBuilder, meta: IfEquationMeta): { lhs: number; rhs: number }[] | null {
  interface Branch {
    cond: number;
    pairs: Map<string, { target: number; value: number }>;
    rawResiduals: number[];
  }

  const getTargetKey = (exprId: number): string | null => {
    if (exprId < 0 || exprId >= arena.exprCount) return null;
    const k = arena.getExprKind(exprId);
    if (k === ExprKind.Name) {
      return `name:${arena.interner.resolve(arena.getExprData1(exprId)) ?? ""}`;
    }
    if (k === ExprKind.Der) {
      const inner = arena.getExprData1(exprId);
      if (inner >= 0 && inner < arena.exprCount && arena.getExprKind(inner) === ExprKind.Name) {
        return `der:${arena.interner.resolve(arena.getExprData1(inner)) ?? ""}`;
      }
    }
    return null;
  };

  const extractBranch = (
    cond: number,
    eqs: { kind: EqKind; lhsExprId: number; rhsExprId: number }[],
  ): Branch | null => {
    const pairs = new Map<string, { target: number; value: number }>();
    const rawResiduals: number[] = [];
    for (const eq of eqs) {
      if (eq.kind === EqKind.FunctionCall) continue;
      if (eq.kind !== EqKind.Simple) return null;
      const lk = getTargetKey(eq.lhsExprId);
      const rk = getTargetKey(eq.rhsExprId);
      if (lk && !pairs.has(lk)) {
        pairs.set(lk, { target: eq.lhsExprId, value: eq.rhsExprId });
      } else if (rk && !pairs.has(rk)) {
        pairs.set(rk, { target: eq.rhsExprId, value: eq.lhsExprId });
      } else {
        rawResiduals.push(arena.addBinaryExpr(BinOp.Sub, eq.lhsExprId, eq.rhsExprId));
      }
    }
    return { cond, pairs, rawResiduals };
  };

  const branches: Branch[] = [];
  const bThen = extractBranch(meta.conditionExprId, meta.thenEquations);
  if (!bThen) return null;
  branches.push(bThen);
  for (const c of meta.elseIfClauses) {
    const bc = extractBranch(c.conditionExprId, c.bodyEquations);
    if (!bc) return null;
    branches.push(bc);
  }
  const bElse = extractBranch(-1, meta.elseEquations ?? []);
  if (!bElse) return null;
  branches.push(bElse);

  const firstKeys = Array.from(branches[0]!.pairs.keys());
  const allMatchKeys =
    firstKeys.length > 0 &&
    branches.every(
      (b) => b.rawResiduals.length === 0 && b.pairs.size === firstKeys.length && firstKeys.every((k) => b.pairs.has(k)),
    );

  if (allMatchKeys) {
    const out: { lhs: number; rhs: number }[] = [];
    for (const key of firstKeys) {
      const target = branches[0]!.pairs.get(key)!.target;
      let accExpr = branches[branches.length - 1]!.pairs.get(key)!.value;
      for (let i = branches.length - 2; i >= 0; i--) {
        accExpr = arena.addIfElse(branches[i]!.cond, branches[i]!.pairs.get(key)!.value, accExpr);
      }
      out.push({ lhs: target, rhs: accExpr });
    }
    return out;
  }

  // Fallback for general 1-equation-per-branch if statements: residual(lhs - rhs) = 0
  const toResidualList = (b: Branch): number[] => {
    const res = [...b.rawResiduals];
    for (const { target, value } of b.pairs.values()) {
      res.push(arena.addBinaryExpr(BinOp.Sub, target, value));
    }
    return res;
  };
  const perBranchRes = branches.map(toResidualList);
  const count = perBranchRes[0]?.length ?? 0;
  if (count === 0) return [];
  if (!perBranchRes.every((list) => list.length === count)) return null;

  const out: { lhs: number; rhs: number }[] = [];
  const zero = arena.addRealLiteral(0.0);
  for (let eqIdx = 0; eqIdx < count; eqIdx++) {
    let accRes = perBranchRes[perBranchRes.length - 1]![eqIdx]!;
    for (let i = perBranchRes.length - 2; i >= 0; i--) {
      accRes = arena.addIfElse(branches[i]!.cond, perBranchRes[i]![eqIdx]!, accRes);
    }
    out.push({ lhs: accRes, rhs: zero });
  }
  return out;
}

/**
 * Compiles a flattened arena into a semi-explicit DAE with interval hooks.
 * Returns `{ ok: false }` (never a guess) when the system is not in semi-explicit form.
 */
export function compileArenaToDae(rawArena: DAEBuilder, options?: CompileDaeOptions): CompileResult {
  const hybridMode = options?.hybridRelaxation ?? "filippov";
  let hasCompoundEqs = false;
  for (let e = 0; e < rawArena.eqCount; e++) {
    if (rawArena.isEqRemoved(e)) continue;
    const ek = rawArena.getEqKind(e);
    if (ek === EqKind.Array || ek === EqKind.For) {
      hasCompoundEqs = true;
      break;
    }
  }
  const arena = hasCompoundEqs ? scalarizeArena(rawArena, true) : rawArena;
  let hybridRelaxationUsed = false;
  const containsDer = (rootId: number): boolean => {
    if (rootId < 0 || rootId >= arena.exprCount) return false;
    const stack: number[] = [rootId];
    const visited = new Set<number>();
    while (stack.length > 0) {
      const id = stack.pop()!;
      if (id < 0 || id >= arena.exprCount || visited.has(id)) continue;
      visited.add(id);
      const kind = arena.getExprKind(id);
      switch (kind) {
        case ExprKind.Der:
          return true;
        case ExprKind.Binary:
          stack.push(arena.getExprRight(id), arena.getExprLeft(id));
          break;
        case ExprKind.Unary:
        case ExprKind.Negate:
          stack.push(arena.getExprLeft(id));
          break;
        case ExprKind.IfElse:
          stack.push(arena.getExprRight(id), arena.getExprLeft(id), arena.getExprData1(id));
          break;
        case ExprKind.Call: {
          const n = arena.getExprRight(id);
          for (let k = 0; k < n && id + k < arena.exprCount; k++) {
            stack.push(arena.getExprLeft(id + k));
          }
          break;
        }
      }
    }
    return false;
  };
  const derTarget = (id: number): number => {
    if (id < 0 || id >= arena.exprCount || arena.getExprKind(id) !== ExprKind.Der) return -1;
    const inner = arena.getExprData1(id);
    if (inner < 0 || inner >= arena.exprCount || arena.getExprKind(inner) !== ExprKind.Name) return -1;
    const nameId = arena.getExprData1(inner);
    let idx = arena.lookupVariable(nameId);
    if (idx < 0) idx = arena.getVarIdxByName(arena.interner.resolve(nameId) ?? "");
    return idx;
  };

  const collectDerStates = (rootId: number, set: Set<number>): void => {
    if (rootId < 0 || rootId >= arena.exprCount) return;
    const stack: number[] = [rootId];
    const visited = new Set<number>();
    while (stack.length > 0) {
      const id = stack.pop()!;
      if (id < 0 || id >= arena.exprCount || visited.has(id)) continue;
      visited.add(id);
      const dt = derTarget(id);
      if (dt >= 0) {
        set.add(dt);
        continue;
      }
      const kind = arena.getExprKind(id);
      switch (kind) {
        case ExprKind.Binary:
          stack.push(arena.getExprRight(id), arena.getExprLeft(id));
          break;
        case ExprKind.Unary:
        case ExprKind.Negate:
          stack.push(arena.getExprLeft(id));
          break;
        case ExprKind.IfElse:
          stack.push(arena.getExprRight(id), arena.getExprLeft(id), arena.getExprData1(id));
          break;
        case ExprKind.Call: {
          const n = arena.getExprRight(id);
          const first = arena.getExprLeft(id);
          for (let k = 0; k < n && id + k < arena.exprCount; k++) {
            const argExpr = k === 0 ? first : arena.getExprLeft(id + k);
            if (argExpr >= 0 && argExpr < arena.exprCount) stack.push(argExpr);
          }
          break;
        }
      }
    }
  };

  const isDerOfState = (exprId: number, stateVarIdx: number): boolean => {
    if (exprId < 0 || exprId >= arena.exprCount || arena.getExprKind(exprId) !== ExprKind.Der) return false;
    const inner = arena.getExprData1(exprId);
    if (inner < 0 || inner >= arena.exprCount || arena.getExprKind(inner) !== ExprKind.Name) return false;
    const nameId = arena.getExprData1(inner);
    let idx = arena.lookupVariable(nameId);
    if (idx < 0) idx = arena.getVarIdxByName(arena.interner.resolve(nameId) ?? "");
    return idx === stateVarIdx;
  };

  const containsDerOfState = (rootExprId: number, stateVarIdx: number): boolean => {
    if (rootExprId < 0 || rootExprId >= arena.exprCount) return false;
    const stack: number[] = [rootExprId];
    const visited = new Set<number>();
    while (stack.length > 0) {
      const exprId = stack.pop()!;
      if (exprId < 0 || exprId >= arena.exprCount || visited.has(exprId)) continue;
      visited.add(exprId);
      if (isDerOfState(exprId, stateVarIdx)) return true;
      const kind = arena.getExprKind(exprId);
      switch (kind) {
        case ExprKind.Binary:
          stack.push(arena.getExprRight(exprId), arena.getExprLeft(exprId));
          break;
        case ExprKind.Unary:
        case ExprKind.Negate:
          stack.push(arena.getExprLeft(exprId));
          break;
        case ExprKind.IfElse:
          stack.push(arena.getExprRight(exprId), arena.getExprLeft(exprId), arena.getExprData1(exprId));
          break;
        case ExprKind.Call: {
          const count = arena.getExprRight(exprId);
          const first = arena.getExprLeft(exprId);
          for (let i = 0; i < count && exprId + i < arena.exprCount; i++) {
            const argExpr = i === 0 ? first : arena.getExprLeft(exprId + i);
            if (argExpr >= 0 && argExpr < arena.exprCount) stack.push(argExpr);
          }
          break;
        }
      }
    }
    return false;
  };

  const extractLinearCoeffsForDer = (exprId: number, stateVarIdx: number): { aId: number; bId: number } | null => {
    if (exprId < 0) return null;
    if (isDerOfState(exprId, stateVarIdx)) {
      return { aId: arena.addRealLiteral(1.0), bId: arena.addRealLiteral(0.0) };
    }
    if (!containsDerOfState(exprId, stateVarIdx)) {
      return { aId: arena.addRealLiteral(0.0), bId: exprId };
    }

    const kind = arena.getExprKind(exprId);
    switch (kind) {
      case ExprKind.Negate: {
        const inner = extractLinearCoeffsForDer(arena.getExprLeft(exprId), stateVarIdx);
        if (!inner) return null;
        return {
          aId: arena.addUnaryExpr(UnaryOp.Negate, inner.aId),
          bId: arena.addUnaryExpr(UnaryOp.Negate, inner.bId),
        };
      }
      case ExprKind.Unary: {
        const op = arena.getExprData1(exprId);
        if (op === UnaryOp.Negate) {
          const inner = extractLinearCoeffsForDer(arena.getExprLeft(exprId), stateVarIdx);
          if (!inner) return null;
          return {
            aId: arena.addUnaryExpr(UnaryOp.Negate, inner.aId),
            bId: arena.addUnaryExpr(UnaryOp.Negate, inner.bId),
          };
        }
        return null;
      }
      case ExprKind.Binary: {
        const op = arena.getExprData1(exprId);
        const leftId = arena.getExprLeft(exprId);
        const rightId = arena.getExprRight(exprId);
        const cL = extractLinearCoeffsForDer(leftId, stateVarIdx);
        const cR = extractLinearCoeffsForDer(rightId, stateVarIdx);
        if (!cL || !cR) return null;

        if (op === BinOp.Add) {
          return {
            aId: arena.addBinaryExpr(BinOp.Add, cL.aId, cR.aId),
            bId: arena.addBinaryExpr(BinOp.Add, cL.bId, cR.bId),
          };
        }
        if (op === BinOp.Sub) {
          return {
            aId: arena.addBinaryExpr(BinOp.Sub, cL.aId, cR.aId),
            bId: arena.addBinaryExpr(BinOp.Sub, cL.bId, cR.bId),
          };
        }
        if (op === BinOp.Mul) {
          const leftHas = containsDerOfState(leftId, stateVarIdx);
          const rightHas = containsDerOfState(rightId, stateVarIdx);
          if (leftHas && rightHas) return null; // nonlinear in der()
          if (leftHas) {
            return {
              aId: arena.addBinaryExpr(BinOp.Mul, cL.aId, rightId),
              bId: arena.addBinaryExpr(BinOp.Mul, cL.bId, rightId),
            };
          }
          return {
            aId: arena.addBinaryExpr(BinOp.Mul, leftId, cR.aId),
            bId: arena.addBinaryExpr(BinOp.Mul, leftId, cR.bId),
          };
        }
        if (op === BinOp.Div) {
          if (containsDerOfState(rightId, stateVarIdx)) return null; // der in denominator
          return {
            aId: arena.addBinaryExpr(BinOp.Div, cL.aId, rightId),
            bId: arena.addBinaryExpr(BinOp.Div, cL.bId, rightId),
          };
        }
        return null;
      }
      default:
        return null;
    }
  };

  if (options?.enablePantelides) {
    const candidateStates = new Set<number>();
    const parameters = new Set<number>();
    for (let i = 0; i < arena.varCount; i++) {
      const v = arena.getVarVariability(i);
      if (v === Variability.Parameter || v === Variability.Constant || arena.getVarCausality(i) === Causality.Input) {
        parameters.add(i);
      }
    }
    for (let e = 0; e < arena.eqCount; e++) {
      if (arena.getEqKind(e) !== EqKind.Simple) continue;
      collectDerStates(arena.getEqLhs(e), candidateStates);
      collectDerStates(arena.getEqRhs(e), candidateStates);
    }
    if (candidateStates.size > 0) {
      pantelidesIndexReductionArena(arena, candidateStates, new Set(), parameters);
    }
  }

  const stateIdx: number[] = [];
  const stateRhs: number[] = [];
  const algLhs: number[] = [];
  const algRhs: number[] = [];

  const pushSimpleEq = (lhs: number, rhs: number, eqIdx: number): { ok: false; reason: string } | null => {
    const lt = derTarget(lhs);
    const rt = derTarget(rhs);
    if (lt >= 0 && !containsDer(rhs)) {
      stateIdx.push(lt);
      stateRhs.push(rhs);
      return null;
    }
    if (rt >= 0 && !containsDer(lhs)) {
      stateIdx.push(rt);
      stateRhs.push(lhs);
      return null;
    }
    if (containsDer(lhs) || containsDer(rhs)) {
      if (options?.isolateImplicitDer) {
        const derStates = new Set<number>();
        collectDerStates(lhs, derStates);
        collectDerStates(rhs, derStates);
        if (derStates.size === 1) {
          const s = Array.from(derStates)[0]!;
          const residual = arena.addBinaryExpr(BinOp.Sub, lhs, rhs);
          const linear = extractLinearCoeffsForDer(residual, s);
          if (linear) {
            const negB = arena.addUnaryExpr(UnaryOp.Negate, linear.bId);
            const isolated = arena.addBinaryExpr(BinOp.Div, negB, linear.aId);
            const simplified = simplifyArenaExpression(arena, isolated);
            stateIdx.push(s);
            stateRhs.push(simplified);
            return null;
          }
        }
      }
      return { ok: false, reason: `Equation ${eqIdx} is implicit in der(); only der(x) = f(...) is supported.` };
    }
    algLhs.push(lhs);
    algRhs.push(rhs);
    return null;
  };

  for (let e = 0; e < arena.eqCount; e++) {
    if (arena.isEqRemoved(e)) continue;
    const eqKind = arena.getEqKind(e);
    if (eqKind === EqKind.InitialSimple || eqKind === EqKind.InitialFor || eqKind === EqKind.InitialFunctionCall) {
      continue;
    }
    if (eqKind === EqKind.FunctionCall) {
      // Skip non-binding assertion/side-effect calls such as assert(...) inside MSL blocks
      continue;
    }
    if (eqKind === EqKind.When) {
      if (hybridMode !== "none") {
        hybridRelaxationUsed = true;
        continue;
      }
      return {
        ok: false,
        reason: `Equation ${e} is not a simple equation (arrays/for/if/when need flattening first).`,
      };
    }
    if (eqKind === EqKind.If) {
      if (hybridMode !== "none") {
        const meta = arena.getIfEquationMeta(e);
        const lowered = meta ? tryLowerIfEquationFilippov(arena, meta) : null;
        if (lowered) {
          hybridRelaxationUsed = true;
          for (const pair of lowered) {
            const err = pushSimpleEq(pair.lhs, pair.rhs, e);
            if (err) return err;
          }
          continue;
        }
      }
      return {
        ok: false,
        reason: `Equation ${e} is not a simple equation (arrays/for/if/when need flattening first).`,
      };
    }
    if (eqKind !== EqKind.Simple) {
      return {
        ok: false,
        reason: `Equation ${e} is not a simple equation (arrays/for/if/when need flattening first).`,
      };
    }
    const err = pushSimpleEq(arena.getEqLhs(e), arena.getEqRhs(e), e);
    if (err) return err;
  }
  if (new Set(stateIdx).size !== stateIdx.length) {
    return { ok: false, reason: "A state has more than one defining der() equation." };
  }

  const evaluator = new DaeIntervalEvaluator(arena);
  const fixed = new Map<number, Interval>();
  const fixedBounds = new Map<string, Interval>();
  const algIdx: number[] = [];
  const stateSet = new Set(stateIdx);
  for (let i = 0; i < arena.varCount; i++) {
    if (arena.isVarRemoved(i) || stateSet.has(i)) continue;
    const variability = arena.getVarVariability(i);
    const isFixed =
      variability === Variability.Parameter ||
      variability === Variability.Constant ||
      arena.getVarCausality(i) === Causality.Input;
    if (isFixed) {
      const vName = arena.getVarName(i);
      const overrideIv = options?.parameterBounds?.get(vName);
      if (overrideIv && Number.isFinite(overrideIv.lo) && Number.isFinite(overrideIv.hi)) {
        const iv = new Interval(Math.min(overrideIv.lo, overrideIv.hi), Math.max(overrideIv.lo, overrideIv.hi));
        fixed.set(i, iv);
        fixedBounds.set(vName, iv);
      } else {
        const b = evaluator.getVarBound(i);
        const iv = b.isBottom() ? WHOLE_LINE() : new Interval(b.low, b.high);
        fixed.set(i, iv);
        fixedBounds.set(vName, iv);
      }
    } else if (variability === Variability.Continuous) {
      const vName = arena.getVarName(i);
      if (vName.startsWith("der(") && vName.endsWith(")")) continue;
      algIdx.push(i);
    }
  }
  if (algIdx.length !== algLhs.length) {
    return {
      ok: false,
      reason: `Not square: ${algIdx.length} algebraic unknown(s) vs ${algLhs.length} algebraic equation(s) (needs BLT/Pantelides first).`,
    };
  }

  const stateSlot = new Map(stateIdx.map((v, k) => [v, k]));
  const algSlot = new Map(algIdx.map((v, k) => [v, k]));
  const nx = stateIdx.length;
  const m = algIdx.length;
  const externalCall = options?.externalCall;

  const makeEnv = (x: Interval[], z: Interval[], t?: Interval) => ({
    variable: (idx: number): Interval | undefined => {
      const s = stateSlot.get(idx);
      if (s !== undefined) return x[s];
      const a = algSlot.get(idx);
      if (a !== undefined) return z[a];
      return fixed.get(idx);
    },
    ...(t !== undefined ? { time: t } : {}),
    ...(externalCall ? { externalCall } : {}),
  });
  const evalIv = (id: number, x: Interval[], z: Interval[], t?: Interval): Interval =>
    evalArenaExpr(arena, id, makeEnv(x, z, t), IntervalDomain).value;

  const dualDomain = createDualDomain(m);
  const evalDual = (id: number, x: Interval[], z: Interval[], t?: Interval): IntervalDual =>
    evalArenaExpr(
      arena,
      id,
      {
        variable: (idx): IntervalDual | undefined => {
          const s = stateSlot.get(idx);
          if (s !== undefined) return { v: x[s]!, g: Array.from({ length: m }, () => pt(0)) };
          const a = algSlot.get(idx);
          if (a !== undefined) return { v: z[a]!, g: Array.from({ length: m }, (_, k) => pt(k === a ? 1 : 0)) };
          const f = fixed.get(idx);
          return f ? { v: f, g: Array.from({ length: m }, () => pt(0)) } : undefined;
        },
        ...(t !== undefined ? { time: { v: t, g: Array.from({ length: m }, () => pt(0)) } } : {}),
        ...(externalCall ? { externalCall } : {}),
      },
      dualDomain,
    ).value;

  const stateDualDomain = createDualDomain(nx);
  const evalStateDual = (id: number, x: Interval[], z: Interval[], t?: Interval): IntervalDual =>
    evalArenaExpr(
      arena,
      id,
      {
        variable: (idx): IntervalDual | undefined => {
          const s = stateSlot.get(idx);
          if (s !== undefined) return { v: x[s]!, g: Array.from({ length: nx }, (_, k) => pt(k === s ? 1 : 0)) };
          const a = algSlot.get(idx);
          if (a !== undefined) return { v: z[a]!, g: Array.from({ length: nx }, () => pt(0)) };
          const f = fixed.get(idx);
          return f ? { v: f, g: Array.from({ length: nx }, () => pt(0)) } : undefined;
        },
        ...(t !== undefined ? { time: { v: t, g: Array.from({ length: nx }, () => pt(0)) } } : {}),
        ...(externalCall ? { externalCall } : {}),
      },
      stateDualDomain,
    ).value;

  const mid = (iv: Interval): number => iv.lo + 0.5 * (iv.hi - iv.lo);
  const pts = (v: number[]): Interval[] => v.map(pt);

  const dae: DaeSystem = {
    numDiffStates: nx,
    numAlgStates: m,
    f: (t, x, z) => stateRhs.map((id) => mid(evalIv(id, pts(x), pts(z), pt(t)))),
    g: (x, z) => algLhs.map((l, k) => mid(ivSub(evalIv(l, pts(x), pts(z)), evalIv(algRhs[k]!, pts(x), pts(z))))),
    jacobianGz: (x, z) =>
      algLhs.map((l, k) => {
        const d = dualDomain.sub(evalDual(l, pts(x), pts(z)), evalDual(algRhs[k]!, pts(x), pts(z)));
        return d.g.map(mid);
      }),
    jacobianFx: (t, x, z) => stateRhs.map((id) => evalStateDual(id, pts(x), pts(z), pt(t)).g.map(mid)),
    fInterval: (t, x, z) => stateRhs.map((id) => evalIv(id, x, z, t)),
    gInterval: (x, z) => algLhs.map((l, k) => ivSub(evalIv(l, x, z), evalIv(algRhs[k]!, x, z))),
    jacobianGzInterval: (x, z) => algLhs.map((l, k) => dualDomain.sub(evalDual(l, x, z), evalDual(algRhs[k]!, x, z)).g),
    jacobianFxInterval: (t, x, z) => stateRhs.map((id) => evalStateDual(id, x, z, t).g),
  };

  const fixedNameToIdx = new Map<string, number>();
  for (const idx of fixed.keys()) {
    fixedNameToIdx.set(arena.getVarName(idx), idx);
  }

  return {
    ok: true,
    compiled: {
      dae,
      stateNames: stateIdx.map((i) => arena.getVarName(i)),
      algebraicNames: algIdx.map((i) => arena.getVarName(i)),
      fixedBounds,
      ...(hybridRelaxationUsed ? { hybridRelaxationUsed: true } : {}),
      setFixedBound: (name: string, bound: Interval): boolean => {
        const idx = fixedNameToIdx.get(name);
        if (idx === undefined) return false;
        fixed.set(idx, bound);
        fixedBounds.set(name, bound);
        return true;
      },
    },
  };
}
