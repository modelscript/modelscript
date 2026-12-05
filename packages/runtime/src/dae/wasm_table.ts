// SPDX-License-Identifier: AGPL-3.0-or-later

import { evaluateArenaExpression } from "./evaluator/symbolic_eval.js";
import type { ArenaValue } from "./evaluator/value_types.js";
import { DAEBuilder, ExprKind, UnaryOp } from "./wasm_dae.js";
import { getDefaultWasmExports, type WasmRuntimeExports } from "./wasm_loader.js";

export interface TableWasmExports extends WasmRuntimeExports {
  table_interpolate1D?: (ptr: number, n: number, nCols: number, colIdx: number, u: number) => number;
}

export type TableArrayLiteral = number | null | TableArrayLiteral[];

/**
 * Matches `Modelica.Blocks.Types.Smoothness` (1-based enumeration ordinals).
 */
export const TableSmoothness = {
  LinearSegments: 1,
  ContinuousDerivative: 2, // Akima C1
  ConstantSegments: 3,
  MonotoneContinuousDerivative1: 4, // Fritsch-Butland C1
  MonotoneContinuousDerivative2: 5, // Steffen C1
  ModifiedContinuousDerivative: 6, // Makima C1
} as const;

/**
 * Matches `Modelica.Blocks.Types.Extrapolation` (1-based enumeration ordinals).
 */
export const TableExtrapolation = {
  HoldLastPoint: 1,
  LastTwoPoints: 2,
  Periodic: 3,
  NoExtrapolation: 4,
} as const;

/**
 * Matches `Modelica.Blocks.Types.TimeEvents` (1-based enumeration ordinals).
 */
export const TableTimeEvents = {
  Always: 1,
  AtDiscontinuities: 2,
  NoTimeEvents: 3,
} as const;

export type Spline1DSegment = readonly [number, number, number]; // [a, b, c] with dx^3, dx^2, dx
export type Spline2DPatch = Float64Array; // 15 Akima bivariate coefficients

export interface CachedTable1D {
  table: number[][];
  columns: number[];
  shiftTime: number;
  timeScale: number;
  startTime: number;
  hasTimeScaled?: boolean;
  smoothness?: number;
  extrapolation?: number;
  timeEvents?: number;
  is2D?: boolean;
  spline1D?: Map<number, Spline1DSegment[]>;
  spline2D?: Spline2DPatch[] | Spline1DSegment[];
  spline2DMode?: "none" | "1d-row" | "1d-col" | "2d";
}

const cachedTablesByArena = new WeakMap<DAEBuilder, Map<number, CachedTable1D>>();

function isNearlyEqual(a: number, b: number): boolean {
  const scale = Math.max(1.0, Math.abs(a), Math.abs(b));
  return Math.abs(a - b) <= 1e-12 * scale;
}

function wrapPeriodic(u: number, uMin: number, uMax: number): number {
  const T = uMax - uMin;
  if (!(T > 0) || !Number.isFinite(u)) return uMin;
  if (u >= uMin && u <= uMax) return u;
  let shifted = u;
  if (shifted < uMin) {
    const k = Math.ceil((uMin - shifted) / T);
    shifted += k * T;
    while (shifted < uMin) shifted += T;
  } else if (shifted > uMax) {
    const k = Math.floor((shifted - uMax) / T);
    shifted -= k * T;
    while (shifted > uMax) shifted -= T;
  }
  return shifted;
}

function parseEnumOrdinal(val: ArenaValue | null, mapping: Record<string, number>, fallback: number): number {
  if (typeof val === "number" && Number.isFinite(val)) {
    return Math.round(val);
  }
  if (typeof val === "string") {
    const tail = val.includes(".") ? val.slice(val.lastIndexOf(".") + 1) : val;
    if (tail in mapping) return mapping[tail]!;
    const parsed = Number(tail);
    if (Number.isFinite(parsed)) return Math.round(parsed);
  }
  return fallback;
}

const SMOOTHNESS_NAMES: Record<string, number> = {
  LinearSegments: TableSmoothness.LinearSegments,
  ContinuousDerivative: TableSmoothness.ContinuousDerivative,
  ConstantSegments: TableSmoothness.ConstantSegments,
  MonotoneContinuousDerivative1: TableSmoothness.MonotoneContinuousDerivative1,
  MonotoneContinuousDerivative2: TableSmoothness.MonotoneContinuousDerivative2,
  ModifiedContinuousDerivative: TableSmoothness.ModifiedContinuousDerivative,
};

const EXTRAPOLATION_NAMES: Record<string, number> = {
  HoldLastPoint: TableExtrapolation.HoldLastPoint,
  LastTwoPoints: TableExtrapolation.LastTwoPoints,
  Periodic: TableExtrapolation.Periodic,
  NoExtrapolation: TableExtrapolation.NoExtrapolation,
};

const TIME_EVENTS_NAMES: Record<string, number> = {
  Always: TableTimeEvents.Always,
  AtDiscontinuities: TableTimeEvents.AtDiscontinuities,
  NoTimeEvents: TableTimeEvents.NoTimeEvents,
};

export function extractTableArrayLiteral(arena: DAEBuilder, exprId: number): TableArrayLiteral {
  if (exprId < 0) return null;
  const kind = arena.getExprKind(exprId);
  if (kind === ExprKind.IntLiteral) return arena.getExprData1(exprId);
  if (kind === ExprKind.RealLiteral) return arena.getExprRealValue(exprId);
  if (kind === ExprKind.BoolLiteral) return arena.getExprData1(exprId) !== 0 ? 1 : 0;
  if (kind === ExprKind.EnumLiteral) return arena.getExprData1(exprId);
  if (kind === ExprKind.Negate) {
    const inner = extractTableArrayLiteral(arena, arena.getExprLeft(exprId));
    return typeof inner === "number" ? -inner : null;
  }
  if (kind === ExprKind.Unary) {
    const op = arena.getExprData1(exprId) as UnaryOp;
    const inner = extractTableArrayLiteral(arena, arena.getExprLeft(exprId));
    if (typeof inner !== "number") return null;
    if (op === UnaryOp.Negate) return -inner;
    if (op === UnaryOp.Not) return inner === 0 ? 1 : 0;
    return inner;
  }
  if (kind === ExprKind.ArrayCtor) {
    const count = arena.getExprData1(exprId);
    const redirect = arena.getExprRight(exprId);
    const baseId = redirect >= 0 && redirect !== 0xffffffff ? redirect : exprId;
    const elems: TableArrayLiteral[] = [];
    if (count > 0) {
      elems.push(extractTableArrayLiteral(arena, arena.getExprLeft(exprId)));
      for (let i = 1; i < count; i++) {
        elems.push(extractTableArrayLiteral(arena, arena.getExprLeft(baseId + i)));
      }
    }
    return elems;
  }
  return null;
}

function arenaValueToNumber(val: ArenaValue | null): number | null {
  if (typeof val === "number" && Number.isFinite(val)) return val;
  if (typeof val === "boolean") return val ? 1 : 0;
  return null;
}

function arenaValueToMatrix(val: ArenaValue | null): number[][] | null {
  if (!Array.isArray(val) || val.length === 0) return null;
  const matrix: number[][] = [];
  for (const row of val) {
    if (!Array.isArray(row)) return null;
    const numRow: number[] = [];
    for (const cell of row) {
      const n = arenaValueToNumber(cell);
      if (n === null) return null;
      numRow.push(n);
    }
    matrix.push(numRow);
  }
  return matrix;
}

function arenaValueToVector(val: ArenaValue | null): number[] | null {
  if (!Array.isArray(val)) return null;
  const vec: number[] = [];
  for (const elem of val) {
    const n = arenaValueToNumber(elem);
    if (n === null) return null;
    vec.push(n);
  }
  return vec;
}

function resolveExprNumber(arena: DAEBuilder, exprId: number): number | null {
  if (exprId < 0) return null;
  const lit = extractTableArrayLiteral(arena, exprId);
  if (typeof lit === "number" && Number.isFinite(lit)) return lit;
  const evald = evaluateArenaExpression(arena, exprId);
  return arenaValueToNumber(evald);
}

function resolveExprValue(arena: DAEBuilder, exprId: number): ArenaValue | null {
  if (exprId < 0) return null;
  const lit = extractTableArrayLiteral(arena, exprId);
  if (lit !== null) return lit as ArenaValue;
  return evaluateArenaExpression(arena, exprId);
}

