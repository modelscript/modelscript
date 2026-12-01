// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Dual numbers for forward-mode Automatic Differentiation, WASM Jacobian column evaluation,
 * expression purity bitset computation, and shared evaluator utilities.
 */

import { BinOp, type DAEBuilder, ExprKind } from "../wasm_dae.js";
import type { CachedTable1D } from "../wasm_table.js";

const _purityCache = new WeakMap<DAEBuilder, { exprCount: number; mask: Uint8Array }>();

/**
 * Computes a bottom-up purity bitset (`1` = pure scalar numeric subtree safe for
 * `dae_evalExpr` / `dae_evalDualJacobianColumn`, `0` = requires TS fallback).
 */
export function computeArenaExprPurityBitset(arena: DAEBuilder): Uint8Array {
  const cached = _purityCache.get(arena);
  if (cached && cached.exprCount === arena.exprCount) return cached.mask;

  const n = arena.exprCount;
  const mask = new Uint8Array(n);
  for (let id = 0; id < n; id++) {
    const k = arena.getExprKind(id);
    if (k === ExprKind.RealLiteral || k === ExprKind.IntLiteral || k === ExprKind.BoolLiteral || k === ExprKind.Name) {
      mask[id] = 1;
    } else if (k === ExprKind.Der || k === ExprKind.Pre) {
      const inner = arena.getExprData1(id);
      mask[id] = inner >= 0 && inner < id ? mask[inner]! : 0;
    } else if (k === ExprKind.Negate || k === ExprKind.Unary) {
      const l = arena.getExprLeft(id);
      mask[id] = l >= 0 && l < id ? mask[l]! : 0;
    } else if (k === ExprKind.Binary) {
      const l = arena.getExprLeft(id);
      const r = arena.getExprRight(id);
      mask[id] = l >= 0 && l < id && r >= 0 && r < id && mask[l] === 1 && mask[r] === 1 ? 1 : 0;
    } else {
      mask[id] = 0;
    }
  }
  _purityCache.set(arena, { exprCount: n, mask });
  return mask;
}

export function readNumericLookup(values: Float64Array | Map<number, number>, id: number): number | undefined {
  const mapLike = values as unknown as { get?: (k: number) => number | undefined };
  if (typeof mapLike.get === "function") {
    return mapLike.get(id);
  }
  return (values as Float64Array)[id];
}

/**
 * Evaluates a column of the DAE equation Jacobian `d(residual[eqIndices])/d(var[seedVarId])`
 * directly in WASM linear memory via `dae_evalDualJacobianColumn` (zero Dual heap allocations).
 * Returns `null` if the arena is not backed by WASM or if `MSX_WASM_EVAL === "ts"`.
 */
export function evaluateArenaDualJacobianColumnWasm(
  arena: DAEBuilder,
  eqIndices: Int32Array | number[],
  varValues: Float64Array,
  seedVarId: number,
): Float64Array | null {
  if (typeof process !== "undefined" && process.env?.["MSX_WASM_EVAL"] === "ts") return null;
  const exp = arena.exports;
  if (arena.ptr === 0 || !exp || typeof exp.dae_evalDualJacobianColumn !== "function") return null;

  const nEqs = eqIndices.length;
  if (nEqs === 0) return new Float64Array(0);

  const eqPtr = exp.alloc(nEqs * 4);
  const valPtr = exp.alloc(varValues.byteLength);
  const outPtr = exp.alloc(nEqs * 8);
  try {
    new Int32Array(exp.memory.buffer, eqPtr, nEqs).set(eqIndices);
    new Float64Array(exp.memory.buffer, valPtr, varValues.length).set(varValues);
    exp.dae_evalDualJacobianColumn(arena.ptr, nEqs, eqPtr, valPtr, seedVarId, outPtr);
    const col = new Float64Array(nEqs);
    col.set(new Float64Array(exp.memory.buffer, outPtr, nEqs));
    return col;
  } finally {
    exp.free(eqPtr);
    exp.free(valPtr);
    exp.free(outPtr);
  }
}

/**
 * Dual numbers for forward-mode automatic differentiation.
 * A dual number `(val, dot)` represents a value `val` along with its
 * derivative `dot` with respect to a seed variable.
 */
export class Dual {
  constructor(
    public readonly val: number,
    public readonly dot: number,
  ) {}

  static constant(v: number): Dual {
    return new Dual(v, 0);
  }

  static variable(v: number): Dual {
    return new Dual(v, 1);
  }

  add(b: Dual): Dual {
    return new Dual(this.val + b.val, this.dot + b.dot);
  }

  sub(b: Dual): Dual {
    return new Dual(this.val - b.val, this.dot - b.dot);
  }

  mul(b: Dual): Dual {
    return new Dual(this.val * b.val, this.val * b.dot + this.dot * b.val);
  }

  div(b: Dual): Dual {
    const b2 = b.val * b.val;
    return new Dual(this.val / b.val, (this.dot * b.val - this.val * b.dot) / b2);
  }

