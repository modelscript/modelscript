// SPDX-License-Identifier: AGPL-3.0-or-later

import { BinOp, type DAEBuilder, type EqKind, UnaryOp } from "../wasm_dae.js";

/**
 * Minimal output stream interface used by {@link ArenaDAEPrinter} to emit formatted Modelica text.
 */
export interface Writer {
  /** Appends a string chunk to the output stream. */
  write(string: string): void;
}

/**
 * Mutable formatting state shared across DAE printer sub-modules.
 */
export interface PrinterState {
  out: Writer;
  depth: number;
  arena: DAEBuilder;
  omcCompatibility: boolean;
  visitedFunctions: Set<DAEBuilder>;
  isInsideAlgorithm: boolean;
  insideState: boolean;
  isOldFrontend: boolean;
  insideDivLhs: boolean;
  arenaPrefixes?: Set<string>;
}

/**
 * Inline equation body shape stored in `when`/`for`/`if` side-tables.
 */
export interface InlineEqBody {
  kind: EqKind;
  lhsExprId: number;
  rhsExprId: number;
  thenEquations?: InlineEqBody[] | undefined;
  elseIfClauses?: { conditionExprId: number; bodyEquations: InlineEqBody[] }[] | undefined;
  elseEquations?: InlineEqBody[] | undefined;
  bodyEquations?: InlineEqBody[] | undefined;
}

/** Lookup table mapping {@link BinOp} enum values to their Modelica source syntax strings. */
export const binOpStr: Record<number, string> = {
  [BinOp.Add]: "+",
  [BinOp.Sub]: "-",
  [BinOp.Mul]: "*",
  [BinOp.Div]: "/",
  [BinOp.Pow]: "^",
  [BinOp.ElemAdd]: ".+",
  [BinOp.ElemSub]: ".-",
  [BinOp.ElemMul]: ".*",
  [BinOp.ElemDiv]: "./",
  [BinOp.ElemPow]: ".^",
  [BinOp.And]: "and",
  [BinOp.Or]: "or",
  [BinOp.Eq]: "==",
  [BinOp.Neq]: "<>",
  [BinOp.Lt]: "<",
  [BinOp.Gt]: ">",
  [BinOp.Lte]: "<=",
  [BinOp.Gte]: ">=",
  [BinOp.Colon]: ":",
};

/** Lookup table mapping {@link UnaryOp} enum values to their Modelica source syntax strings. */
export const unaryOpStr: Record<number, string> = {
  [UnaryOp.Negate]: "-",
  [UnaryOp.Not]: "not",
};

/** Set of high-precedence multiplicative and exponentiation binary operators. */
export const HIGH_PREC_OPS = new Set([BinOp.Mul, BinOp.Div, BinOp.Pow, BinOp.ElemMul, BinOp.ElemDiv, BinOp.ElemPow]);

/** Set of lower-precedence additive and relational binary operators. */
export const LOW_PREC_OPS = new Set([
  BinOp.Add,
  BinOp.Sub,
  BinOp.ElemAdd,
  BinOp.ElemSub,
  BinOp.Lt,
  BinOp.Lte,
  BinOp.Gt,
  BinOp.Gte,
  BinOp.Eq,
  BinOp.Neq,
  BinOp.Colon,
]);

/** Set of associative binary operators where redundant right-hand parentheses can be omitted. */
export const ASSOCIATIVE_OPS = new Set([BinOp.Add, BinOp.Mul, BinOp.ElemAdd, BinOp.ElemMul, BinOp.And, BinOp.Or]);

/**
 * Returns the current line indentation string (two spaces per indentation level).
 */
export function indent(state: PrinterState): string {
  return "  ".repeat(state.depth + 1);
}