function resolveVarScalar(arena: DAEBuilder, varName: string): number | undefined {
  const vIdx = arena.getVarIdxByName(varName);
  if (vIdx < 0) return undefined;
  const exprId = arena.getVarExpression(vIdx);
  if (exprId !== undefined && exprId >= 0) {
    const val = resolveExprNumber(arena, exprId);
    if (val !== null) return val;
  }
  const start = arena.getVarStartValue(vIdx);
  return Number.isFinite(start) ? start : undefined;
}

function resolveVarEnumOrdinal(
  arena: DAEBuilder,
  varName: string,
  mapping: Record<string, number>,
  fallback: number,
): number | undefined {
  const vIdx = arena.getVarIdxByName(varName);
  if (vIdx < 0) return undefined;
  const exprId = arena.getVarExpression(vIdx);
  if (exprId !== undefined && exprId >= 0) {
    if (arena.getExprKind(exprId) === ExprKind.EnumLiteral) {
      return arena.getExprData1(exprId);
    }
    const evald = evaluateArenaExpression(arena, exprId);
    if (evald !== null) {
      return parseEnumOrdinal(evald, mapping, fallback);
    }
  }
  const start = arena.getVarStartValue(vIdx);
  if (Number.isFinite(start) && start >= 1) {
    return Math.round(start);
  }
  return undefined;
}

function collectCallArgIds(arena: DAEBuilder, callExprId: number): number[] {
  const count = arena.getExprRight(callExprId);
  if (count <= 0) return [];
  const args = [arena.getExprLeft(callExprId)];
  for (let i = 1; i < count; i++) {
    args.push(arena.getExprLeft(callExprId + i));
  }
  return args;
}

/**
 * Find the largest row index `lo` in `0 .. n-2` with `table[lo][0] <= u`
 * (or the rightmost duplicate abscissa at `u`), matching C `findRowIndex`.
 */
function findRowIndex(table: number[][], u: number, startRow = 0): number {
  const n = table.length;
  if (n <= 1) return 0;
  let lo = startRow;
  let hi = n - 1;
  while (lo < hi - 1) {
    const mid = (lo + hi) >> 1;
    if ((table[mid]?.[0] ?? 0) <= u) lo = mid;
    else hi = mid;
  }
  while (hi < n - 1 && (table[hi]?.[0] ?? 0) <= u) {
    lo = hi;
    hi++;
  }
  return lo;
}

/**
 * Find interval index `lo` in `0 .. vals.length-2` for sorted ascending abscissae vector.
 */
function findGridIndex(vals: number[], u: number): number {
  const n = vals.length;
  if (n <= 1) return 0;
  let lo = 0;
  let hi = n - 1;
  while (lo < hi - 1) {
    const mid = (lo + hi) >> 1;
    if ((vals[mid] ?? 0) <= u) lo = mid;
    else hi = mid;
  }
  while (hi < n - 1 && (vals[hi] ?? 0) <= u) {
    lo = hi;
    hi++;
  }
  return lo;
}

/**
 * Compute 1D cubic Hermite spline segments `(a, b, c)` over `(xs, ys)`.
 * Matches `akimaSpline1DInit`, `makimaSpline1DInit`, `fritschButlandSpline1DInit`, `steffenSpline1DInit`.
 */
export function build1DCubicHermiteSegments(xs: number[], ys: number[], smoothness: number): Spline1DSegment[] {
  const n = Math.min(xs.length, ys.length);
  if (n < 2) return [];
  const segs: Spline1DSegment[] = [];

  if (n === 2) {
    const dx = xs[1]! - xs[0]!;
    const slope = Math.abs(dx) > 1e-15 ? (ys[1]! - ys[0]!) / dx : 0.0;
    segs.push([0, 0, slope]);
    return segs;
  }

  const isAkimaLike =
    smoothness === TableSmoothness.ContinuousDerivative || smoothness === TableSmoothness.ModifiedContinuousDerivative;

  if (isAkimaLike) {
    const isMakima = smoothness === TableSmoothness.ModifiedContinuousDerivative;
    const d = new Float64Array(n + 3);
    for (let i = 0; i < n - 1; i++) {
      const dx = xs[i + 1]! - xs[i]!;
      d[i + 2] = Math.abs(dx) > 1e-15 ? (ys[i + 1]! - ys[i]!) / dx : 0.0;
    }
    d[0] = 3 * d[2]! - 2 * d[3]!;
    d[1] = 2 * d[2]! - d[3]!;
    d[n + 1] = 2 * d[n]! - d[n - 1]!;
    d[n + 2] = 3 * d[n]! - 2 * d[n - 1]!;

    let c2: number;
    if (isMakima) {
      const denom0 =
        Math.abs(d[3]! - d[2]!) +
        Math.abs(d[1]! - d[0]!) +
        0.5 * Math.abs(d[3]! + d[2]!) +
        0.5 * Math.abs(d[1]! + d[0]!);
      if (denom0 > 0) {
        const a = (Math.abs(d[1]! - d[0]!) + 0.5 * Math.abs(d[1]! + d[0]!)) / denom0;
        c2 = (1 - a) * d[1]! + a * d[2]!;
      } else {
        c2 = 0.0;
      }
    } else {
      const denom0 = Math.abs(d[3]! - d[2]!) + Math.abs(d[1]! - d[0]!);
      if (denom0 > 0) {
        const a = Math.abs(d[1]! - d[0]!) / denom0;
        c2 = (1 - a) * d[1]! + a * d[2]!;
      } else {
        c2 = 0.5 * d[1]! + 0.5 * d[2]!;
      }
    }

    for (let i = 0; i < n - 1; i++) {
      const dx = xs[i + 1]! - xs[i]!;
      const c2Start = c2;
      if (isMakima) {
        const denom =
          Math.abs(d[i + 4]! - d[i + 3]!) +
          Math.abs(d[i + 2]! - d[i + 1]!) +
          0.5 * Math.abs(d[i + 4]! + d[i + 3]!) +
          0.5 * Math.abs(d[i + 2]! + d[i + 1]!);
        if (denom > 0) {
          const a = (Math.abs(d[i + 2]! - d[i + 1]!) + 0.5 * Math.abs(d[i + 2]! + d[i + 1]!)) / denom;
          c2 = (1 - a) * d[i + 2]! + a * d[i + 3]!;
        } else {
          c2 = 0.0;
        }
      } else {
        const denom = Math.abs(d[i + 4]! - d[i + 3]!) + Math.abs(d[i + 2]! - d[i + 1]!);
        if (denom > 0) {
          const a = Math.abs(d[i + 2]! - d[i + 1]!) / denom;
          c2 = (1 - a) * d[i + 2]! + a * d[i + 3]!;
        } else {
          c2 = 0.5 * d[i + 2]! + 0.5 * d[i + 3]!;
        }
      }
      if (Math.abs(dx) <= 1e-15) {
        segs.push([0, 0, c2Start]);
      } else {
        const c1 = (3 * d[i + 2]! - 2 * c2Start - c2) / dx;
        const c0 = (c2Start + c2 - 2 * d[i + 2]!) / (dx * dx);
        segs.push([c0, c1, c2Start]);
      }
    }
    return segs;
  }

  // Monotone Fritsch-Butland (4) or Steffen (5)
  const isSteffen = smoothness === TableSmoothness.MonotoneContinuousDerivative2;
  const d = new Float64Array(n - 1);
  for (let i = 0; i < n - 1; i++) {
    const dx = xs[i + 1]! - xs[i]!;
    d[i] = Math.abs(dx) > 1e-15 ? (ys[i + 1]! - ys[i]!) / dx : 0.0;
  }

  let c2 = d[0]!;
  for (let i = 0; i < n - 1; i++) {
    const dx = xs[i + 1]! - xs[i]!;
    const c2Start = c2;
    if (i === n - 2) {
      c2 = d[n - 2]!;
    } else if (d[i] === 0 || d[i + 1] === 0 || (d[i]! < 0 && d[i + 1]! > 0) || (d[i]! > 0 && d[i + 1]! < 0)) {
      c2 = 0.0;
    } else {
      const dxNext = xs[i + 2]! - xs[i + 1]!;
      if (isSteffen) {
        c2 = (d[i]! * dxNext + d[i + 1]! * dx) / (dx + dxNext);
        const halfAbsC2 = 0.5 * Math.abs(c2);
        const absDi = Math.abs(d[i]!);
        const absDi1 = Math.abs(d[i + 1]!);
        if (halfAbsC2 > absDi || halfAbsC2 > absDi1) {
          const twoSign = d[i]! > 0 ? 2 : -2;
          c2 = twoSign * (absDi < absDi1 ? absDi : absDi1);
        }
      } else {
        c2 = (3 * (dx + dxNext)) / ((dx + 2 * dxNext) / d[i]! + (dxNext + 2 * dx) / d[i + 1]!);
      }
    }

    if (Math.abs(dx) <= 1e-15) {
      segs.push([0, 0, c2Start]);
    } else {
      const c1 = (3 * d[i]! - 2 * c2Start - c2) / dx;
      const c0 = (c2Start + c2 - 2 * d[i]!) / (dx * dx);
      segs.push([c0, c1, c2Start]);
    }
  }
  return segs;
}