  pow(b: Dual): Dual {
    if (b.dot === 0) {
      const v = this.val ** b.val;
      return new Dual(v, b.val * this.val ** (b.val - 1) * this.dot);
    }
    if (this.dot === 0) {
      const v = this.val ** b.val;
      return new Dual(v, v * Math.log(this.val) * b.dot);
    }
    const v = this.val ** b.val;
    const d = v * ((b.val * this.dot) / this.val + b.dot * Math.log(this.val));
    return new Dual(v, d);
  }

  neg(): Dual {
    return new Dual(-this.val, -this.dot);
  }

  static sin(d: Dual): Dual {
    return new Dual(Math.sin(d.val), d.dot * Math.cos(d.val));
  }

  static cos(d: Dual): Dual {
    return new Dual(Math.cos(d.val), -d.dot * Math.sin(d.val));
  }

  static tan(d: Dual): Dual {
    const t = Math.tan(d.val);
    return new Dual(t, d.dot * (1 + t * t));
  }

  static asin(d: Dual): Dual {
    return new Dual(Math.asin(d.val), d.dot / Math.sqrt(1 - d.val * d.val));
  }

  static acos(d: Dual): Dual {
    return new Dual(Math.acos(d.val), -d.dot / Math.sqrt(1 - d.val * d.val));
  }

  static atan(d: Dual): Dual {
    return new Dual(Math.atan(d.val), d.dot / (1 + d.val * d.val));
  }

  static atan2(y: Dual, x: Dual): Dual {
    const r2 = x.val * x.val + y.val * y.val;
    return new Dual(Math.atan2(y.val, x.val), (x.val * y.dot - y.val * x.dot) / r2);
  }

  static exp(d: Dual): Dual {
    const ev = Math.exp(d.val);
    return new Dual(ev, d.dot * ev);
  }

  static log(d: Dual): Dual {
    return new Dual(Math.log(d.val), d.dot / d.val);
  }

  static log10(d: Dual): Dual {
    return new Dual(Math.log10(d.val), d.dot / (d.val * Math.LN10));
  }

  static sqrt(d: Dual): Dual {
    const sv = Math.sqrt(d.val);
    return new Dual(sv, d.dot / (2 * sv));
  }

  static abs(d: Dual): Dual {
    const sign = d.val > 0 ? 1 : d.val < 0 ? -1 : 0;
    return new Dual(Math.abs(d.val), d.dot * sign);
  }

  static sign(d: Dual): Dual {
    const s = d.val > 0 ? 1 : d.val < 0 ? -1 : 0;
    return new Dual(s, 0);
  }

  static sinh(d: Dual): Dual {
    return new Dual(Math.sinh(d.val), d.dot * Math.cosh(d.val));
  }

  static cosh(d: Dual): Dual {
    return new Dual(Math.cosh(d.val), d.dot * Math.sinh(d.val));
  }

  static tanh(d: Dual): Dual {
    const th = Math.tanh(d.val);
    return new Dual(th, d.dot * (1 - th * th));
  }

  static min(a: Dual, b: Dual): Dual {
    return a.val <= b.val ? a : b;
  }

  static max(a: Dual, b: Dual): Dual {
    return a.val >= b.val ? a : b;
  }

  static floor(d: Dual): Dual {
    return new Dual(Math.floor(d.val), 0);
  }

  static ceil(d: Dual): Dual {
    return new Dual(Math.ceil(d.val), 0);
  }
}

export function collectArgIds(arena: DAEBuilder, baseExprId: number, firstElem: number, count: number): number[] {
  if (count === 0) return [];
  const ids = [firstElem];
  for (let i = 1; i < count; i++) {
    ids.push(arena.getExprLeft(baseExprId + i));
  }
  return ids;
}

export function inspectTimeTableArg(
  arena: DAEBuilder,
  timeArgId: number | undefined,
  funcName: string,
  cached: CachedTable1D | null,
): { isAlreadyScaled: boolean; isAlreadyShifted: boolean } {
  let isAlreadyScaled = false;
  let isAlreadyShifted = false;
  if (timeArgId !== undefined && timeArgId >= 0) {
    const k = arena.getExprKind(timeArgId);
    if (k === ExprKind.Name) {
      const name = arena.interner.resolve(arena.getExprData1(timeArgId)) ?? "";
      if (name === "time") {
        return { isAlreadyScaled: false, isAlreadyShifted: false };
      }
      if (name === "timeScaled" || name.endsWith(".timeScaled")) {
        isAlreadyScaled = true;
      }
    } else if (k === ExprKind.Binary) {
      const op = arena.getExprData1(timeArgId) as BinOp;
      if (op === BinOp.Div || op === BinOp.ElemDiv) {
        isAlreadyScaled = true;
        const leftId = arena.getExprLeft(timeArgId);
        if (leftId >= 0 && arena.getExprKind(leftId) === ExprKind.Binary) {
          const leftOp = arena.getExprData1(leftId) as BinOp;
          if (leftOp === BinOp.Sub || leftOp === BinOp.ElemSub) {
            isAlreadyShifted = true;
          }
        }
      } else if (op === BinOp.Sub || op === BinOp.ElemSub) {
        isAlreadyShifted = true;
      }
    }
  }
  if (!isAlreadyScaled && (funcName.includes("CombiTimeTable_getValue") || cached?.hasTimeScaled)) {
    isAlreadyScaled = true;
  }
  return { isAlreadyScaled, isAlreadyShifted };
}
