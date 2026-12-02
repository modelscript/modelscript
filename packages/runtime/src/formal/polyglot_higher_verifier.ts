// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/runtime — Cross-Language Dimensional, Relational & Closed-Loop Co-Verification.
 *
 * Implements Track 4 higher-order formal verification capabilities:
 *   1. Dimensional Consistency (`verifyDimensionalConsistency`):
 *      Infers and checks ISO 80000 7-element SI dimension vectors across arithmetic
 *      assignments and equations, supporting compound SI unit expressions.
 *   2. Relational Kernel Equivalence (`verifyKernelEquivalence`):
 *      Proves `|ref(x) - target(x)| <= epsilon` for linear and piecewise-affine kernels
 *      over shared input bounds using `RelationalVerifier` and `DpllTSolver`, or produces
 *      a concrete `RELATIONAL_DRIFT` counterexample input.
 *   3. Closed-Loop Controller + Plant Verification (`verifyClosedLoopControllerPlant`):
 *      Lowers discrete controller contracts and continuous/discretized plant dynamics into
 *      an `AssumeGuaranteeContract` CHC system via `ChcLowering`, proves or refutes the
 *      safety invariant via `SpacerEngine`, and emits a SHA-256 `DigitalThreadProofManifest`.
 */

import { Interval } from "../analysis/wasm_interval.js";
import { ChcLowering, type AssumeGuaranteeContract } from "./chc/chc_lowering.js";
import { SpacerEngine, type SpacerCounterexampleStep } from "./chc/spacer_engine.js";
import { CraigInterpolator } from "./craig_interpolator.js";
import { DpllTSolver } from "./dpll_t_solver.js";
import { type ExprNode, type NonlinearConstraint } from "./hc4_contractor.js";
import { formatConstraint, isPrimedVar, toPrimedVar, toUnprimedVar } from "./inductive_prover.js";
import {
  areDimensionsEqual,
  DIMENSION_DIMENSIONLESS,
  DimensionalTheoryOracle,
  STANDARD_UNITS,
  type DimensionVector,
} from "./oracles/dimensional_oracle.js";
import { ProofManifestGenerator, type DigitalThreadProofManifest, type ProofManifestItem } from "./proof_manifest.js";
import { RelationalVerifier } from "./relational_verifier.js";

// ============================================================================
// Shared Arithmetic & Unit Expression Parser
// ============================================================================

interface Token {
  kind: "num" | "id" | "op" | "lparen" | "rparen" | "comma";
  value: string;
  pos: number;
}

function tokenizeExpression(input: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  const n = input.length;

  while (i < n) {
    const ch = input.charAt(i);
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
      i++;
      continue;
    }

    if (ch === "(") {
      tokens.push({ kind: "lparen", value: ch, pos: i++ });
      continue;
    }
    if (ch === ")") {
      tokens.push({ kind: "rparen", value: ch, pos: i++ });
      continue;
    }
    if (ch === ",") {
      tokens.push({ kind: "comma", value: ch, pos: i++ });
      continue;
    }
    if (ch === "+" || ch === "-" || ch === "*" || ch === "/" || ch === "^" || ch === "·") {
      tokens.push({ kind: "op", value: ch === "·" ? "*" : ch, pos: i++ });
      continue;
    }

    // Number literal: digits or leading '.' followed by digit, optional scientific exponent
    if ((ch >= "0" && ch <= "9") || (ch === "." && i + 1 < n && isDigit(input.charAt(i + 1)))) {
      const start = i;
      while (i < n && (isDigit(input.charAt(i)) || input.charAt(i) === ".")) {
        i++;
      }
      if (i < n && (input.charAt(i) === "e" || input.charAt(i) === "E")) {
        const nextIdx = i + 1;
        const nextCh = nextIdx < n ? input.charAt(nextIdx) : "";
        if (
          isDigit(nextCh) ||
          ((nextCh === "+" || nextCh === "-") && nextIdx + 1 < n && isDigit(input.charAt(nextIdx + 1)))
        ) {
          i++;
          if (input.charAt(i) === "+" || input.charAt(i) === "-") i++;
          while (i < n && isDigit(input.charAt(i))) i++;
        }
      }
      tokens.push({ kind: "num", value: input.slice(start, i), pos: start });
      continue;
    }

    // Identifier (supports ASCII letters, _, $, Greek letters like Ω/µ, and dotted names)
    if (isIdentStart(ch)) {
      const start = i;
      i++;
      while (i < n && isIdentPart(input.charAt(i))) {
        i++;
      }
      tokens.push({ kind: "id", value: input.slice(start, i), pos: start });
      continue;
    }

    throw new Error(`Unexpected character '${ch}' at position ${i} in expression '${input}'.`);
  }

  return tokens;
}

function isDigit(ch: string): boolean {
  return ch >= "0" && ch <= "9";
}