function getOrBuild1DSpline(
  table: number[][],
  colIdx: number,
  smoothness: number,
  splineMap?: Map<number, Spline1DSegment[]>,
): Spline1DSegment[] {
  const existing = splineMap?.get(colIdx);
  if (existing) return existing;
  const xs = table.map((row) => row[0] ?? 0);
  const ys = table.map((row) => row[colIdx] ?? 0);
  const built = build1DCubicHermiteSegments(xs, ys, smoothness);
  splineMap?.set(colIdx, built);
  return built;
}

function isSplineSmoothness(smoothness: number): boolean {
  return (
    smoothness === TableSmoothness.ContinuousDerivative ||
    smoothness === TableSmoothness.MonotoneContinuousDerivative1 ||
    smoothness === TableSmoothness.MonotoneContinuousDerivative2 ||
    smoothness === TableSmoothness.ModifiedContinuousDerivative
  );
}

/**
 * Evaluate 1D table column `colIdx` (0-based) at abscissa `u` with full support for
 * `Modelica.Blocks.Types.Smoothness` (1..6) and `Modelica.Blocks.Types.Extrapolation` (1..4).
 */
export function interpolate1DTable(
  table: number[][],
  colIdx: number,
  u: number,
  smoothness: number = TableSmoothness.LinearSegments,
  extrapolation: number = TableExtrapolation.HoldLastPoint,
  splineCache?: Map<number, Spline1DSegment[]>,
): number {
  if (!table || table.length === 0) return 0.0;
  const n = table.length;
  const nCols = table[0]?.length ?? 0;
  if (nCols === 0 || colIdx < 0 || colIdx >= nCols) return 0.0;

  // Keep existing compiled WASM fast path strictly for default LinearSegments + HoldLastPoint
  if (smoothness === TableSmoothness.LinearSegments && extrapolation === TableExtrapolation.HoldLastPoint) {
    const w = getDefaultWasmExports() as TableWasmExports | null;
    if (
      w &&
      typeof w.table_interpolate1D === "function" &&
      typeof w.alloc === "function" &&
      typeof w.free === "function"
    ) {
      const ptr = w.alloc(n * nCols * 8);
      try {
        const flat = new Float64Array(w.memory.buffer, ptr, n * nCols);
        for (let i = 0; i < n; i++) {
          const row = table[i]!;
          const off = i * nCols;
          for (let j = 0; j < nCols; j++) flat[off + j] = row[j] ?? 0.0;
        }
        return w.table_interpolate1D(ptr, n, nCols, colIdx, u);
      } finally {
        w.free(ptr);
      }
    }
  }

  if (n === 1) {
    if (extrapolation === TableExtrapolation.NoExtrapolation) {
      const tSingle = table[0]![0] ?? 0.0;
      if (u < tSingle || u > tSingle) {
        throw new Error(
          `Extrapolation error: The value u (=${u}) must be equal to the abscissa value (=${tSingle}) defined in the table.`,
        );
      }
    }
    return table[0]![colIdx] ?? 0.0;
  }

  const tMin = table[0]![0] ?? 0.0;
  const tMax = table[n - 1]![0] ?? 0.0;

  let evalU = u;
  let extrapolate: "in" | "left" | "right" = "in";

  if (extrapolation === TableExtrapolation.Periodic) {
    evalU = wrapPeriodic(u, tMin, tMax);
  } else if (evalU < tMin) {
    extrapolate = "left";
  } else if (evalU >= tMax) {
    extrapolate = "right";
  }

  if (extrapolate === "in" || (extrapolate === "right" && extrapolation === TableExtrapolation.Periodic)) {
    const last = findRowIndex(table, evalU);
    if (smoothness === TableSmoothness.ConstantSegments) {
      const idx = last + 1 < n && evalU >= (table[last + 1]![0] ?? 0) ? last + 1 : last;
      return table[idx]![colIdx] ?? 0.0;
    }
    if (isSplineSmoothness(smoothness)) {
      const segs = getOrBuild1DSpline(table, colIdx, smoothness, splineCache);
      const seg = segs[last] ?? [0, 0, 0];
      const dx = evalU - (table[last]![0] ?? 0);
      const y0 = table[last]![colIdx] ?? 0.0;
      return y0 + ((seg[0] * dx + seg[1]) * dx + seg[2]) * dx;
    }
    // LinearSegments (default)
    const x0 = table[last]![0]!;
    const x1 = table[last + 1]![0]!;
    const y0 = table[last]![colIdx] ?? 0.0;
    const y1 = table[last + 1]![colIdx] ?? 0.0;
    if (isNearlyEqual(x0, x1)) return y1;
    const frac = (evalU - x0) / (x1 - x0);
    return y0 + frac * (y1 - y0);
  }

  // Extrapolation outside [tMin, tMax) when non-periodic
  switch (extrapolation) {
    case TableExtrapolation.HoldLastPoint:
      return extrapolate === "right" ? (table[n - 1]![colIdx] ?? 0.0) : (table[0]![colIdx] ?? 0.0);

    case TableExtrapolation.NoExtrapolation:
      if (extrapolate === "right" && evalU === tMax) {
        return table[n - 1]![colIdx] ?? 0.0;
      }
      throw new Error(
        `Extrapolation error: Value (=${evalU}) must be ${extrapolate === "left" ? "greater" : "less"} or equal than the ${extrapolate === "left" ? "minimum" : "maximum"} abscissa value (=${extrapolate === "left" ? tMin : tMax}) defined in the table.`,
      );

    case TableExtrapolation.LastTwoPoints: {
      if (isSplineSmoothness(smoothness)) {
        const segs = getOrBuild1DSpline(table, colIdx, smoothness, splineCache);
        if (extrapolate === "left") {
          const seg = segs[0] ?? [0, 0, 0];
          return (table[0]![colIdx] ?? 0.0) + seg[2] * (evalU - tMin);
        } else {
          const seg = segs[n - 2] ?? [0, 0, 0];
          const v = tMax - (table[n - 2]![0] ?? 0.0);
          const slope = (3 * seg[0] * v + 2 * seg[1]) * v + seg[2];
          return (table[n - 1]![colIdx] ?? 0.0) + slope * (evalU - tMax);
        }
      }
      const last = extrapolate === "right" ? n - 2 : 0;
      const x0 = table[last]![0]!;
      const x1 = table[last + 1]![0]!;
      const y0 = table[last]![colIdx] ?? 0.0;
      const y1 = table[last + 1]![colIdx] ?? 0.0;
      if (isNearlyEqual(x0, x1)) {
        return extrapolate === "right" ? y1 : y0;
      }
      return y0 + ((evalU - x0) * (y1 - y0)) / (x1 - x0);
    }

    default:
      return extrapolate === "right" ? (table[n - 1]![colIdx] ?? 0.0) : (table[0]![colIdx] ?? 0.0);
  }
}

function extrapolateLeft1D(
  x1: number,
  x2: number,
  x3: number,
  x4: number,
  x5: number,
  y3: number,
  y4: number,
  y5: number,
): [number, number] {
  const a = x4 - x5;
  const b = x3 - x4;
  const c = x2 - x3;
  if (a === 0 || b === 0 || c === 0) return [y3, y3];
  const d = x1 - x2;
  const e = y4 - y5;
  const f = y3 - y4;
  const y2 = c * ((2 * f) / b - e / a) + y3;
  const y1 = y2 + d * ((y2 - y3) / c + f / b - e / a);
  return [y1, y2];
}

function extrapolateRight1D(
  x1: number,
  x2: number,
  x3: number,
  x4: number,
  x5: number,
  y1: number,
  y2: number,
  y3: number,
): [number, number] {
  const a = x2 - x1;
  const b = x3 - x2;
  const c = x4 - x3;
  if (a === 0 || b === 0 || c === 0) return [y3, y3];
  const d = x5 - x4;
  const e = y2 - y1;
  const f = y3 - y2;
  const y4 = c * ((2 * f) / b - e / a) + y3;
  const y5 = y4 + d * ((y4 - y3) / c + f / b - e / a);
  return [y4, y5];
}

