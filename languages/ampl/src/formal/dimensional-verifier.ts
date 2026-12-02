// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/ampl — ISO 80000 Dimensional Consistency Verifier.
 *
 * Wires `@modelscript/runtime`'s `DimensionalTheoryOracle` into AMPL `var`, `param`,
 * `subject to` constraints, and objectives using unit annotations from:
 *   - Inline/preceding AMPL comments (`# unit: MW`, `# [m/s]`, `/* unit: N *\/`)
 *   - AMPL `suffix unit` / `let x.unit := "..."` statements
 *   - `InstantiatedVar.customSuffixes` (`unit`)
 *   - Explicit `options.units` map
 *
 * Emits `M9526` (`DIMENSIONAL_MISMATCH`) with `SourceRange` on any dimensional inconsistency.
 */

import {
  DIMENSION_DIMENSIONLESS,
  DimensionalTheoryOracle,
  STANDARD_UNITS,
  areDimensionsEqual,
  formatDimension,
  type DimensionVector,
} from "@modelscript/runtime";
import { AmplErrorCode, type DiagnosticItem } from "../errors.js";
import type { AmplExpr, AmplModel, InstantiatedProblem, SourceRange } from "../types.js";

export interface DimensionalVerifierOptions {
  /** Explicit variable/parameter unit overrides (`varName -> unitString | DimensionVector`). */
  units?: Record<string, string | DimensionVector> | undefined;
  /** Raw AMPL source text for extracting `# unit: ...` / `# [...]` comment annotations. */
  sourceText?: string | undefined;
  /** Also flag inequalities comparing a dimensional variable against a non-zero dimensionless literal (default: false). */
  strictLiteralBounds?: boolean | undefined;
}

export interface DimensionalVerificationReport {
  verified: boolean;
  unitsResolved: Record<string, { unit?: string | undefined; vector: DimensionVector; formatted: string }>;
  unknownUnits: Array<{ symbol: string; rawUnit: string; range?: SourceRange | undefined }>;
  diagnostics: DiagnosticItem[];
  checksPerformed: number;
}

const AMPL_EXTRA_UNITS: Record<string, DimensionVector> = {
  "1": DIMENSION_DIMENSIONLESS,
  dimensionless: DIMENSION_DIMENSIONLESS,
  pu: DIMENSION_DIMENSIONLESS,
  pct: DIMENSION_DIMENSIONLESS,
  percent: DIMENSION_DIMENSIONLESS,
  Hz: [0, 0, -1, 0, 0, 0, 0],
  kHz: [0, 0, -1, 0, 0, 0, 0],
  MHz: [0, 0, -1, 0, 0, 0, 0],
  GHz: [0, 0, -1, 0, 0, 0, 0],
  C: [0, 0, 1, 1, 0, 0, 0],
  Ohm: [2, 1, -3, -2, 0, 0, 0],
  ohm: [2, 1, -3, -2, 0, 0, 0],
  F: [-2, -1, 4, 2, 0, 0, 0],
  H: [2, 1, -2, -2, 0, 0, 0],
  T: [0, 1, -2, -1, 0, 0, 0],
  Wb: [2, 1, -2, -1, 0, 0, 0],
  g: [0, 1, 0, 0, 0, 0, 0],
  mg: [0, 1, 0, 0, 0, 0, 0],
  t: [0, 1, 0, 0, 0, 0, 0],
  ton: [0, 1, 0, 0, 0, 0, 0],
  mm: [1, 0, 0, 0, 0, 0, 0],
  cm: [1, 0, 0, 0, 0, 0, 0],
  km: [1, 0, 0, 0, 0, 0, 0],
  ms: [0, 0, 1, 0, 0, 0, 0],
  min: [0, 0, 1, 0, 0, 0, 0],
  h: [0, 0, 1, 0, 0, 0, 0],
  hr: [0, 0, 1, 0, 0, 0, 0],
  kN: [1, 1, -2, 0, 0, 0, 0],
  kPa: [-1, 1, -2, 0, 0, 0, 0],
  MPa: [-1, 1, -2, 0, 0, 0, 0],
  bar: [-1, 1, -2, 0, 0, 0, 0],
  kJ: [2, 1, -2, 0, 0, 0, 0],
  MJ: [2, 1, -2, 0, 0, 0, 0],
  kW: [2, 1, -3, 0, 0, 0, 0],
  MW: [2, 1, -3, 0, 0, 0, 0],
  GW: [2, 1, -3, 0, 0, 0, 0],
  kWh: [2, 1, -2, 0, 0, 0, 0],
  MWh: [2, 1, -2, 0, 0, 0, 0],
  VA: [2, 1, -3, 0, 0, 0, 0],
  kVA: [2, 1, -3, 0, 0, 0, 0],
  MVA: [2, 1, -3, 0, 0, 0, 0],
  Mvar: [2, 1, -3, 0, 0, 0, 0],
  kvar: [2, 1, -3, 0, 0, 0, 0],
  kV: [2, 1, -3, -1, 0, 0, 0],
  mV: [2, 1, -3, -1, 0, 0, 0],
  kA: [0, 0, 0, 1, 0, 0, 0],
  mA: [0, 0, 0, 1, 0, 0, 0],
};