function isIdentStart(ch: string): boolean {
  return (ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || ch === "_" || ch === "$" || ch === "Ω" || ch === "µ";
}

function isIdentPart(ch: string): boolean {
  return isIdentStart(ch) || isDigit(ch) || ch === ".";
}

class ExprParser {
  private pos = 0;

  constructor(
    private readonly tokens: Token[],
    private readonly source: string,
  ) {}

  private peek(): Token | undefined {
    return this.tokens[this.pos];
  }

  private consume(): Token | undefined {
    const tok = this.tokens[this.pos];
    if (tok) this.pos++;
    return tok;
  }

  public parse(): ExprNode {
    if (this.tokens.length === 0) {
      throw new Error(`Empty expression '${this.source}'.`);
    }
    const expr = this.parseAddSub();
    if (this.pos < this.tokens.length) {
      const extra = this.tokens[this.pos];
      throw new Error(`Unexpected token '${extra?.value ?? ""}' at position ${extra?.pos ?? 0} in '${this.source}'.`);
    }
    return expr;
  }

  private parseAddSub(): ExprNode {
    let left = this.parseMulDiv();
    while (true) {
      const tok = this.peek();
      if (tok?.kind === "op" && (tok.value === "+" || tok.value === "-")) {
        this.consume();
        const right = this.parseMulDiv();
        left = { kind: tok.value === "+" ? "add" : "sub", left, right };
      } else {
        break;
      }
    }
    return left;
  }

  private parseMulDiv(): ExprNode {
    let left = this.parseUnary();
    while (true) {
      const tok = this.peek();
      if (tok?.kind === "op" && (tok.value === "*" || tok.value === "/")) {
        this.consume();
        const right = this.parseUnary();
        left = { kind: tok.value === "*" ? "mul" : "div", left, right };
      } else {
        break;
      }
    }
    return left;
  }

  private parseUnary(): ExprNode {
    const tok = this.peek();
    if (tok?.kind === "op" && (tok.value === "+" || tok.value === "-")) {
      this.consume();
      const child = this.parseUnary();
      return tok.value === "-" ? { kind: "neg", child } : child;
    }
    return this.parsePower();
  }

  private parsePower(): ExprNode {
    const base = this.parsePrimary();
    const tok = this.peek();
    if (tok?.kind === "op" && tok.value === "^") {
      this.consume();
      const exponent = this.parseUnary();
      return { kind: "pow", left: base, right: exponent };
    }
    return base;
  }

  private parsePrimary(): ExprNode {
    const tok = this.consume();
    if (!tok) {
      throw new Error(`Unexpected end of expression '${this.source}'.`);
    }

    if (tok.kind === "num") {
      const val = Number(tok.value);
      if (!Number.isFinite(val)) {
        throw new Error(`Invalid numeric literal '${tok.value}' in '${this.source}'.`);
      }
      return { kind: "const", value: val };
    }

    if (tok.kind === "id") {
      if (this.peek()?.kind === "lparen") {
        this.consume(); // '('
        const args: ExprNode[] = [];
        if (this.peek()?.kind !== "rparen") {
          args.push(this.parseAddSub());
          while (this.peek()?.kind === "comma") {
            this.consume();
            args.push(this.parseAddSub());
          }
        }
        const close = this.consume();
        if (close?.kind !== "rparen") {
          throw new Error(`Expected ')' after function call '${tok.value}' in '${this.source}'.`);
        }
        return { kind: "call", fn: tok.value, args };
      }
      return { kind: "var", name: tok.value };
    }

    if (tok.kind === "lparen") {
      const inner = this.parseAddSub();
      const close = this.consume();
      if (close?.kind !== "rparen") {
        throw new Error(`Unmatched '(' at position ${tok.pos} in '${this.source}'.`);
      }
      return inner;
    }

    throw new Error(`Unexpected token '${tok.value}' at position ${tok.pos} in '${this.source}'.`);
  }
}

function parseExprString(expr: string): ExprNode {
  const tokens = tokenizeExpression(expr);
  return new ExprParser(tokens, expr).parse();
}

function evaluateConstantNumeric(node: ExprNode): number | null {
  switch (node.kind) {
    case "const":
      return node.value;
    case "neg": {
      const c = evaluateConstantNumeric(node.child);
      return c === null ? null : -c;
    }
    case "add": {
      const l = evaluateConstantNumeric(node.left);
      const r = evaluateConstantNumeric(node.right);
      return l !== null && r !== null ? l + r : null;
    }
    case "sub": {
      const l = evaluateConstantNumeric(node.left);
      const r = evaluateConstantNumeric(node.right);
      return l !== null && r !== null ? l - r : null;
    }
    case "mul": {
      const l = evaluateConstantNumeric(node.left);
      const r = evaluateConstantNumeric(node.right);
      return l !== null && r !== null ? l * r : null;
    }
    case "div": {
      const l = evaluateConstantNumeric(node.left);
      const r = evaluateConstantNumeric(node.right);
      return l !== null && r !== null && r !== 0 ? l / r : null;
    }
    case "pow": {
      const l = evaluateConstantNumeric(node.left);
      const r = evaluateConstantNumeric(node.right);
      return l !== null && r !== null ? Math.pow(l, r) : null;
    }
    default:
      return null;
  }
}

function evaluateExprNumeric(node: ExprNode, assignment: Record<string, number>): number {
  switch (node.kind) {
    case "const":
      return node.value;
    case "var": {
      const val = assignment[node.name];
      if (val === undefined) {
        throw new Error(`Missing assignment for variable '${node.name}'.`);
      }
      return val;
    }
    case "neg":
      return -evaluateExprNumeric(node.child, assignment);
    case "sqr": {
      const c = evaluateExprNumeric(node.child, assignment);
      return c * c;
    }
    case "sqrt":
      return Math.sqrt(evaluateExprNumeric(node.child, assignment));
    case "sin":
      return Math.sin(evaluateExprNumeric(node.child, assignment));
    case "cos":
      return Math.cos(evaluateExprNumeric(node.child, assignment));
    case "add":
      return evaluateExprNumeric(node.left, assignment) + evaluateExprNumeric(node.right, assignment);
    case "sub":
      return evaluateExprNumeric(node.left, assignment) - evaluateExprNumeric(node.right, assignment);
    case "mul":
      return evaluateExprNumeric(node.left, assignment) * evaluateExprNumeric(node.right, assignment);
    case "div":
      return evaluateExprNumeric(node.left, assignment) / evaluateExprNumeric(node.right, assignment);
    case "pow":
      return Math.pow(evaluateExprNumeric(node.left, assignment), evaluateExprNumeric(node.right, assignment));
    case "call": {
      const fn = node.fn.toLowerCase();
      const arg0 = node.args[0];
      if (!arg0) return NaN;
      const v0 = evaluateExprNumeric(arg0, assignment);
      if (fn === "abs") return Math.abs(v0);
      if (fn === "sin") return Math.sin(v0);
      if (fn === "cos") return Math.cos(v0);
      if (fn === "sqrt") return Math.sqrt(v0);
      if (fn === "sqr") return v0 * v0;
      if (fn === "pow" && node.args[1]) {
        return Math.pow(v0, evaluateExprNumeric(node.args[1], assignment));
      }
      throw new Error(`Unsupported function call '${node.fn}' in numeric evaluation.`);
    }
  }
}

function collectExprVariables(node: ExprNode, out: Set<string>): void {
  switch (node.kind) {
    case "var":
      out.add(node.name);
      break;
    case "const":
      break;
    case "neg":
    case "sqr":
    case "sqrt":
    case "sin":
    case "cos":
      collectExprVariables(node.child, out);
      break;
    case "add":
    case "sub":
    case "mul":
    case "div":
    case "pow":
      collectExprVariables(node.left, out);
      collectExprVariables(node.right, out);
      break;
    case "call":
      for (const arg of node.args) {
        collectExprVariables(arg, out);
      }
      break;
  }
}

// ============================================================================
// 1. Dimensional Consistency Verification
// ============================================================================

export type DimensionSpec = string | DimensionVector;
export type VariableUnitMap = Record<string, DimensionSpec> | Map<string, DimensionSpec>;

export interface DimensionalEquation {
  target: string;
  expr: string;
  line: number;
}

export interface DimensionalDiagnostic {
  code: "DIM_MISMATCH" | "DIM_PARSE_ERROR" | "DIM_UNKNOWN_UNIT";
  line: number;
  target: string;
  expr: string;
  operator?: string | undefined;
  expected?: string | undefined;
  actual?: string | undefined;
  expectedVector?: DimensionVector | undefined;
  actualVector?: DimensionVector | undefined;
  message: string;
}

export interface DimensionalVerificationResult {
  verified: boolean;
  mismatches: DimensionalDiagnostic[];
  inferredUnits: Record<string, DimensionVector>;
  formattedUnits: Record<string, string>;
  durationMs: number;
  summary: string;
}

const SUPPLEMENTARY_UNITS: Record<string, DimensionVector> = {
  "1": DIMENSION_DIMENSIONLESS,
  dimensionless: DIMENSION_DIMENSIONLESS,
  Hz: [0, 0, -1, 0, 0, 0, 0],
  C: [0, 0, 1, 1, 0, 0, 0],
  coulomb: [0, 0, 1, 1, 0, 0, 0],
  Ohm: [2, 1, -3, -2, 0, 0, 0],
  ohm: [2, 1, -3, -2, 0, 0, 0],
  Ω: [2, 1, -3, -2, 0, 0, 0],
  F: [-2, -1, 4, 2, 0, 0, 0],
  farad: [-2, -1, 4, 2, 0, 0, 0],
  H: [2, 1, -2, -2, 0, 0, 0],
  henry: [2, 1, -2, -2, 0, 0, 0],
  T: [0, 1, -2, -1, 0, 0, 0],
  tesla: [0, 1, -2, -1, 0, 0, 0],
  Wb: [2, 1, -2, -1, 0, 0, 0],
  weber: [2, 1, -2, -1, 0, 0, 0],
  g: [0, 1, 0, 0, 0, 0, 0],
  mg: [0, 1, 0, 0, 0, 0, 0],
  mm: [1, 0, 0, 0, 0, 0, 0],
  cm: [1, 0, 0, 0, 0, 0, 0],
  km: [1, 0, 0, 0, 0, 0, 0],
  ms: [0, 0, 1, 0, 0, 0, 0],
  min: [0, 0, 1, 0, 0, 0, 0],
  h: [0, 0, 1, 0, 0, 0, 0],
  kN: [1, 1, -2, 0, 0, 0, 0],
  kPa: [-1, 1, -2, 0, 0, 0, 0],
  MPa: [-1, 1, -2, 0, 0, 0, 0],
  bar: [-1, 1, -2, 0, 0, 0, 0],
  kJ: [2, 1, -2, 0, 0, 0, 0],
  MJ: [2, 1, -2, 0, 0, 0, 0],
  kW: [2, 1, -3, 0, 0, 0, 0],
  MW: [2, 1, -3, 0, 0, 0, 0],
  kV: [2, 1, -3, -1, 0, 0, 0],
  mV: [2, 1, -3, -1, 0, 0, 0],
  mA: [0, 0, 0, 1, 0, 0, 0],
  kHz: [0, 0, -1, 0, 0, 0, 0],
  MHz: [0, 0, -1, 0, 0, 0, 0],
  GHz: [0, 0, -1, 0, 0, 0, 0],
};

function cleanZero(val: number): number {
  return Math.abs(val) < 1e-12 ? 0 : val;
}

function addDimensions(a: DimensionVector, b: DimensionVector): DimensionVector {
  return [
    cleanZero(a[0] + b[0]),
    cleanZero(a[1] + b[1]),
    cleanZero(a[2] + b[2]),
    cleanZero(a[3] + b[3]),
    cleanZero(a[4] + b[4]),
    cleanZero(a[5] + b[5]),
    cleanZero(a[6] + b[6]),
  ];
}

function subDimensions(a: DimensionVector, b: DimensionVector): DimensionVector {
  return [
    cleanZero(a[0] - b[0]),
    cleanZero(a[1] - b[1]),
    cleanZero(a[2] - b[2]),
    cleanZero(a[3] - b[3]),
    cleanZero(a[4] - b[4]),
    cleanZero(a[5] - b[5]),
    cleanZero(a[6] - b[6]),
  ];
}

function scaleDimension(a: DimensionVector, factor: number): DimensionVector {
  return [
    cleanZero(a[0] * factor),
    cleanZero(a[1] * factor),
    cleanZero(a[2] * factor),
    cleanZero(a[3] * factor),
    cleanZero(a[4] * factor),
    cleanZero(a[5] * factor),
    cleanZero(a[6] * factor),
  ];
}

function cloneDimension(d: DimensionVector): DimensionVector {
  return [
    cleanZero(d[0]),
    cleanZero(d[1]),
    cleanZero(d[2]),
    cleanZero(d[3]),
    cleanZero(d[4]),
    cleanZero(d[5]),
    cleanZero(d[6]),
  ];
}

/**
 * Formats a 7-element ISO 80000 dimension vector as `[L=..., M=..., T=..., I=..., Θ=..., N=..., J=...]`.
 */
export function formatSIExponents(d: DimensionVector): string {
  const labels = ["L", "M", "T", "I", "Θ", "N", "J"] as const;
  const parts = labels.map((label, idx) => `${label}=${cleanZero(d[idx] ?? 0)}`);
  return `[${parts.join(", ")}]`;
}

function lookupAtomicUnit(symbol: string): DimensionVector | null {
  if (Object.prototype.hasOwnProperty.call(STANDARD_UNITS, symbol)) {
    const found = STANDARD_UNITS[symbol];
    if (found) return cloneDimension(found);
  }
  if (Object.prototype.hasOwnProperty.call(SUPPLEMENTARY_UNITS, symbol)) {
    const found = SUPPLEMENTARY_UNITS[symbol];
    if (found) return cloneDimension(found);
  }
  return null;
}

function evalUnitAst(node: ExprNode): DimensionVector | null {
  switch (node.kind) {
    case "const":
      return node.value === 1 ? cloneDimension(DIMENSION_DIMENSIONLESS) : null;
    case "var":
      return lookupAtomicUnit(node.name);
    case "mul": {
      const l = evalUnitAst(node.left);
      const r = evalUnitAst(node.right);
      return l && r ? addDimensions(l, r) : null;
    }
    case "div": {
      const l = evalUnitAst(node.left);
      const r = evalUnitAst(node.right);
      return l && r ? subDimensions(l, r) : null;
    }
    case "pow": {
      const base = evalUnitAst(node.left);
      const exp = evaluateConstantNumeric(node.right);
      return base && exp !== null && Number.isFinite(exp) ? scaleDimension(base, exp) : null;
    }
    default:
      return null;
  }
}

/**
 * Parses a unit string (including compound SI units like `"m/s"`, `"m/s^2"`, `"N*m"`, `"kg*m/s^2"`, `"1"`)
 * or validates a `DimensionVector` tuple. Returns `null` if the unit expression is unrecognized.
 */
export function parseUnitDimension(unitSpec: DimensionSpec): DimensionVector | null {
  if (Array.isArray(unitSpec)) {
    if (unitSpec.length !== 7 || unitSpec.some((v) => typeof v !== "number" || !Number.isFinite(v))) {
      return null;
    }
    return cloneDimension(unitSpec);
  }

  const trimmed = unitSpec.trim();
  if (trimmed === "" || trimmed === "1") {
    return cloneDimension(DIMENSION_DIMENSIONLESS);
  }

  const direct = lookupAtomicUnit(trimmed);
  if (direct) return direct;

  try {
    const ast = parseExprString(trimmed);
    return evalUnitAst(ast);
  } catch {
    return null;
  }
}

/**
 * Infers and verifies ISO 80000 dimensional consistency across arithmetic equations/assignments.
 */
export function verifyDimensionalConsistency(
  variableUnits: VariableUnitMap,
  equations: DimensionalEquation[],
): DimensionalVerificationResult {
  const startTime = performance.now();
  const oracle = new DimensionalTheoryOracle();
  const resolvedDims = new Map<string, DimensionVector>();
  const mismatches: DimensionalDiagnostic[] = [];
  let nextLitId = 1;

  const entries = variableUnits instanceof Map ? Array.from(variableUnits.entries()) : Object.entries(variableUnits);
  for (const [varName, unitSpec] of entries) {
    const parsed = parseUnitDimension(unitSpec);
    if (!parsed) {
      mismatches.push({
        code: "DIM_UNKNOWN_UNIT",
        line: 0,
        target: varName,
        expr: typeof unitSpec === "string" ? unitSpec : JSON.stringify(unitSpec),
        message: `Unknown or malformed unit specification '${String(unitSpec)}' for variable '${varName}'.`,
      });
      continue;
    }
    resolvedDims.set(varName, parsed);
    oracle.assertLiteral({
      id: nextLitId++,
      predicate: "dimension",
      args: [varName, parsed],
    });
  }

  const inferExpr = (node: ExprNode, eq: DimensionalEquation): DimensionVector | null => {
    switch (node.kind) {
      case "const":
        return cloneDimension(DIMENSION_DIMENSIONLESS);

      case "var": {
        const known = resolvedDims.get(node.name);
        if (known) return cloneDimension(known);
        const atomic = lookupAtomicUnit(node.name);
        if (atomic) return atomic;
        mismatches.push({
          code: "DIM_UNKNOWN_UNIT",
          line: eq.line,
          target: eq.target,
          expr: eq.expr,
          message: `Unknown dimension for identifier '${node.name}' on line ${eq.line} in '${eq.target} = ${eq.expr}'.`,
        });
        return null;
      }

      case "neg":
        return inferExpr(node.child, eq);

      case "add":
      case "sub": {
        const op = node.kind === "add" ? "+" : "-";
        const leftDim = inferExpr(node.left, eq);
        const rightDim = inferExpr(node.right, eq);
        if (!leftDim || !rightDim) return null;
        if (!areDimensionsEqual(leftDim, rightDim)) {
          const expected = formatSIExponents(leftDim);
          const actual = formatSIExponents(rightDim);
          mismatches.push({
            code: "DIM_MISMATCH",
            line: eq.line,
            target: eq.target,
            expr: eq.expr,
            operator: op,
            expected,
            actual,
            expectedVector: leftDim,
            actualVector: rightDim,
            message: `Dimensional mismatch on line ${eq.line} in '${eq.target} = ${eq.expr}' (${op}): left operand has ${expected} whereas right operand has ${actual}.`,
          });
          return null;
        }
        return leftDim;
      }

      case "mul": {
        const leftDim = inferExpr(node.left, eq);
        const rightDim = inferExpr(node.right, eq);
        return leftDim && rightDim ? addDimensions(leftDim, rightDim) : null;
      }

      case "div": {
        const leftDim = inferExpr(node.left, eq);
        const rightDim = inferExpr(node.right, eq);
        return leftDim && rightDim ? subDimensions(leftDim, rightDim) : null;
      }

      case "sqr": {
        const childDim = inferExpr(node.child, eq);
        return childDim ? scaleDimension(childDim, 2) : null;
      }

      case "sqrt": {
        const childDim = inferExpr(node.child, eq);
        return childDim ? scaleDimension(childDim, 0.5) : null;
      }

      case "sin":
      case "cos": {
        const childDim = inferExpr(node.child, eq);
        if (!childDim) return null;
        if (!areDimensionsEqual(childDim, DIMENSION_DIMENSIONLESS)) {
          const expected = formatSIExponents(DIMENSION_DIMENSIONLESS);
          const actual = formatSIExponents(childDim);
          mismatches.push({
            code: "DIM_MISMATCH",
            line: eq.line,
            target: eq.target,
            expr: eq.expr,
            operator: node.kind,
            expected,
            actual,
            expectedVector: DIMENSION_DIMENSIONLESS,
            actualVector: childDim,
            message: `Dimensional mismatch on line ${eq.line} in '${eq.target} = ${eq.expr}' (${node.kind}): expected dimensionless argument ${expected}, got ${actual}.`,
          });
          return null;
        }
        return cloneDimension(DIMENSION_DIMENSIONLESS);
      }

      case "pow": {
        const baseDim = inferExpr(node.left, eq);
        if (!baseDim) return null;
        const constExp = evaluateConstantNumeric(node.right);
        if (constExp !== null && Number.isFinite(constExp)) {
          return scaleDimension(baseDim, constExp);
        }
        const expDim = inferExpr(node.right, eq);
        if (!expDim) return null;
        if (!areDimensionsEqual(expDim, DIMENSION_DIMENSIONLESS)) {
          const expected = formatSIExponents(DIMENSION_DIMENSIONLESS);
          const actual = formatSIExponents(expDim);
          mismatches.push({
            code: "DIM_MISMATCH",
            line: eq.line,
            target: eq.target,
            expr: eq.expr,
            operator: "^",
            expected,
            actual,
            expectedVector: DIMENSION_DIMENSIONLESS,
            actualVector: expDim,
            message: `Dimensional mismatch on line ${eq.line} in '${eq.target} = ${eq.expr}' (^): exponent must be dimensionless ${expected}, got ${actual}.`,
          });
          return null;
        }
        if (areDimensionsEqual(baseDim, DIMENSION_DIMENSIONLESS)) {
          return cloneDimension(DIMENSION_DIMENSIONLESS);
        }
        mismatches.push({
          code: "DIM_MISMATCH",
          line: eq.line,
          target: eq.target,
          expr: eq.expr,
          operator: "^",
          expected: formatSIExponents(DIMENSION_DIMENSIONLESS),
          actual: formatSIExponents(baseDim),
          expectedVector: DIMENSION_DIMENSIONLESS,
          actualVector: baseDim,
          message: `Dimensional mismatch on line ${eq.line} in '${eq.target} = ${eq.expr}' (^): non-constant exponent requires dimensionless base, got ${formatSIExponents(baseDim)}.`,
        });
        return null;
      }

      case "call": {
        const fn = node.fn.toLowerCase();
        const arg0 = node.args[0];
        if (!arg0) {
          mismatches.push({
            code: "DIM_PARSE_ERROR",
            line: eq.line,
            target: eq.target,
            expr: eq.expr,
            message: `Function '${node.fn}' requires at least one argument on line ${eq.line}.`,
          });
          return null;
        }
        if (fn === "abs") return inferExpr(arg0, eq);
        if (fn === "sqrt") {
          const d = inferExpr(arg0, eq);
          return d ? scaleDimension(d, 0.5) : null;
        }
        if (fn === "sqr") {
          const d = inferExpr(arg0, eq);
          return d ? scaleDimension(d, 2) : null;
        }
        if (fn === "pow" && node.args[1]) {
          return inferExpr({ kind: "pow", left: arg0, right: node.args[1] }, eq);
        }
        if (fn === "sin" || fn === "cos" || fn === "tan" || fn === "exp" || fn === "log" || fn === "ln") {
          const d = inferExpr(arg0, eq);
          if (!d) return null;
          if (!areDimensionsEqual(d, DIMENSION_DIMENSIONLESS)) {
            const expected = formatSIExponents(DIMENSION_DIMENSIONLESS);
            const actual = formatSIExponents(d);
            mismatches.push({
              code: "DIM_MISMATCH",
              line: eq.line,
              target: eq.target,
              expr: eq.expr,
              operator: node.fn,
              expected,
              actual,
              expectedVector: DIMENSION_DIMENSIONLESS,
              actualVector: d,
              message: `Dimensional mismatch on line ${eq.line} in '${eq.target} = ${eq.expr}' (${node.fn}): expected dimensionless argument ${expected}, got ${actual}.`,
            });
            return null;
          }
          return cloneDimension(DIMENSION_DIMENSIONLESS);
        }
        mismatches.push({
          code: "DIM_PARSE_ERROR",
          line: eq.line,
          target: eq.target,
          expr: eq.expr,
          message: `Unsupported function '${node.fn}' in dimensional equation on line ${eq.line}.`,
        });
        return null;
      }
    }
  };

  for (const eq of equations) {
    let ast: ExprNode;
    try {
      ast = parseExprString(eq.expr);
    } catch (err: unknown) {
      mismatches.push({
        code: "DIM_PARSE_ERROR",
        line: eq.line,
        target: eq.target,
        expr: eq.expr,
        message: `Failed to parse expression '${eq.expr}' on line ${eq.line}: ${err instanceof Error ? err.message : String(err)}`,
      });
      continue;
    }

    const rhsDim = inferExpr(ast, eq);
    if (!rhsDim) continue;

    const lhsDim = resolvedDims.get(eq.target);
    if (lhsDim) {
      if (!areDimensionsEqual(lhsDim, rhsDim)) {
        const expected = formatSIExponents(lhsDim);
        const actual = formatSIExponents(rhsDim);
        mismatches.push({
          code: "DIM_MISMATCH",
          line: eq.line,
          target: eq.target,
          expr: eq.expr,
          operator: "=",
          expected,
          actual,
          expectedVector: lhsDim,
          actualVector: rhsDim,
          message: `Dimensional mismatch on line ${eq.line} for '${eq.target} = ${eq.expr}': expected ${expected} but inferred ${actual}.`,
        });
      }
    } else {
      resolvedDims.set(eq.target, rhsDim);
      oracle.assertLiteral({
        id: nextLitId++,
        predicate: "dimension",
        args: [eq.target, rhsDim],
      });
    }
  }

  const oracleCheck = oracle.checkSat();
  if (!oracleCheck.isSat && oracleCheck.conflict) {
    mismatches.push({
      code: "DIM_MISMATCH",
      line: 0,
      target: oracleCheck.conflict.culpritEntities[0] ?? "",
      expr: "",
      message: oracleCheck.conflict.explanation,
    });
  }

  const inferredUnits: Record<string, DimensionVector> = {};
  const formattedUnits: Record<string, string> = {};
  for (const [k, v] of resolvedDims.entries()) {
    inferredUnits[k] = v;
    formattedUnits[k] = formatSIExponents(v);
  }

  const verified = mismatches.length === 0;
  const durationMs = performance.now() - startTime;
  const summary = verified
    ? `VERIFIED: All ${equations.length} equation(s) are dimensionally consistent under ISO 80000.`
    : `FAILED: Detected ${mismatches.length} dimensional diagnostic(s) across ${equations.length} equation(s).`;

  return {
    verified,
    mismatches,
    inferredUnits,
    formattedUnits,
    durationMs,
    summary,
  };
}

// ============================================================================
// 2. Relational Kernel Equivalence Verification
// ============================================================================

export interface KernelInputBound {
  variable: string;
  min: number;
  max: number;
}

export interface PiecewiseKernelBranch {
  guard?: NonlinearConstraint[] | undefined;
  condition?: NonlinearConstraint[] | undefined;
  expr?: ExprNode | string | undefined;
  output?: ExprNode | string | undefined;
}

export type KernelSpec =
  | ExprNode
  | string
  | PiecewiseKernelBranch[]
  | {
      name?: string | undefined;
      expr?: ExprNode | string | undefined;
      output?: ExprNode | string | undefined;
      branches?: PiecewiseKernelBranch[] | undefined;
    };

export interface KernelEquivalenceExtraOptions {
  delta?: number | undefined;
  maxSubdivisions?: number | undefined;
}

export interface KernelEquivalenceOptions extends KernelEquivalenceExtraOptions {
  inputBounds: KernelInputBound[];
  epsilon: number;
}

export interface KernelEquivalenceResult {
  verified: boolean;
  status: "VERIFIED" | "RELATIONAL_DRIFT" | "UNKNOWN";
  code?: "RELATIONAL_DRIFT" | "SOLVER_UNKNOWN" | undefined;
  epsilon: number;
  checkedBranchPairs: number;
  refValue?: number | undefined;
  targetValue?: number | undefined;
  diff?: number | undefined;
  counterexample?: Record<string, number> | undefined;
  relationalSummary?: string | undefined;
  durationMs: number;
  summary: string;
}

interface NormalizedKernelBranch {
  guard: NonlinearConstraint[];
  expr: ExprNode;
}

function toExprNode(raw: ExprNode | string): ExprNode {
  return typeof raw === "string" ? parseExprString(raw) : raw;
}

function normalizeKernelSpec(spec: KernelSpec, label: string): NormalizedKernelBranch[] {
  if (typeof spec === "string") {
    return [{ guard: [], expr: parseExprString(spec) }];
  }
  if (Array.isArray(spec)) {
    if (spec.length === 0) {
      throw new Error(`Kernel spec '${label}' cannot have an empty branch list.`);
    }
    return spec.map((b, idx) => {
      const rawExpr = b.expr ?? b.output;
      if (rawExpr === undefined) {
        throw new Error(`Branch ${idx} of kernel '${label}' is missing 'expr' / 'output'.`);
      }
      return {
        guard: b.guard ?? b.condition ?? [],
        expr: toExprNode(rawExpr),
      };
    });
  }
  if ("kind" in spec) {
    return [{ guard: [], expr: spec }];
  }
  if (spec.branches && spec.branches.length > 0) {
    return normalizeKernelSpec(spec.branches, spec.name ?? label);
  }
  const rawExpr = spec.expr ?? spec.output;
  if (rawExpr === undefined) {
    throw new Error(`Kernel spec '${spec.name ?? label}' must provide 'expr', 'output', or 'branches'.`);
  }
  return [{ guard: [], expr: toExprNode(rawExpr) }];
}

function checkConstraintAtPoint(c: NonlinearConstraint, point: Record<string, number>): boolean {
  const lhs = evaluateExprNumeric(c.expr, point);
  if (!Number.isFinite(lhs)) return false;
  const eps = 1e-12;
  switch (c.rel) {
    case "<=":
      return lhs <= c.rhs + eps;
    case "<":
      return lhs < c.rhs;
    case ">=":
      return lhs >= c.rhs - eps;
    case ">":
      return lhs > c.rhs;
    case "==":
      return Math.abs(lhs - c.rhs) <= 1e-9;
    case "!=":
      return Math.abs(lhs - c.rhs) > 1e-12;
  }
}

function solveRefutationConstraints(
  constraints: NonlinearConstraint[],
  initialBox: Map<string, Interval>,
  delta: number,
  maxSubdivisions: number,
): { status: "SAT" | "UNSAT" | "UNKNOWN"; point?: Record<string, number> | undefined } {
  const theoryLits = new Map<number, NonlinearConstraint>();
  const clauses: number[][] = [];
  let litId = 1;
  for (const c of constraints) {
    theoryLits.set(litId, c);
    clauses.push([litId]);
    litId++;
  }

  const solver = new DpllTSolver({
    clauses,
    theoryLiterals: theoryLits,
    initialBox,
    delta,
    maxSubdivisions,
    useNlsat: true,
  });

  const res = solver.solve();
  if (res.status === "UNSAT") {
    return { status: "UNSAT" };
  }
  if (res.status === "DELTA_SAT") {
    const point: Record<string, number> = {};
    for (const [varName, inv] of initialBox.entries()) {
      point[varName] = inv.mid;
    }
    if (res.solutionBox) {
      for (const [varName, inv] of res.solutionBox.entries()) {
        const bound = initialBox.get(varName);
        if (bound) {
          point[varName] = Math.min(bound.hi, Math.max(bound.lo, inv.mid));
        } else {
          point[varName] = inv.mid;
        }
      }
    }
    return { status: "SAT", point };
  }
  return { status: "UNKNOWN" };
}

/**
 * Verifies relational equivalence `|ref(x) - target(x)| <= epsilon` across all shared
 * input bounds for linear and piecewise-affine kernels.
 */
export function verifyKernelEquivalence(
  referenceSpec: KernelSpec,
  targetSpec: KernelSpec,
  inputBounds: KernelInputBound[],
  epsilon: number,
  extraOptions?: KernelEquivalenceExtraOptions,
): KernelEquivalenceResult;
export function verifyKernelEquivalence(
  referenceSpec: KernelSpec,
  targetSpec: KernelSpec,
  options: KernelEquivalenceOptions,
): KernelEquivalenceResult;
export function verifyKernelEquivalence(
  referenceSpec: KernelSpec,
  targetSpec: KernelSpec,
  boundsOrOptions: KernelInputBound[] | KernelEquivalenceOptions,
  maybeEpsilon?: number,
  extraOptions?: KernelEquivalenceExtraOptions,
): KernelEquivalenceResult {
  const startTime = performance.now();

  const inputBounds = Array.isArray(boundsOrOptions) ? boundsOrOptions : boundsOrOptions.inputBounds;
  const epsilon = Array.isArray(boundsOrOptions) ? (maybeEpsilon ?? 0) : boundsOrOptions.epsilon;
  const opts = Array.isArray(boundsOrOptions) ? extraOptions : boundsOrOptions;
  const delta = opts?.delta ?? 1e-6;
  const maxSubdivisions = opts?.maxSubdivisions ?? 1000;

  if (!Number.isFinite(epsilon) || epsilon < 0) {
    throw new Error(`Kernel equivalence tolerance 'epsilon' must be a finite number >= 0, got ${epsilon}.`);
  }

  const refBranches = normalizeKernelSpec(referenceSpec, "reference");
  const targetBranches = normalizeKernelSpec(targetSpec, "target");

  const initialBox = new Map<string, Interval>();
  const inputVarNames: string[] = [];
  for (const bound of inputBounds) {
    if (!Number.isFinite(bound.min) || !Number.isFinite(bound.max) || bound.min > bound.max) {
      throw new Error(
        `Invalid input bound for '${bound.variable}': [${bound.min}, ${bound.max}] requires finite min <= max.`,
      );
    }
    initialBox.set(bound.variable, new Interval(bound.min, bound.max));
    if (!inputVarNames.includes(bound.variable)) {
      inputVarNames.push(bound.variable);
    }
  }

  // Bridge RelationalVerifier for structural 2-safety / TVPI tracking on linear single-branch specs
  const relational = new RelationalVerifier();
  let relationalSummary: string | undefined;
  if (refBranches.length === 1 && targetBranches.length === 1 && inputVarNames.length > 0) {
    const refBranch0 = refBranches[0];
    if (refBranch0 && CraigInterpolator.toLinearConstraints({ expr: refBranch0.expr, rel: "<=", rhs: 0 }) !== null) {
      const boundConstraints: NonlinearConstraint[] = inputBounds.flatMap((b) => [
        { expr: { kind: "var", name: b.variable }, rel: ">=", rhs: b.min },
        { expr: { kind: "var", name: b.variable }, rel: "<=", rhs: b.max },
      ]);
      const detRes = relational.verifyObservationalDeterminism(
        inputVarNames,
        ["__kernel_out"],
        [
          ...boundConstraints,
          {
            expr: {
              kind: "sub",
              left: { kind: "var", name: "__kernel_out" },
              right: refBranch0.expr,
            },
            rel: "==",
            rhs: 0,
          },
        ],
      );
      relationalSummary = detRes.summary;
    }
  }

  let checkedBranchPairs = 0;
  let sawUnknown = false;

  for (const rBranch of refBranches) {
    for (const tBranch of targetBranches) {
      checkedBranchPairs++;
      const sharedGuards = [...rBranch.guard, ...tBranch.guard];

      const positiveViolation: NonlinearConstraint = {
        expr: { kind: "sub", left: rBranch.expr, right: tBranch.expr },
        rel: ">",
        rhs: epsilon,
      };

      const negativeViolation: NonlinearConstraint = {
        expr: { kind: "sub", left: tBranch.expr, right: rBranch.expr },
        rel: ">",
        rhs: epsilon,
      };

      for (const violation of [positiveViolation, negativeViolation]) {
        const queryRes = solveRefutationConstraints([...sharedGuards, violation], initialBox, delta, maxSubdivisions);

        if (queryRes.status === "SAT" && queryRes.point) {
          const point = queryRes.point;
          const guardsSatisfied = sharedGuards.every((g) => checkConstraintAtPoint(g, point));
          const refVal = evaluateExprNumeric(rBranch.expr, point);
          const targetVal = evaluateExprNumeric(tBranch.expr, point);
          const diff = Math.abs(refVal - targetVal);

          if (guardsSatisfied && Number.isFinite(diff) && diff > epsilon) {
            const durationMs = performance.now() - startTime;
            return {
              verified: false,
              status: "RELATIONAL_DRIFT",
              code: "RELATIONAL_DRIFT",
              epsilon,
              checkedBranchPairs,
              refValue: refVal,
              targetValue: targetVal,
              diff,
              counterexample: point,
              relationalSummary,
              durationMs,
              summary: `RELATIONAL_DRIFT: |ref(x) - target(x)| = ${diff} exceeds epsilon=${epsilon} (ref=${refVal}, target=${targetVal}).`,
            };
          }
          // Non-exact boundary point from HC4 fallback could not confirm strict violation
          sawUnknown = true;
        } else if (queryRes.status === "UNKNOWN") {
          sawUnknown = true;
        }
      }
    }
  }

  const durationMs = performance.now() - startTime;
  if (sawUnknown) {
    return {
      verified: false,
      status: "UNKNOWN",
      code: "SOLVER_UNKNOWN",
      epsilon,
      checkedBranchPairs,
      relationalSummary,
      durationMs,
      summary: `UNKNOWN: Could not certify equivalence within epsilon=${epsilon} across ${checkedBranchPairs} branch pair(s).`,
    };
  }

  return {
    verified: true,
    status: "VERIFIED",
    epsilon,
    checkedBranchPairs,
    relationalSummary,
    durationMs,
    summary: `VERIFIED: |ref(x) - target(x)| <= ${epsilon} formally certified across ${checkedBranchPairs} branch pair(s).`,
  };
}

// ============================================================================
// 3. Closed-Loop Controller + Plant Verification
// ============================================================================

export interface DiscreteControllerContract {
  name?: string | undefined;
  inputs?: string[] | undefined;
  states?: string[] | undefined;
  outputs?: string[] | undefined;
  init?: NonlinearConstraint[] | undefined;
  assumptions?: NonlinearConstraint[] | undefined;
  transition: NonlinearConstraint[];
  guarantees?: NonlinearConstraint[] | undefined;
}

export interface PlantTransitionSpec {
  name?: string | undefined;
  inputs?: string[] | undefined;
  states: string[];
  outputs?: string[] | undefined;
  init: NonlinearConstraint[];
  bounds?: (NonlinearConstraint | KernelInputBound)[] | undefined;
  assumptions?: NonlinearConstraint[] | undefined;
  transition: NonlinearConstraint[];
}

export interface ClosedLoopOptions {
  name?: string | undefined;
  wiring?: NonlinearConstraint[] | undefined;
  maxDepth?: number | undefined;
  gitCommitSha?: string | undefined;
}

export interface ClosedLoopVerificationInput extends ClosedLoopOptions {
  controller: DiscreteControllerContract;
  plant: PlantTransitionSpec;
  safetyInvariant: NonlinearConstraint[];
}

export interface ClosedLoopCounterexampleStep {
  step: number;
  predicate: string;
  state: Record<string, number>;
}

export interface ClosedLoopVerificationResult {
  verified: boolean;
  status: "SAFE" | "UNSAFE" | "UNKNOWN";
  contract: AssumeGuaranteeContract;
  invariant?: NonlinearConstraint[] | undefined;
  formattedInvariant?: string[] | undefined;
  counterexample?: ClosedLoopCounterexampleStep[] | undefined;
  depth: number;
  iterations: number;
  manifest: DigitalThreadProofManifest;
  digest: string;
  durationMs: number;
  summary: string;
}

function normalizePrimedExpr(node: ExprNode): ExprNode {
  switch (node.kind) {
    case "var":
      return isPrimedVar(node.name) ? { kind: "var", name: toPrimedVar(toUnprimedVar(node.name)) } : node;
    case "const":
      return node;
    case "neg":
    case "sqr":
    case "sqrt":
    case "sin":
    case "cos":
      return { kind: node.kind, child: normalizePrimedExpr(node.child) };
    case "add":
    case "sub":
    case "mul":
    case "div":
    case "pow":
      return {
        kind: node.kind,
        left: normalizePrimedExpr(node.left),
        right: normalizePrimedExpr(node.right),
      };
    case "call":
      return {
        kind: "call",
        fn: node.fn,
        args: node.args.map((a) => normalizePrimedExpr(a)),
      };
  }
}

function normalizeConstraintList(constraints: NonlinearConstraint[]): NonlinearConstraint[] {
  return constraints.map((c) => ({
    expr: normalizePrimedExpr(c.expr),
    rel: c.rel,
    rhs: c.rhs,
  }));
}

function expandBounds(bounds: (NonlinearConstraint | KernelInputBound)[] | undefined): NonlinearConstraint[] {
  if (!bounds) return [];
  const out: NonlinearConstraint[] = [];
  for (const b of bounds) {
    if ("variable" in b) {
      out.push(
        { expr: { kind: "var", name: b.variable }, rel: ">=", rhs: b.min },
        { expr: { kind: "var", name: b.variable }, rel: "<=", rhs: b.max },
      );
    } else {
      out.push({
        expr: normalizePrimedExpr(b.expr),
        rel: b.rel,
        rhs: b.rhs,
      });
    }
  }
  return out;
}

function formatCounterexample(
  steps: SpacerCounterexampleStep[] | undefined,
): ClosedLoopCounterexampleStep[] | undefined {
  if (!steps) return undefined;
  return steps.map((s) => {
    const stateObj: Record<string, number> = {};
    for (const [k, v] of s.state.entries()) {
      stateObj[k] = v;
    }
    return {
      step: s.step,
      predicate: s.predicate,
      state: stateObj,
    };
  });
}

/**
 * Verifies closed-loop safety of a discrete controller contract coupled with a
 * continuous/discretized plant transition system via CHC lowering + Spacer PDR,
 * and emits a SHA-256 `DigitalThreadProofManifest`.
 */
export function verifyClosedLoopControllerPlant(input: ClosedLoopVerificationInput): ClosedLoopVerificationResult;
export function verifyClosedLoopControllerPlant(
  controller: DiscreteControllerContract,
  plant: PlantTransitionSpec,
  safetyInvariant: NonlinearConstraint[],
  options?: ClosedLoopOptions,
): ClosedLoopVerificationResult;
export function verifyClosedLoopControllerPlant(
  inputOrController: ClosedLoopVerificationInput | DiscreteControllerContract,
  maybePlant?: PlantTransitionSpec,
  maybeSafetyInvariant?: NonlinearConstraint[],
  maybeOptions?: ClosedLoopOptions,
): ClosedLoopVerificationResult {
  const startTime = performance.now();

  let controller: DiscreteControllerContract;
  let plant: PlantTransitionSpec;
  let safetyInvariant: NonlinearConstraint[];
  let options: ClosedLoopOptions;

  if ("controller" in inputOrController && "plant" in inputOrController) {
    controller = inputOrController.controller;
    plant = inputOrController.plant;
    safetyInvariant = inputOrController.safetyInvariant;
    options = inputOrController;
  } else {
    if (!maybePlant || !maybeSafetyInvariant) {
      throw new Error("verifyClosedLoopControllerPlant requires controller, plant, and safetyInvariant.");
    }
    controller = inputOrController;
    plant = maybePlant;
    safetyInvariant = maybeSafetyInvariant;
    options = maybeOptions ?? {};
  }

  const systemName = options.name ?? `${controller.name ?? "Controller"}_${plant.name ?? "Plant"}_ClosedLoop`;

  const init = normalizeConstraintList([...(controller.init ?? []), ...plant.init]);
  const assumptions = normalizeConstraintList([
    ...(controller.assumptions ?? []),
    ...(plant.assumptions ?? []),
    ...expandBounds(plant.bounds),
  ]);
  const transition = normalizeConstraintList([
    ...controller.transition,
    ...plant.transition,
    ...(options.wiring ?? []),
  ]);
  const guarantees = normalizeConstraintList([...safetyInvariant, ...(controller.guarantees ?? [])]);

  // Partition variables cleanly across states, outputs, and inputs without duplicates
  const stateSet = new Set<string>([...(controller.states ?? []), ...plant.states]);
  const outputSet = new Set<string>();
  for (const v of [...(controller.outputs ?? []), ...(plant.outputs ?? [])]) {
    if (!stateSet.has(v)) outputSet.add(v);
  }
  const inputSet = new Set<string>();
  for (const v of [...(controller.inputs ?? []), ...(plant.inputs ?? [])]) {
    if (!stateSet.has(v) && !outputSet.has(v)) inputSet.add(v);
  }

  // Ensure every variable referenced in constraints is tracked in the CHC predicate signature
  const referenced = new Set<string>();
  for (const c of [...init, ...assumptions, ...transition, ...guarantees]) {
    collectExprVariables(c.expr, referenced);
  }
  for (const rawVar of referenced) {
    const base = toUnprimedVar(rawVar);
    if (!stateSet.has(base) && !outputSet.has(base) && !inputSet.has(base)) {
      inputSet.add(base);
    }
  }

  const contract: AssumeGuaranteeContract = {
    name: systemName,
    inputs: Array.from(inputSet),
    states: Array.from(stateSet),
    outputs: Array.from(outputSet),
    init,
    assumptions,
    transition,
    guarantees,
  };

  const chc = ChcLowering.fromContract(contract);
  const spacer = new SpacerEngine(chc, { maxDepth: options.maxDepth ?? 15 });
  const spacerRes = spacer.check();

  const verified = spacerRes.status === "SAFE";

  let invariant: NonlinearConstraint[] | undefined;
  let formattedInvariant: string[] | undefined;
  if (verified) {
    const merged: NonlinearConstraint[] = [];
    const seen = new Set<string>();
    if (spacerRes.inductiveInvariants) {
      for (const list of spacerRes.inductiveInvariants.values()) {
        for (const c of list) {
          const key = formatConstraint(c);
          if (!seen.has(key)) {
            seen.add(key);
            merged.push(c);
          }
        }
      }
    }
    for (const g of guarantees) {
      const key = formatConstraint(g);
      if (!seen.has(key)) {
        seen.add(key);
        merged.push(g);
      }
    }
    invariant = merged;
    formattedInvariant = merged.map((c) => formatConstraint(c));
  }

  const counterexample = !verified ? formatCounterexample(spacerRes.counterexample) : undefined;

  const claimPayload = JSON.stringify({
    systemName,
    inputs: contract.inputs,
    states: contract.states,
    outputs: contract.outputs,
    init: init.map((c) => formatConstraint(c)),
    assumptions: assumptions.map((c) => formatConstraint(c)),
    transition: transition.map((c) => formatConstraint(c)),
    guarantees: guarantees.map((c) => formatConstraint(c)),
    verdict: spacerRes.status,
    depth: spacerRes.depth,
  });

  const claimSha256 = ProofManifestGenerator.hashContent(claimPayload);
  const verificationStatus: ProofManifestItem["verificationStatus"] =
    spacerRes.status === "SAFE" ? "CERTIFIED_SAFE" : spacerRes.status === "UNSAFE" ? "FALSIFIED" : "UNCHECKED";

  const manifestItem: ProofManifestItem = {
    domain: "formal_proof",
    identifier: `${systemName}::closed_loop_safety`,
    sha256: claimSha256,
    verificationStatus,
    engine: "spacer_chc",
    rigor: spacerRes.status === "UNKNOWN" ? undefined : "rigorous",
    witnessTraceId: counterexample ? `cex-depth-${spacerRes.depth}` : undefined,
    timestamp: new Date().toISOString(),
  };

  const manifest = ProofManifestGenerator.generateManifest([manifestItem], options.gitCommitSha ?? "HEAD", {
    algorithm: "sha256",
  });
  const digest = manifest.compositeRootHash;
  const durationMs = performance.now() - startTime;

  return {
    verified,
    status: spacerRes.status,
    contract,
    invariant,
    formattedInvariant,
    counterexample,
    depth: spacerRes.depth,
    iterations: spacerRes.iterations,
    manifest,
    digest,
    durationMs,
    summary: spacerRes.summary,
  };
}

/**
 * Facade bundling cross-language dimensional, relational, and closed-loop co-verification.
 */
export class PolyglotHigherVerifier {
  public verifyDimensionalConsistency(
    variableUnits: VariableUnitMap,
    equations: DimensionalEquation[],
  ): DimensionalVerificationResult {
    return verifyDimensionalConsistency(variableUnits, equations);
  }

  public verifyKernelEquivalence(
    referenceSpec: KernelSpec,
    targetSpec: KernelSpec,
    inputBounds: KernelInputBound[],
    epsilon: number,
    extraOptions?: KernelEquivalenceExtraOptions,
  ): KernelEquivalenceResult {
    return verifyKernelEquivalence(referenceSpec, targetSpec, inputBounds, epsilon, extraOptions);
  }

  public verifyClosedLoopControllerPlant(input: ClosedLoopVerificationInput): ClosedLoopVerificationResult {
    return verifyClosedLoopControllerPlant(input);
  }
}