function buildBivariateAkimaPatches(table: number[][]): Spline2DPatch[] {
  const nRow = table.length;
  const nCol = table[0]?.length ?? 0;
  const x = new Float64Array(nRow + 3);
  if (nRow === 3) {
    const x1 = table[1]![0]!;
    const x2 = table[2]![0]!;
    x[0] = 3 * x1 - 2 * x2;
    x[1] = 2 * x1 - x2;
    x[2] = x1;
    x[3] = x2;
    x[4] = 2 * x2 - x1;
    x[5] = 3 * x2 - 2 * x1;
  } else {
    x[0] = 2 * table[1]![0]! - table[3]![0]!;
    x[1] = table[1]![0]! + table[2]![0]! - table[3]![0]!;
    for (let i = 1; i < nRow; i++) x[i + 1] = table[i]![0]!;
    x[nRow + 1] = table[nRow - 1]![0]! + table[nRow - 2]![0]! - table[nRow - 3]![0]!;
    x[nRow + 2] = 2 * table[nRow - 1]![0]! - table[nRow - 3]![0]!;
  }

  const y = new Float64Array(nCol + 3);
  if (nCol === 3) {
    const y1 = table[0]![1]!;
    const y2 = table[0]![2]!;
    y[0] = 3 * y1 - 2 * y2;
    y[1] = 2 * y1 - y2;
    y[2] = y1;
    y[3] = y2;
    y[4] = 2 * y2 - y1;
    y[5] = 3 * y2 - 2 * y1;
  } else {
    y[0] = 2 * table[0]![1]! - table[0]![3]!;
    y[1] = table[0]![1]! + table[0]![2]! - table[0]![3]!;
    for (let j = 1; j < nCol; j++) y[j + 1] = table[0]![j]!;
    y[nCol + 1] = table[0]![nCol - 1]! + table[0]![nCol - 2]! - table[0]![nCol - 3]!;
    y[nCol + 2] = 2 * table[0]![nCol - 1]! - table[0]![nCol - 3]!;
  }

  const stride = nCol + 3;
  const tableEx = new Float64Array((nRow + 3) * stride);
  for (let i = 1; i < nRow; i++) {
    for (let j = 1; j < nCol; j++) {
      tableEx[(i + 1) * stride + (j + 1)] = table[i]![j]!;
    }
  }
  if (nCol === 3) {
    for (let i = 1; i < nRow; i++) {
      const z1 = table[i]![1]!;
      const z2 = table[i]![2]!;
      tableEx[(i + 1) * stride + 0] = 3 * z1 - 2 * z2;
      tableEx[(i + 1) * stride + 1] = 2 * z1 - z2;
      tableEx[(i + 1) * stride + 4] = 2 * z2 - z1;
      tableEx[(i + 1) * stride + 5] = 3 * z2 - 2 * z1;
    }
  } else {
    for (let i = 1; i < nRow; i++) {
      const off = (i + 1) * stride;
      const [z0, z1] = extrapolateLeft1D(
        y[0]!,
        y[1]!,
        y[2]!,
        y[3]!,
        y[4]!,
        tableEx[off + 2]!,
        tableEx[off + 3]!,
        tableEx[off + 4]!,
      );
      tableEx[off + 0] = z0;
      tableEx[off + 1] = z1;
      const [zr1, zr2] = extrapolateRight1D(
        y[nCol - 2]!,
        y[nCol - 1]!,
        y[nCol]!,
        y[nCol + 1]!,
        y[nCol + 2]!,
        tableEx[off + nCol - 2]!,
        tableEx[off + nCol - 1]!,
        tableEx[off + nCol]!,
      );
      tableEx[off + nCol + 1] = zr1;
      tableEx[off + nCol + 2] = zr2;
    }
  }
  if (nRow === 3) {
    for (let j = 0; j < stride; j++) {
      const z2 = tableEx[2 * stride + j]!;
      const z3 = tableEx[3 * stride + j]!;
      tableEx[0 * stride + j] = 3 * z2 - 2 * z3;
      tableEx[1 * stride + j] = 2 * z2 - z3;
      tableEx[4 * stride + j] = 2 * z3 - z2;
      tableEx[5 * stride + j] = 3 * z3 - 2 * z2;
    }
  } else {
    for (let j = 0; j < stride; j++) {
      const [z0, z1] = extrapolateLeft1D(
        x[0]!,
        x[1]!,
        x[2]!,
        x[3]!,
        x[4]!,
        tableEx[2 * stride + j]!,
        tableEx[3 * stride + j]!,
        tableEx[4 * stride + j]!,
      );
      tableEx[0 * stride + j] = z0;
      tableEx[1 * stride + j] = z1;
      const [zr1, zr2] = extrapolateRight1D(
        x[nRow - 2]!,
        x[nRow - 1]!,
        x[nRow]!,
        x[nRow + 1]!,
        x[nRow + 2]!,
        tableEx[(nRow - 2) * stride + j]!,
        tableEx[(nRow - 1) * stride + j]!,
        tableEx[nRow * stride + j]!,
      );
      tableEx[(nRow + 1) * stride + j] = zr1;
      tableEx[(nRow + 2) * stride + j] = zr2;
    }
  }

  const pStride = nCol - 1;
  const dzDx = new Float64Array((nRow - 1) * pStride);
  const dzDy = new Float64Array((nRow - 1) * pStride);
  const d2zDxDy = new Float64Array((nRow - 1) * pStride);

  for (let i = 2; i < nRow + 1; i++) {
    for (let j = 2; j < nCol + 1; j++) {
      const pIdx = (i - 2) * pStride + (j - 2);
      const dx1 = (tableEx[(i - 1) * stride + j]! - tableEx[(i - 2) * stride + j]!) / (x[i - 1]! - x[i - 2]!);
      const dx2 = (tableEx[i * stride + j]! - tableEx[(i - 1) * stride + j]!) / (x[i]! - x[i - 1]!);
      const dx3 = (tableEx[(i + 1) * stride + j]! - tableEx[i * stride + j]!) / (x[i + 1]! - x[i]!);
      const dx4 = (tableEx[(i + 2) * stride + j]! - tableEx[(i + 1) * stride + j]!) / (x[i + 2]! - x[i + 1]!);
      let wx2: number;
      let wx3: number;
      if (dx1 === dx2 && dx3 === dx4) {
        wx2 = 0;
        wx3 = 0;
        dzDx[pIdx] = 0.5 * dx2 + 0.5 * dx3;
      } else {
        wx2 = Math.abs(dx4 - dx3);
        wx3 = Math.abs(dx2 - dx1);
        dzDx[pIdx] = (wx2 * dx2 + wx3 * dx3) / (wx2 + wx3);
      }

      const dy1 = (tableEx[i * stride + (j - 1)]! - tableEx[i * stride + (j - 2)]!) / (y[j - 1]! - y[j - 2]!);
      const dy2 = (tableEx[i * stride + j]! - tableEx[i * stride + (j - 1)]!) / (y[j]! - y[j - 1]!);
      const dy3 = (tableEx[i * stride + (j + 1)]! - tableEx[i * stride + j]!) / (y[j + 1]! - y[j]!);
      const dy4 = (tableEx[i * stride + (j + 2)]! - tableEx[i * stride + (j + 1)]!) / (y[j + 2]! - y[j + 1]!);
      let wy2: number;
      let wy3: number;
      if (dy1 === dy2 && dy3 === dy4) {
        wy2 = 0;
        wy3 = 0;
        dzDy[pIdx] = 0.5 * dy2 + 0.5 * dy3;
      } else {
        wy2 = Math.abs(dy4 - dy3);
        wy3 = Math.abs(dy2 - dy1);
        dzDy[pIdx] = (wy2 * dy2 + wy3 * dy3) / (wy2 + wy3);
      }

      const d22Raw = (tableEx[(i - 1) * stride + j]! - tableEx[(i - 1) * stride + (j - 1)]!) / (y[j]! - y[j - 1]!);
      const d23Raw = (tableEx[(i - 1) * stride + (j + 1)]! - tableEx[(i - 1) * stride + j]!) / (y[j + 1]! - y[j]!);
      const d42Raw = (tableEx[(i + 1) * stride + j]! - tableEx[(i + 1) * stride + (j - 1)]!) / (y[j]! - y[j - 1]!);
      const d43Raw = (tableEx[(i + 1) * stride + (j + 1)]! - tableEx[(i + 1) * stride + j]!) / (y[j + 1]! - y[j]!);
      const e22 = (dy2 - d22Raw) / (x[i]! - x[i - 1]!);
      const e23 = (dy3 - d23Raw) / (x[i]! - x[i - 1]!);
      const e32 = (d42Raw - dy2) / (x[i + 1]! - x[i]!);
      const e33 = (d43Raw - dy3) / (x[i + 1]! - x[i]!);
      if (wx2 === 0 && wx3 === 0) {
        wx2 = 1;
        wx3 = 1;
      }
      if (wy2 === 0 && wy3 === 0) {
        wy2 = 1;
        wy3 = 1;
      }
      d2zDxDy[pIdx] = (wx2 * (wy2 * e22 + wy3 * e23) + wx3 * (wy2 * e32 + wy3 * e33)) / ((wx2 + wx3) * (wy2 + wy3));
    }
  }

  const patches: Spline2DPatch[] = [];
  for (let i = 0; i < nRow - 2; i++) {
    const dx = table[i + 2]![0]! - table[i + 1]![0]!;
    const dx2 = dx * dx;
    const dx3 = dx2 * dx;
    for (let j = 0; j < nCol - 2; j++) {
      const z00 = table[i + 1]![j + 1]!;
      const z01 = table[i + 1]![j + 2]!;
      const z10 = table[i + 2]![j + 1]!;
      const z11 = table[i + 2]![j + 2]!;
      const dy = table[0]![j + 2]! - table[0]![j + 1]!;
      const dy2 = dy * dy;
      const dy3 = dy2 * dy;
      const p00 = i * pStride + j;
      const p01 = p00 + 1;
      const p10 = (i + 1) * pStride + j;
      const p11 = p10 + 1;

      const c = new Float64Array(15);
      c[11] = dzDx[p00]!;
      const zx00 = c[11] * dx;
      const zx01 = dzDx[p01]! * dx;
      const zx10 = dzDx[p10]! * dx;
      const zx11 = dzDx[p11]! * dx;
      c[14] = dzDy[p00]!;
      const zy00 = c[14] * dy;
      const zy01 = dzDy[p01]! * dy;
      const zy10 = dzDy[p10]! * dy;
      const zy11 = dzDy[p11]! * dy;
      c[10] = d2zDxDy[p00]!;
      const zxy00 = c[10] * dx * dy;
      const zxy01 = d2zDxDy[p01]! * dx * dy;
      const zxy10 = d2zDxDy[p10]! * dx * dy;
      const zxy11 = d2zDxDy[p11]! * dx * dy;

      const t1 = z00 - z10;
      const t2 = zx00 + zx10;
      const t3 = zy00 - zy10;
      const t4 = zy11 - zy01;
      const t5 = zxy00 + zxy10;
      const t6 = zxy11 + zxy01;
      const t7 = 2 * zx00 + zx10;
      const t8 = 2 * zxy00 + zxy10;
      const t9 = zxy11 + 2 * zxy01;
      const t10 = zx00 - zx01;
      const t11 = z00 - z01;
      let t12 = t1 + (z11 - z01);
      const t13 = t3 - t4;
      const t4b = 2 * t3 - t4;
      const t14 = 2 * t12 + (t2 - (zx11 + zx01));
      t12 = 3 * t12 + (t7 - (zx11 + 2 * zx01));

      c[0] = (2 * t14 + (2 * t13 + (t5 + t6))) / (dx3 * dy3);
      c[1] = -(3 * t14 + (2 * t4b + (2 * t5 + t6))) / (dx3 * dy2);
      c[2] = (2 * t3 + t5) / (dx3 * dy);
      c[3] = (2 * t1 + t2) / dx3;
      c[4] = -(2 * t12 + (3 * t13 + (t8 + t9))) / (dx2 * dy3);
      c[5] = (3 * t12 + (3 * t4b + (2 * t8 + t9))) / (dx2 * dy2);
      c[6] = -(3 * t3 + t8) / (dx2 * dy);
      c[7] = -(3 * t1 + t7) / dx2;
      c[8] = (2 * t10 + (zxy00 + zxy01)) / (dx * dy3);
      c[9] = -(3 * t10 + (2 * zxy00 + zxy01)) / (dx * dy2);
      c[12] = (2 * t11 + (zy00 + zy01)) / dy3;
      c[13] = -(3 * t11 + (2 * zy00 + zy01)) / dy2;
      patches.push(c);
    }
  }
  return patches;
}