function addDim(a: DimensionVector, b: DimensionVector): DimensionVector {
  return [a[0] + b[0], a[1] + b[1], a[2] + b[2], a[3] + b[3], a[4] + b[4], a[5] + b[5], a[6] + b[6]];
}

function subDim(a: DimensionVector, b: DimensionVector): DimensionVector {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2], a[3] - b[3], a[4] - b[4], a[5] - b[5], a[6] - b[6]];
}

function scaleDim(a: DimensionVector, k: number): DimensionVector {
  return [a[0] * k, a[1] * k, a[2] * k, a[3] * k, a[4] * k, a[5] * k, a[6] * k];
}

function lookupAtomicUnit(tok: string): DimensionVector | null {
  if (Object.prototype.hasOwnProperty.call(STANDARD_UNITS, tok)) {
    return [...STANDARD_UNITS[tok]!] as DimensionVector;
  }
  if (Object.prototype.hasOwnProperty.call(AMPL_EXTRA_UNITS, tok)) {
    return [...AMPL_EXTRA_UNITS[tok]!] as DimensionVector;
  }
  return null;
}

/**
 * Parses an SI / engineering unit expression such as `"m/s"`, `"kg*m/s^2"`, `"MW"`, `"m^2"`, `"1"`.
 */
export function parseAmplUnitSpec(spec: string | DimensionVector): DimensionVector | null {
  if (Array.isArray(spec)) {
    return spec.length === 7 && spec.every((n) => typeof n === "number" && Number.isFinite(n))
      ? ([...spec] as DimensionVector)
      : null;
  }
  const trimmed = spec.trim();
  if (!trimmed) return null;
  const direct = lookupAtomicUnit(trimmed);
  if (direct) return direct;

  // Tokenize compound unit expression with *, /, ^, (, )
  const tokens: string[] = [];
  let i = 0;
  while (i < trimmed.length) {
    const ch = trimmed[i]!;
    if (ch === " " || ch === "\t") {
      i++;
      continue;
    }
    if (ch === "*" || ch === "/" || ch === "^" || ch === "(" || ch === ")") {
      tokens.push(ch);
      i++;
      continue;
    }
    if (ch === "·") {
      tokens.push("*");
      i++;
      continue;
    }
    const start = i;
    while (i < trimmed.length && !/[\s*/^()·]/.test(trimmed[i]!)) {
      i++;
    }
    tokens.push(trimmed.slice(start, i));
  }

  let pos = 0;
  const parseMulDiv = (): DimensionVector | null => {
    let left = parsePow();
    if (!left) return null;
    while (pos < tokens.length && (tokens[pos] === "*" || tokens[pos] === "/")) {
      const op = tokens[pos++]!;
      const right = parsePow();
      if (!right) return null;
      left = op === "*" ? addDim(left, right) : subDim(left, right);
    }
    return left;
  };

  const parsePow = (): DimensionVector | null => {
    const base = parseAtom();
    if (!base) return null;
    if (pos < tokens.length && tokens[pos] === "^") {
      pos++;
      const expTok = tokens[pos++];
      if (!expTok) return null;
      const exp = Number(expTok);
      if (!Number.isFinite(exp)) return null;
      return scaleDim(base, exp);
    }
    return base;
  };

  const parseAtom = (): DimensionVector | null => {
    const tok = tokens[pos];
    if (!tok) return null;
    if (tok === "(") {
      pos++;
      const inner = parseMulDiv();
      if (tokens[pos] !== ")") return null;
      pos++;
      return inner;
    }
    pos++;
    if (tok === "1") return [...DIMENSION_DIMENSIONLESS] as DimensionVector;
    // Handle trailing exponent like m2 or s2 if someone writes m/s2
    const mPow = /^([A-Za-z]+)(-?\d+)$/.exec(tok);
    if (mPow && !lookupAtomicUnit(tok)) {
      const u = lookupAtomicUnit(mPow[1]!);
      if (u) return scaleDim(u, Number(mPow[2]!));
    }
    return lookupAtomicUnit(tok);
  };

  const parsed = parseMulDiv();
  return pos === tokens.length ? parsed : null;
}