function evalAkima2DPatch(c: Spline2DPatch, z00: number, d1: number, d2: number): number {
  const p1 = ((c[0]! * d2 + c[1]!) * d2 + c[2]!) * d2 + c[3]!;
  const p2 = ((c[4]! * d2 + c[5]!) * d2 + c[6]!) * d2 + c[7]!;
  const p3 = ((c[8]! * d2 + c[9]!) * d2 + c[10]!) * d2 + c[11]!;
  const p4 = ((c[12]! * d2 + c[13]!) * d2 + c[14]!) * d2;
  return z00 + p4 + ((p1 * d1 + p2) * d1 + p3) * d1;
}

function evalAkima2DPatchDerivU1(c: Spline2DPatch, d1: number, d2: number): number {
  const p1 = ((c[0]! * d2 + c[1]!) * d2 + c[2]!) * d2 + c[3]!;
  const p2 = ((c[4]! * d2 + c[5]!) * d2 + c[6]!) * d2 + c[7]!;
  const p3 = ((c[8]! * d2 + c[9]!) * d2 + c[10]!) * d2 + c[11]!;
  return (3 * p1 * d1 + 2 * p2) * d1 + p3;
}

function evalAkima2DPatchDerivU2(c: Spline2DPatch, d1: number, d2: number): number {
  const dp1 = (3 * c[0]! * d2 + 2 * c[1]!) * d2 + c[2]!;
  const dp2 = (3 * c[4]! * d2 + 2 * c[5]!) * d2 + c[6]!;
  const dp3 = (3 * c[8]! * d2 + 2 * c[9]!) * d2 + c[10]!;
  const dp4 = (3 * c[12]! * d2 + 2 * c[13]!) * d2 + c[14]!;
  return ((dp1 * d1 + dp2) * d1 + dp3) * d1 + dp4;
}

/**
 * Evaluate a 2D lookup table (`CombiTable2D`) matching `ModelicaStandardTables_CombiTable2D_getValue`.
 * Layout: `table[1..nRow-1][0]` = `u1` abscissae, `table[0][1..nCol-1]` = `u2` abscissae,
 * `table[i][j]` (`i>=1, j>=1`) = `z(u1[i], u2[j])`.
 */
export function interpolate2DTable(
  table: number[][],
  u1: number,
  u2: number,
  smoothness: number = TableSmoothness.LinearSegments,
  extrapolation: number = TableExtrapolation.LastTwoPoints,
  cached?: CachedTable1D | null,
): number {
  const nRow = table.length;
  const nCol = table[0]?.length ?? 0;
  if (nRow < 2 || nCol < 2) return 0.0;

  if (nRow === 2 && nCol === 2) {
    return table[1]![1] ?? 0.0;
  }

  // Degenerate 1D along columns (nRow == 2)
  if (nRow === 2) {
    const colPairs: number[][] = [];
    for (let j = 1; j < nCol; j++) {
      colPairs.push([table[0]![j] ?? 0, table[1]![j] ?? 0]);
    }
    return interpolate1DTable(colPairs, 1, u2, smoothness, extrapolation);
  }

  // Degenerate 1D along rows (nCol == 2)
  if (nCol === 2) {
    const rowPairs: number[][] = [];
    for (let i = 1; i < nRow; i++) {
      rowPairs.push([table[i]![0] ?? 0, table[i]![1] ?? 0]);
    }
    return interpolate1DTable(rowPairs, 1, u1, smoothness, extrapolation);
  }

  const u1Grid: number[] = [];
  for (let i = 1; i < nRow; i++) u1Grid.push(table[i]![0] ?? 0);
  const u2Grid: number[] = [];
  for (let j = 1; j < nCol; j++) u2Grid.push(table[0]![j] ?? 0);

  const u1Min = u1Grid[0]!;
  const u1Max = u1Grid[u1Grid.length - 1]!;
  const u2Min = u2Grid[0]!;
  const u2Max = u2Grid[u2Grid.length - 1]!;

  let evalU1 = u1;
  let evalU2 = u2;
  let ext1: "in" | "left" | "right" = "in";
  let ext2: "in" | "left" | "right" = "in";

  if (extrapolation === TableExtrapolation.Periodic) {
    evalU1 = wrapPeriodic(u1, u1Min, u1Max);
    evalU2 = wrapPeriodic(u2, u2Min, u2Max);
  } else {
    if (evalU1 < u1Min) ext1 = "left";
    else if (evalU1 > u1Max) ext1 = "right";
    if (evalU2 < u2Min) ext2 = "left";
    else if (evalU2 > u2Max) ext2 = "right";
  }

  if (extrapolation === TableExtrapolation.NoExtrapolation && (ext1 !== "in" || ext2 !== "in")) {
    throw new Error(`Extrapolation error in 2D table at (u1=${u1}, u2=${u2}).`);
  }

  const clampedU1 =
    extrapolation === TableExtrapolation.HoldLastPoint ? Math.min(Math.max(evalU1, u1Min), u1Max) : evalU1;
  const clampedU2 =
    extrapolation === TableExtrapolation.HoldLastPoint ? Math.min(Math.max(evalU2, u2Min), u2Max) : evalU2;

  const last1 =
    ext1 === "left" && extrapolation !== TableExtrapolation.HoldLastPoint
      ? 0
      : ext1 === "right" && extrapolation !== TableExtrapolation.HoldLastPoint
        ? nRow - 3
        : findGridIndex(u1Grid, clampedU1);
  const last2 =
    ext2 === "left" && extrapolation !== TableExtrapolation.HoldLastPoint
      ? 0
      : ext2 === "right" && extrapolation !== TableExtrapolation.HoldLastPoint
        ? nCol - 3
        : findGridIndex(u2Grid, clampedU2);

  if (smoothness === TableSmoothness.ConstantSegments) {
    if (extrapolation === TableExtrapolation.LastTwoPoints && (ext1 !== "in" || ext2 !== "in")) {
      // C uses BILINEAR extrapolation for ConstantSegments + LastTwoPoints outside domain
    } else {
      let i1 = last1;
      let i2 = last2;
      if (clampedU1 >= u1Grid[last1 + 1]!) i1++;
      if (clampedU2 >= u2Grid[last2 + 1]!) i2++;
      return table[i1 + 1]![i2 + 1] ?? 0.0;
    }
  }

  if (smoothness === TableSmoothness.ContinuousDerivative) {
    let patches = cached?.spline2D as Spline2DPatch[] | undefined;
    if (!patches || cached?.spline2DMode !== "2d") {
      patches = buildBivariateAkimaPatches(table);
      if (cached) {
        cached.spline2D = patches;
        cached.spline2DMode = "2d";
      }
    }
    const patchCols = nCol - 2;
    const patch = patches[last1 * patchCols + last2]!;
    const refU1 =
      ext1 === "left" && extrapolation === TableExtrapolation.LastTwoPoints
        ? u1Min
        : ext1 === "right" && extrapolation === TableExtrapolation.LastTwoPoints
          ? u1Max
          : clampedU1;
    const refU2 =
      ext2 === "left" && extrapolation === TableExtrapolation.LastTwoPoints
        ? u2Min
        : ext2 === "right" && extrapolation === TableExtrapolation.LastTwoPoints
          ? u2Max
          : clampedU2;

    const d1 = refU1 - u1Grid[last1]!;
    const d2 = refU2 - u2Grid[last2]!;
    const z00 = table[last1 + 1]![last2 + 1] ?? 0.0;
    let yVal = evalAkima2DPatch(patch, z00, d1, d2);

    if (extrapolation === TableExtrapolation.LastTwoPoints) {
      const du1 = evalU1 - refU1;
      const du2 = evalU2 - refU2;
      if (du1 !== 0 && du2 !== 0) {
        const idxCorner1 = ext1 === "left" ? 0 : nRow - 2;
        const idxCorner2 = ext2 === "left" ? 0 : nCol - 2;
        const cornerPatch = patches[Math.min(idxCorner1, nRow - 3) * patchCols + Math.min(idxCorner2, nCol - 3)]!;
        const dc1 = ext1 === "left" ? 0 : u1Max - u1Grid[nRow - 3]!;
        const dc2 = ext2 === "left" ? 0 : u2Max - u2Grid[nCol - 3]!;
        const zx = evalAkima2DPatchDerivU1(cornerPatch, dc1, dc2);
        const zy = evalAkima2DPatchDerivU2(cornerPatch, dc1, dc2);
        const zxy =
          ((3 * cornerPatch[0]! * dc2 + 2 * cornerPatch[1]!) * dc2 + cornerPatch[2]!) * (3 * dc1 * dc1) +
          ((3 * cornerPatch[4]! * dc2 + 2 * cornerPatch[5]!) * dc2 + cornerPatch[6]!) * (2 * dc1) +
          ((3 * cornerPatch[8]! * dc2 + 2 * cornerPatch[9]!) * dc2 + cornerPatch[10]!);
        yVal += zx * du1 + zy * du2 + zxy * du1 * du2;
      } else if (du1 !== 0) {
        yVal += evalAkima2DPatchDerivU1(patch, d1, d2) * du1;
      } else if (du2 !== 0) {
        yVal += evalAkima2DPatchDerivU2(patch, d1, d2) * du2;
      }
    }
    return yVal;
  }

  // Bilinear interpolation / extrapolation (LinearSegments, and fallback for LastTwoPoints + ConstantSegments)
  const x0 = u1Grid[last1]!;
  const x1 = u1Grid[last1 + 1]!;
  const y0 = u2Grid[last2]!;
  const y1 = u2Grid[last2 + 1]!;
  const z00 = table[last1 + 1]![last2 + 1] ?? 0.0;
  const z01 = table[last1 + 1]![last2 + 2] ?? 0.0;
  const z10 = table[last1 + 2]![last2 + 1] ?? 0.0;
  const z11 = table[last1 + 2]![last2 + 2] ?? 0.0;

  const tx = isNearlyEqual(x0, x1) ? 0.0 : (clampedU1 - x0) / (x1 - x0);
  const ty = isNearlyEqual(y0, y1) ? 0.0 : (clampedU2 - y0) / (y1 - y0);
  const z0 = z00 + ty * (z01 - z00);
  const z1 = z10 + ty * (z11 - z10);
  return z0 + tx * (z1 - z0);
}