/**
 * Extracts unit annotations from AMPL comments (`# unit: MW`, `# [m/s]`, `/* unit: N *\/`)
 * aligned to declaration line numbers.
 */
function extractCommentUnitMap(model: AmplModel, sourceText?: string): Map<string, string> {
  const result = new Map<string, string>();
  if (!sourceText) return result;

  const lines = sourceText.split(/\r?\n/);
  const parseUnitFromComment = (text: string): string | null => {
    const m1 = /(?:unit|units)\s*[:=]\s*([A-Za-z0-9_/*^().-]+(?:\s*[*/^]\s*[A-Za-z0-9_/*^().-]+)*)/i.exec(text);
    if (m1?.[1]) return m1[1].trim();
    const m2 = /\[\s*([A-Za-z0-9_/*^().-]+(?:\s*[*/^]\s*[A-Za-z0-9_/*^().-]+)*)\s*\]/.exec(text);
    if (m2?.[1]) return m2[1].trim();
    return null;
  };

  const extractLineComment = (line: string): string | null => {
    const hashIdx = line.indexOf("#");
    const blockMatch = /\/\*(.*?)\*\//.exec(line);
    if (hashIdx >= 0) return line.slice(hashIdx + 1);
    if (blockMatch?.[1]) return blockMatch[1];
    return null;
  };

  const scanDecls = (decls: Iterable<[string, { range?: SourceRange | undefined }]>) => {
    for (const [name, decl] of decls) {
      const lineNum = decl.range?.end.line ?? decl.range?.start.line;
      if (!lineNum || lineNum < 1 || lineNum > lines.length) continue;

      const startLine = decl.range?.start.line ?? lineNum;
      for (let ln = startLine; ln <= lineNum; ln++) {
        const cText = extractLineComment(lines[ln - 1] ?? "");
        if (cText) {
          const u = parseUnitFromComment(cText);
          if (u) {
            result.set(name, u);
            break;
          }
        }
      }
      if (!result.has(name) && startLine > 1) {
        const prevLine = (lines[startLine - 2] ?? "").trim();
        if (prevLine.startsWith("#") || prevLine.startsWith("/*")) {
          const u = parseUnitFromComment(prevLine);
          if (u) result.set(name, u);
        }
      }
    }
  };

  scanDecls(model.vars.entries());
  scanDecls(model.params.entries());
  return result;
}

/**
 * Verifies ISO 80000 dimensional homogeneity of an AMPL model using `DimensionalTheoryOracle`.
 */
export function verifyAmplDimensions(
  model: AmplModel,
  problem?: InstantiatedProblem | undefined,
  options: DimensionalVerifierOptions = {},
): DimensionalVerificationReport {
  const oracle = new DimensionalTheoryOracle();
  const strictLiteralBounds = options.strictLiteralBounds ?? false;
  let nextLitId = 1;

  const DIMLESS_NODE = "__AMPL_DIMLESS__";
  oracle.assertLiteral({
    id: nextLitId++,
    predicate: "dimension",
    args: [DIMLESS_NODE, DIMENSION_DIMENSIONLESS],
  });

  // 1. Gather raw unit specifications from comments, `let x.unit := ...`, customSuffixes, and options.units
  const rawUnits = new Map<string, string | DimensionVector>();

  const commentUnits = extractCommentUnitMap(model, options.sourceText);
  for (const [k, u] of commentUnits.entries()) {
    rawUnits.set(k, u);
  }

  if (model.statements) {
    for (const stmt of model.statements) {
      if (stmt.kind === "let_cmd" && stmt.target.kind === "suffix") {
        const sfx = stmt.target.suffix.toLowerCase();
        if (sfx === "unit" || sfx === "units") {
          const targetName =
            stmt.target.target.kind === "identifier"
              ? stmt.target.target.name
              : stmt.target.target.kind === "subscript"
                ? stmt.target.target.name
                : null;
          const unitVal =
            stmt.value.kind === "string" ? stmt.value.value : stmt.value.kind === "identifier" ? stmt.value.name : null;
          if (targetName && unitVal) {
            rawUnits.set(targetName, unitVal);
          }
        }
      }
    }
  }

  if (problem) {
    for (const v of problem.variables) {
      const sfxUnit = v.customSuffixes?.get("unit") ?? v.customSuffixes?.get("units");
      if (typeof sfxUnit === "string") {
        rawUnits.set(v.baseName, sfxUnit);
        rawUnits.set(v.name, sfxUnit);
      }
    }
  }

  if (options.units) {
    for (const [k, u] of Object.entries(options.units)) {
      rawUnits.set(k, u);
    }
  }

  // 2. Register resolved dimensions into DimensionalTheoryOracle
  const unitsResolved: DimensionalVerificationReport["unitsResolved"] = {};
  const unknownUnits: DimensionalVerificationReport["unknownUnits"] = [];
  const diagnostics: DiagnosticItem[] = [];

  for (const [sym, spec] of rawUnits.entries()) {
    const vec = parseAmplUnitSpec(spec);
    if (!vec) {
      const declRange = model.vars.get(sym)?.range ?? model.params.get(sym)?.range;
      unknownUnits.push({ symbol: sym, rawUnit: String(spec), range: declRange });
      diagnostics.push({
        code: AmplErrorCode.DIMENSIONAL_MISMATCH.code,
        rule: AmplErrorCode.DIMENSIONAL_MISMATCH.rule,
        severity: AmplErrorCode.DIMENSIONAL_MISMATCH.severity,
        message: AmplErrorCode.DIMENSIONAL_MISMATCH.message(sym, `unrecognized unit specification '${String(spec)}'`),
        range: declRange,
      });
      continue;
    }

    unitsResolved[sym] = {
      unit: typeof spec === "string" ? spec : undefined,
      vector: vec,
      formatted: formatDimension(vec),
    };

    oracle.assertLiteral({
      id: nextLitId++,
      predicate: "dimension",
      args: [sym, vec],
    });
  }

  let synthCounter = 0;
  let checksPerformed = 0;
  const freshNode = (): string => `_dim_expr_${++synthCounter}`;

  type ExprDimTag =
    { kind: "poly_zero" } | { kind: "literal_nonzero"; node: string } | { kind: "dim"; node: string; hasUnit: boolean };

  const resolveSymbolNode = (name: string): string | null => {
    if (oracle.getDimension(name)) return name;
    const base = name.includes("[") ? name.slice(0, name.indexOf("[")) : name;
    if (oracle.getDimension(base)) return base;
    return null;
  };

  const checkPairEquality = (
    leftTag: ExprDimTag | null,
    rightTag: ExprDimTag | null,
    contextName: string,
    opLabel: string,
    range: SourceRange | undefined,
    isRelation: boolean,
  ): ExprDimTag | null => {
    if (!leftTag || !rightTag) return leftTag ?? rightTag;
    if (leftTag.kind === "poly_zero") return rightTag;
    if (rightTag.kind === "poly_zero") return leftTag;

    // For relational operators (e.g. `v <= 100`), do not reject bare numeric upper/lower bounds unless strictLiteralBounds
    if (isRelation && !strictLiteralBounds) {
      if (leftTag.kind === "literal_nonzero" || rightTag.kind === "literal_nonzero") {
        return leftTag.kind === "dim" ? leftTag : rightTag;
      }
    }

    const leftNode = leftTag.node;
    const rightNode = rightTag.node;
    const dimL = oracle.getDimension(leftNode);
    const dimR = oracle.getDimension(rightNode);
    if (!dimL || !dimR) return leftTag.kind === "dim" ? leftTag : rightTag;

    checksPerformed++;
    oracle.pushLevel();
    oracle.assertLiteral({
      id: nextLitId++,
      predicate: "equal",
      args: [leftNode, rightNode],
    });
    const sat = oracle.checkSat();
    if (!sat.isSat) {
      const detail =
        sat.conflict?.explanation ??
        `incompatible dimensions in '${opLabel}': ${formatDimension(dimL)} vs ${formatDimension(dimR)}`;
      diagnostics.push({
        code: AmplErrorCode.DIMENSIONAL_MISMATCH.code,
        rule: AmplErrorCode.DIMENSIONAL_MISMATCH.rule,
        severity: AmplErrorCode.DIMENSIONAL_MISMATCH.severity,
        message: AmplErrorCode.DIMENSIONAL_MISMATCH.message(contextName, detail),
        range,
      });
      oracle.popLevel();
      return null;
    }
    oracle.popLevel();
    return leftTag.kind === "dim" ? leftTag : rightTag;
  };

  const inferExpr = (expr: AmplExpr, contextName: string, fallbackRange?: SourceRange): ExprDimTag | null => {
    const r = expr.range ?? fallbackRange;
    switch (expr.kind) {
      case "number": {
        if (expr.value === 0) return { kind: "poly_zero" };
        return { kind: "literal_nonzero", node: DIMLESS_NODE };
      }
      case "identifier": {
        const node = resolveSymbolNode(expr.name);
        return node ? { kind: "dim", node, hasUnit: true } : null;
      }
      case "subscript": {
        const idx = expr.indices
          .map((ix) =>
            ix.kind === "number"
              ? ix.value
              : ix.kind === "identifier"
                ? ix.name
                : ix.kind === "string"
                  ? ix.value
                  : "?",
          )
          .join(",");
        const full = `${expr.name}[${idx}]`;
        const node = resolveSymbolNode(full);
        return node ? { kind: "dim", node, hasUnit: true } : null;
      }
      case "unary":
        return inferExpr(expr.expr, contextName, r);

      case "binary": {
        const l = inferExpr(expr.left, contextName, r);
        const cr = inferExpr(expr.right, contextName, r);

        if (expr.op === "+" || expr.op === "-") {
          return checkPairEquality(l, cr, contextName, expr.op, r, false);
        }

        if (expr.op === "*") {
          if (!l || !cr) return null;
          if (l.kind === "poly_zero" || cr.kind === "poly_zero") return { kind: "poly_zero" };
          if (l.kind === "literal_nonzero") return cr;
          if (cr.kind === "literal_nonzero") return l;
          const outNode = freshNode();
          oracle.assertLiteral({
            id: nextLitId++,
            predicate: "dimensionMult",
            args: [outNode, l.node, cr.node],
          });
          return oracle.getDimension(outNode) ? { kind: "dim", node: outNode, hasUnit: true } : null;
        }

        if (expr.op === "/") {
          if (!l || !cr) return null;
          if (cr.kind === "poly_zero") return null;
          if (l.kind === "poly_zero") return { kind: "poly_zero" };
          if (cr.kind === "literal_nonzero") return l;
          const lNode = l.kind === "literal_nonzero" ? DIMLESS_NODE : l.node;
          const outNode = freshNode();
          oracle.assertLiteral({
            id: nextLitId++,
            predicate: "dimensionDiv",
            args: [outNode, lNode, cr.node],
          });
          return oracle.getDimension(outNode) ? { kind: "dim", node: outNode, hasUnit: true } : null;
        }

        if (expr.op === "^" || expr.op === "**") {
          if (!l) return null;
          if (l.kind === "poly_zero" || l.kind === "literal_nonzero") return l;
          if (expr.right.kind === "number" && Number.isFinite(expr.right.value)) {
            const baseDim = oracle.getDimension(l.node);
            if (!baseDim) return null;
            const outNode = freshNode();
            oracle.assertLiteral({
              id: nextLitId++,
              predicate: "dimension",
              args: [outNode, scaleDim(baseDim, expr.right.value)],
            });
            return { kind: "dim", node: outNode, hasUnit: true };
          }
          return null;
        }
        return null;
      }

      case "call": {
        const fn = expr.fn.toLowerCase();
        const arg0 = expr.args[0];
        if (!arg0) return null;
        const aTag = inferExpr(arg0, contextName, r);
        if (!aTag) return null;

        if (fn === "abs" || fn === "min" || fn === "max") {
          if (expr.args.length === 1) return aTag;
          let acc: ExprDimTag | null = aTag;
          for (let i = 1; i < expr.args.length; i++) {
            const nextTag = inferExpr(expr.args[i]!, contextName, r);
            acc = checkPairEquality(acc, nextTag, contextName, fn, r, false);
          }
          return acc;
        }
        if (fn === "sqr") {
          if (aTag.kind !== "dim") return aTag;
          const outNode = freshNode();
          oracle.assertLiteral({
            id: nextLitId++,
            predicate: "dimensionMult",
            args: [outNode, aTag.node, aTag.node],
          });
          return { kind: "dim", node: outNode, hasUnit: true };
        }
        if (fn === "sqrt") {
          if (aTag.kind !== "dim") return aTag;
          const d = oracle.getDimension(aTag.node);
          if (!d) return null;
          const outNode = freshNode();
          oracle.assertLiteral({
            id: nextLitId++,
            predicate: "dimension",
            args: [outNode, scaleDim(d, 0.5)],
          });
          return { kind: "dim", node: outNode, hasUnit: true };
        }
        if (fn === "sin" || fn === "cos" || fn === "tan" || fn === "exp" || fn === "log" || fn === "ln") {
          if (aTag.kind === "dim") {
            const d = oracle.getDimension(aTag.node);
            if (d && !areDimensionsEqual(d, DIMENSION_DIMENSIONLESS)) {
              checksPerformed++;
              diagnostics.push({
                code: AmplErrorCode.DIMENSIONAL_MISMATCH.code,
                rule: AmplErrorCode.DIMENSIONAL_MISMATCH.rule,
                severity: AmplErrorCode.DIMENSIONAL_MISMATCH.severity,
                message: AmplErrorCode.DIMENSIONAL_MISMATCH.message(
                  contextName,
                  `transcendental function '${fn}(...)' requires dimensionless argument, got ${formatDimension(d)}`,
                ),
                range: r,
              });
            }
          }
          return { kind: "literal_nonzero", node: DIMLESS_NODE };
        }
        return null;
      }

      case "reduction": {
        if (expr.reduction === "sum" || expr.reduction === "min" || expr.reduction === "max") {
          return inferExpr(expr.expr, contextName, r);
        }
        return null;
      }

      default:
        return null;
    }
  };

  // 3. Check all objectives
  for (const [objName, objDecl] of model.objectives.entries()) {
    inferExpr(objDecl.expr, objName, objDecl.range ?? objDecl.nameRange);
  }

  // 4. Check all constraints (`subject to` / `s.t.`)
  for (const [conName, conDecl] of model.constraints.entries()) {
    const cRange = conDecl.range ?? conDecl.nameRange;
    const lhsTag = inferExpr(conDecl.lhs, conName, cRange);
    const rhsTag = inferExpr(conDecl.rhs, conName, cRange);
    checkPairEquality(lhsTag, rhsTag, conName, conDecl.operator, cRange, true);
    if (conDecl.rhsUpper) {
      const upperTag = inferExpr(conDecl.rhsUpper, conName, cRange);
      checkPairEquality(lhsTag, upperTag, conName, "<=", cRange, true);
    }
  }

  return {
    verified: diagnostics.length === 0,
    unitsResolved,
    unknownUnits,
    diagnostics,
    checksPerformed,
  };
}