export function getOrCreateCachedTable(arena: DAEBuilder, tableVarNameId: number): CachedTable1D | null {
  let cachedMap = cachedTablesByArena.get(arena);
  if (!cachedMap) {
    cachedMap = new Map<number, CachedTable1D>();
    cachedTablesByArena.set(arena, cachedMap);
  }
  if (cachedMap.has(tableVarNameId)) {
    return cachedMap.get(tableVarNameId)!;
  }

  const tableVarName = arena.interner.resolve(tableVarNameId) ?? "";
  const prefix = tableVarName.replace(/\.tableID$/, "");

  const tableIdIdx = arena.getVarIdxByName(`${prefix}.tableID`);
  const tableIdExpr = tableIdIdx >= 0 ? arena.getVarExpression(tableIdIdx) : undefined;
  let tableIdFuncName = "";
  let tableIdArgs: number[] = [];
  if (tableIdExpr !== undefined && tableIdExpr >= 0 && arena.getExprKind(tableIdExpr) === ExprKind.Call) {
    tableIdFuncName = arena.interner.resolve(arena.getExprData1(tableIdExpr)) ?? "";
    tableIdArgs = collectCallArgIds(arena, tableIdExpr);
  }

  let tableData: number[][] | null = null;
  const tableIdx = arena.getVarIdxByName(`${prefix}.table`);
  if (tableIdx >= 0) {
    const tableExpr = arena.getVarExpression(tableIdx);
    if (tableExpr !== undefined && tableExpr >= 0) {
      tableData = arenaValueToMatrix(resolveExprValue(arena, tableExpr));
    }
  }
  if (!tableData && arena.getVarIdxByName(`${prefix}.table[1,1]`) >= 0) {
    tableData = [];
    let r = 1;
    while (true) {
      if (arena.getVarIdxByName(`${prefix}.table[${r},1]`) < 0) break;
      const row: number[] = [];
      let c = 1;
      while (true) {
        const vIdx = arena.getVarIdxByName(`${prefix}.table[${r},${c}]`);
        if (vIdx < 0) break;
        const exprId = arena.getVarExpression(vIdx);
        let val: number | null = null;
        if (exprId !== undefined && exprId >= 0) {
          val = resolveExprNumber(arena, exprId);
        }
        if (val === null) {
          const sv = arena.getVarStartValue(vIdx);
          val = Number.isFinite(sv) ? sv : 0;
        }
        row.push(val);
        c++;
      }
      if (row.length === 0) break;
      tableData.push(row);
      r++;
    }
  }
  if ((!tableData || tableData.length === 0) && tableIdArgs.length >= 3) {
    // Constructor arg 2 is `table` in ExternalCombiTable1D, ExternalCombiTimeTable, ExternalCombiTable2D
    tableData = arenaValueToMatrix(resolveExprValue(arena, tableIdArgs[2]!));
  }
  if (!tableData || tableData.length === 0) return null;

  const is2D =
    tableIdFuncName.includes("CombiTable2D") ||
    (arena.getVarIdxByName(`${prefix}.u1`) >= 0 && arena.getVarIdxByName(`${prefix}.u2`) >= 0);

  let columns: number[] = [];
  const colsIdx = arena.getVarIdxByName(`${prefix}.columns`);
  if (colsIdx >= 0) {
    const colsExpr = arena.getVarExpression(colsIdx);
    if (colsExpr !== undefined && colsExpr >= 0) {
      const vec = arenaValueToVector(resolveExprValue(arena, colsExpr));
      if (vec) columns = vec.map((v) => Math.round(v));
    }
  } else if (arena.getVarIdxByName(`${prefix}.columns[1]`) >= 0) {
    let i = 1;
    while (true) {
      const vIdx = arena.getVarIdxByName(`${prefix}.columns[${i}]`);
      if (vIdx < 0) break;
      const exprId = arena.getVarExpression(vIdx);
      const val = exprId !== undefined && exprId >= 0 ? resolveExprNumber(arena, exprId) : null;
      columns.push(Math.round(val ?? (arena.getVarStartValue(vIdx) || i + 1)));
      i++;
    }
  } else if (!is2D && tableIdFuncName.includes("CombiTimeTable") && tableIdArgs.length > 4) {
    const vec = arenaValueToVector(resolveExprValue(arena, tableIdArgs[4]!));
    if (vec) columns = vec.map((v) => Math.round(v));
  } else if (!is2D && tableIdFuncName.includes("CombiTable1D") && tableIdArgs.length > 3) {
    const vec = arenaValueToVector(resolveExprValue(arena, tableIdArgs[3]!));
    if (vec) columns = vec.map((v) => Math.round(v));
  }

  let timeScale = resolveVarScalar(arena, `${prefix}.timeScale`) ?? 1.0;
  if (!(timeScale > 0)) timeScale = 1.0;

  let startTime = resolveVarScalar(arena, `${prefix}.startTime`);
  if (startTime === undefined && tableIdFuncName.includes("CombiTimeTable") && tableIdArgs.length > 3) {
    const scaledStart = resolveExprNumber(arena, tableIdArgs[3]!);
    if (scaledStart !== null) startTime = scaledStart * timeScale;
  }
  if (startTime === undefined) startTime = 0.0;

  let shiftTime = resolveVarScalar(arena, `${prefix}.shiftTime`);
  if (shiftTime === undefined && tableIdFuncName.includes("CombiTimeTable") && tableIdArgs.length > 7) {
    const scaledShift = resolveExprNumber(arena, tableIdArgs[7]!);
    if (scaledShift !== null) shiftTime = scaledShift * timeScale;
  }
  if (shiftTime === undefined) shiftTime = startTime;

  let smoothness = resolveVarEnumOrdinal(
    arena,
    `${prefix}.smoothness`,
    SMOOTHNESS_NAMES,
    TableSmoothness.LinearSegments,
  );
  if (smoothness === undefined) {
    const argIdx = tableIdFuncName.includes("CombiTimeTable")
      ? 5
      : tableIdFuncName.includes("CombiTable1D")
        ? 4
        : tableIdFuncName.includes("CombiTable2D")
          ? 3
          : -1;
    if (argIdx >= 0 && tableIdArgs.length > argIdx) {
      smoothness = parseEnumOrdinal(
        resolveExprValue(arena, tableIdArgs[argIdx]!),
        SMOOTHNESS_NAMES,
        TableSmoothness.LinearSegments,
      );
    }
  }
  if (smoothness === undefined) smoothness = TableSmoothness.LinearSegments;

  // Note: CombiTable1D / CombiTimeTable / CombiTable2D default to HoldLastPoint unless parameter says otherwise;
  // in MSL, CombiTimeTable & CombiTable1D & CombiTable2D default to LastTwoPoints (2) if parameter is defined.
  let extrapolation = resolveVarEnumOrdinal(
    arena,
    `${prefix}.extrapolation`,
    EXTRAPOLATION_NAMES,
    TableExtrapolation.HoldLastPoint,
  );
  if (extrapolation === undefined) {
    const argIdx = tableIdFuncName.includes("CombiTimeTable")
      ? 6
      : tableIdFuncName.includes("CombiTable1D")
        ? 5
        : tableIdFuncName.includes("CombiTable2D")
          ? 4
          : -1;
    if (argIdx >= 0 && tableIdArgs.length > argIdx) {
      extrapolation = parseEnumOrdinal(
        resolveExprValue(arena, tableIdArgs[argIdx]!),
        EXTRAPOLATION_NAMES,
        TableExtrapolation.HoldLastPoint,
      );
    }
  }
  if (extrapolation === undefined) extrapolation = TableExtrapolation.HoldLastPoint;

  let timeEvents = resolveVarEnumOrdinal(arena, `${prefix}.timeEvents`, TIME_EVENTS_NAMES, TableTimeEvents.Always);
  if (timeEvents === undefined && tableIdFuncName.includes("CombiTimeTable") && tableIdArgs.length > 8) {
    timeEvents = parseEnumOrdinal(resolveExprValue(arena, tableIdArgs[8]!), TIME_EVENTS_NAMES, TableTimeEvents.Always);
  }
  if (timeEvents === undefined) {
    timeEvents =
      smoothness === TableSmoothness.LinearSegments || smoothness === TableSmoothness.ConstantSegments
        ? TableTimeEvents.Always
        : TableTimeEvents.NoTimeEvents;
  }

  const hasTimeScaled = arena.getVarIdxByName(`${prefix}.timeScaled`) >= 0;

  const record: CachedTable1D = {
    table: tableData,
    columns,
    shiftTime,
    timeScale,
    startTime,
    hasTimeScaled,
    smoothness,
    extrapolation,
    timeEvents,
    is2D,
  };
  cachedMap.set(tableVarNameId, record);
  return record;
}

export function evalTable1DValue(cached: CachedTable1D | null, icol: number, u: number): number {
  if (!cached || !cached.table || cached.table.length === 0) return 0.0;
  const colIdxRaw = Math.max(1, Math.round(icol));
  const colInTable =
    cached.columns && cached.columns.length >= colIdxRaw && cached.columns[colIdxRaw - 1]! >= 1
      ? cached.columns[colIdxRaw - 1]! - 1
      : colIdxRaw;
  if (!cached.spline1D) cached.spline1D = new Map();
  return interpolate1DTable(
    cached.table,
    colInTable,
    u,
    cached.smoothness ?? TableSmoothness.LinearSegments,
    cached.extrapolation ?? TableExtrapolation.HoldLastPoint,
    cached.spline1D,
  );
}

export const evalSimTable1DValue = evalTable1DValue;

export function evalTable2DValue(cached: CachedTable1D | null, u1: number, u2: number): number {
  if (!cached || !cached.table || cached.table.length === 0) return 0.0;
  return interpolate2DTable(
    cached.table,
    u1,
    u2,
    cached.smoothness ?? TableSmoothness.LinearSegments,
    cached.extrapolation ?? TableExtrapolation.LastTwoPoints,
    cached,
  );
}

export function evalTimeTableValue(
  cached: CachedTable1D | null,
  icol: number,
  timeIn: number,
  isAlreadyScaled = false,
  isAlreadyShifted = false,
): number {
  if (!cached || !cached.table || cached.table.length === 0) return 0.0;
  const scale = cached.timeScale || 1.0;
  const alreadyScaled = isAlreadyScaled || Boolean(cached.hasTimeScaled);

  // C `CombiTimeTable_getValue`: output is 0.0 before `startTime` (tableID->startTime = startTime/timeScale)
  const scaledTime = alreadyScaled
    ? isAlreadyShifted
      ? timeIn + cached.shiftTime / scale
      : timeIn
    : (isAlreadyShifted ? timeIn + cached.shiftTime : timeIn) / scale;
  if (scaledTime < cached.startTime / scale) {
    return 0.0;
  }

  const effTime = alreadyScaled
    ? isAlreadyShifted
      ? timeIn
      : timeIn - cached.shiftTime / scale
    : (isAlreadyShifted ? timeIn : timeIn - cached.shiftTime) / scale;

  const colIdxRaw = Math.max(1, Math.round(icol));
  const colInTable =
    cached.columns && cached.columns.length >= colIdxRaw && cached.columns[colIdxRaw - 1]! >= 1
      ? cached.columns[colIdxRaw - 1]! - 1
      : colIdxRaw;
  if (!cached.spline1D) cached.spline1D = new Map();
  return interpolate1DTable(
    cached.table,
    colInTable,
    effTime,
    cached.smoothness ?? TableSmoothness.LinearSegments,
    cached.extrapolation ?? TableExtrapolation.LastTwoPoints,
    cached.spline1D,
  );
}

export const evalSimTimeTableValue = evalTimeTableValue;

/**
 * Minimum abscissa value defined in the table (unscaled/unshifted, matching C `CombiTimeTable_minimumTime`).
 */
export function evalTimeTableTmin(cached: CachedTable1D | null): number {
  return cached && cached.table.length > 0 ? (cached.table[0]![0] ?? 0.0) : 0.0;
}

/**
 * Maximum abscissa value defined in the table (unscaled/unshifted, matching C `CombiTimeTable_maximumTime`).
 */
export function evalTimeTableTmax(cached: CachedTable1D | null): number {
  return cached && cached.table.length > 0 ? (cached.table[cached.table.length - 1]![0] ?? 0.0) : 0.0;
}

/**
 * Collect distinct table event times (in unshifted/unscaled table coordinates) per `TimeEvents` mode.
 */
function collectTableEventOffsets(cached: CachedTable1D): number[] {
  const table = cached.table;
  const n = table.length;
  if (n <= 1) return [];
  const tMin = table[0]![0] ?? 0.0;
  const tMax = table[n - 1]![0] ?? 0.0;
  const smoothness = cached.smoothness ?? TableSmoothness.LinearSegments;
  const timeEvents = cached.timeEvents ?? TableTimeEvents.Always;
  const isSpline = isSplineSmoothness(smoothness);

  const rawPoints: number[] = [];
  if (!isSpline && (timeEvents === TableTimeEvents.Always || timeEvents === TableTimeEvents.AtDiscontinuities)) {
    rawPoints.push(tMin);
    for (let i = 0; i < n - 1; i++) {
      const t0 = table[i]![0] ?? 0.0;
      const t1 = table[i + 1]![0] ?? 0.0;
      const isDup = isNearlyEqual(t0, t1);
      if (timeEvents === TableTimeEvents.Always && !isDup) {
        if (t1 > tMin && t1 < tMax && !isNearlyEqual(t1, tMax)) rawPoints.push(t1);
      } else if (timeEvents === TableTimeEvents.AtDiscontinuities && isDup) {
        if (t0 > tMin && t0 < tMax && !isNearlyEqual(t0, tMax)) rawPoints.push(t0);
      }
    }
    rawPoints.push(tMax);
  } else {
    rawPoints.push(tMin, tMax);
  }

  rawPoints.sort((a, b) => a - b);
  const unique: number[] = [];
  for (const pt of rawPoints) {
    if (unique.length === 0 || !isNearlyEqual(unique[unique.length - 1]!, pt)) {
      unique.push(pt);
    }
  }
  return unique;
}

/**
 * Returns the next `CombiTimeTable` event instant strictly after `timeIn`, in the same units as `timeIn`
 * (`isAlreadyScaled = true` matches `Internal.getNextTimeEvent(tableID, timeScaled)`).
 * Returns `1e100` if no further time events exist.
 */
export function evalTimeTableNextEvent(cached: CachedTable1D | null, timeIn: number, isAlreadyScaled = false): number {
  if (!cached || !cached.table || cached.table.length === 0) return 1e100;
  const scale = cached.timeScale || 1.0;
  const rawTime = isAlreadyScaled ? timeIn * scale : timeIn;
  const eps = 1e-12 * Math.max(1.0, Math.abs(rawTime));

  if (rawTime < cached.startTime - eps) {
    return isAlreadyScaled ? cached.startTime / scale : cached.startTime;
  }

  const n = cached.table.length;
  if (n <= 1) return 1e100;

  const tMin = cached.table[0]![0] ?? 0.0;
  const tMax = cached.table[n - 1]![0] ?? 0.0;
  const T = tMax - tMin;
  const tableTime = (rawTime - cached.shiftTime) / scale;
  const tableEps = 1e-12 * Math.max(1.0, T, Math.abs(tableTime));
  const offsets = collectTableEventOffsets(cached);

  if ((cached.extrapolation ?? TableExtrapolation.LastTwoPoints) === TableExtrapolation.Periodic && T > 0) {
    const kBase = Math.floor((tableTime - tMin) / T);
    for (let k = kBase - 1; k <= kBase + 2; k++) {
      const periodShift = k * T;
      for (const pt of offsets) {
        const candTable = pt + periodShift;
        if (candTable > tableTime + tableEps) {
          const candRaw = candTable * scale + cached.shiftTime;
          if (candRaw >= cached.startTime - eps) {
            return isAlreadyScaled ? candRaw / scale : candRaw;
          }
        }
      }
    }
    return 1e100;
  }

  for (const pt of offsets) {
    if (pt > tableTime + tableEps) {
      const candRaw = pt * scale + cached.shiftTime;
      if (candRaw >= cached.startTime - eps) {
        return isAlreadyScaled ? candRaw / scale : candRaw;
      }
    }
  }
  return 1e100;
}

/**
 * Returns all simulation-time breakpoints of `cached` inside `[tStart, tEnd]` (sorted, deduplicated).
 */
export function getTableTimeEventInstants(cached: CachedTable1D | null, tStart: number, tEnd: number): number[] {
  if (!cached || !cached.table || cached.table.length === 0 || tEnd < tStart) return [];
  const scale = cached.timeScale || 1.0;
  const out: number[] = [];
  const pushIfInRange = (t: number) => {
    if (t >= tStart - 1e-12 && t <= tEnd + 1e-12) {
      const clamped = Math.min(Math.max(t, tStart), tEnd);
      if (out.length === 0 || !isNearlyEqual(out[out.length - 1]!, clamped)) {
        out.push(clamped);
      }
    }
  };

  if (cached.startTime > -1e30) {
    pushIfInRange(cached.startTime);
  }

  const n = cached.table.length;
  const tMin = cached.table[0]![0] ?? 0.0;
  const tMax = cached.table[n - 1]![0] ?? 0.0;
  const T = tMax - tMin;
  const offsets = collectTableEventOffsets(cached);

  if ((cached.extrapolation ?? TableExtrapolation.LastTwoPoints) === TableExtrapolation.Periodic && T > 1e-15) {
    const startTable = (tStart - cached.shiftTime) / scale;
    const endTable = (tEnd - cached.shiftTime) / scale;
    const kMin = Math.floor((startTable - tMax) / T) - 1;
    const kMax = Math.ceil((endTable - tMin) / T) + 1;
    for (let k = kMin; k <= kMax && k - kMin <= 100_000; k++) {
      const shift = k * T;
      for (const pt of offsets) {
        const rawT = (pt + shift) * scale + cached.shiftTime;
        if (rawT >= cached.startTime - 1e-12) {
          pushIfInRange(rawT);
        }
      }
    }
  } else {
    for (const pt of offsets) {
      const rawT = pt * scale + cached.shiftTime;
      if (rawT >= cached.startTime - 1e-12) {
        pushIfInRange(rawT);
      }
    }
  }

  out.sort((a, b) => a - b);
  return out;
}

/**
 * Direct evaluator for `Modelica.Blocks.Sources.BooleanTable`.
 * For `table = {t1, t2, ...}`, output starts at `startValue` and flips at each `t_k`.
 */
export function evalBooleanTableValue(
  tablePoints: number[],
  startValue: boolean,
  timeIn: number,
  extrapolation: number = TableExtrapolation.HoldLastPoint,
  startTime = -1e60,
  shiftTime = 0.0,
): boolean {
  if (timeIn < startTime) return false;
  if (!tablePoints || tablePoints.length === 0) return startValue;

  const matrix: number[][] = [[tablePoints[0]!, startValue ? 1.0 : 0.0]];
  for (let i = 0; i < tablePoints.length; i++) {
    const flip = (i + 1 + (startValue ? 1 : 0)) % 2;
    matrix.push([tablePoints[i]!, flip]);
  }
  const val = interpolate1DTable(matrix, 1, timeIn - shiftTime, TableSmoothness.ConstantSegments, extrapolation);
  return val >= 0.5;
}

/**
 * Direct evaluator for `Modelica.Blocks.Sources.IntegerTable`.
 */
export function evalIntegerTableValue(
  table: number[][],
  timeIn: number,
  extrapolation: number = TableExtrapolation.HoldLastPoint,
  startTime = -1e60,
  shiftTime = 0.0,
): number {
  if (timeIn < startTime) return 0;
  if (!table || table.length === 0) return 0;
  const val = interpolate1DTable(table, 1, timeIn - shiftTime, TableSmoothness.ConstantSegments, extrapolation);
  return Math.round(val);
}
