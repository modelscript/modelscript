// SPDX-License-Identifier: AGPL-3.0-or-later

import { Rational, type QueryDB, type SymbolEntry } from "@modelscript/runtime";
import { extractSysML2Constraints, type ExtractedConstraint } from "../constraint-extractor.js";
import {
  collectCstLeaves,
  findCstDescendants,
  findFirstDescendant,
  findMatchingBraceLeaf,
  isDottedIdentText,
  isSysmlIdentLeaf,
  isUnsignedNumberText,
  parseSysmlSource,
  stripLeadingChars,
  tokenizeSysmlExpressionCst,
  trimTrailingSemicolon,
  type SysmlCstNode,
} from "../cst-utils.js";
import {
  addDimensions,
  areDimensionsEqual,
  computeExactUnitScale,
  formatDimension,
  isDimensionless,
  subtractDimensions,
  type DimensionVector,
} from "../dimensions.js";
import {
  formatSysML2Expr,
  parseKermlExpression,
  parseSysML2Expression,
  type SysML2ExprAst,
  type SysML2NamedArg,
} from "../evaluator.js";
import { fromNumberLiteralText, toRational } from "../exact-value.js";
import type { PropagatedDomain } from "../interval-propagator.js";
import {
  extractBodyResultExpressionText,
  extractFeatureValueExpressionText,
  SysML2ModelEvaluator,
} from "../model-evaluator.js";

export interface SmtFunctionDef {
  name: string;
  params: { name: string; type?: string | undefined }[];
  returnType?: string | undefined;
  body: string;
}

export interface SmtLibExportOptions {
  logic?: "QF_LRA" | "QF_NRA" | "QF_IDL" | "ALL" | undefined;
  scopeFilter?: string | undefined;
  produceModels?: boolean | undefined;
  functions?: SmtFunctionDef[] | undefined;
  minimize?: string[] | undefined;
  maximize?: string[] | undefined;
}

function hasNonlinearOp(expr: string): boolean {
  return expr.includes("*") || expr.includes("^") || expr.includes("/");
}

function trimReturnExpr(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  let s = raw.trim();
  if (s.startsWith("return") && (s.length === 6 || s[6] === " " || s[6] === "\t" || s[6] === "\n")) {
    s = s.slice(6).trim();
  }
  return trimTrailingSemicolon(s);
}

const SMT_BINARY_OP_MAP: Record<string, string> = {
  "==": "=",
  "!=": "distinct",
  implies: "=>",
};

function isSmtPrefixSexpr(trimmed: string): boolean {
  if (!trimmed.startsWith("(") || !trimmed.endsWith(")")) return false;
  const toks = tokenizeSysmlExpressionCst(trimmed);
  if (toks[0]?.text !== "(" || toks.length < 3) return false;
  const head = toks[1]!;
  if (head.type === "op") {
    if ((head.text === "-" || head.text === "+") && toks[3]?.text === ")") {
      return false;
    }
    return true;
  }
  if (head.type === "ident") {
    const third = toks[2];
    return Boolean(third && (third.type === "ident" || third.type === "number" || third.text === "("));
  }
  return false;
}

function evalAstToSmt(node: SysML2ExprAst): string {
  switch (node.kind) {
    case "NumberLiteral":
      return Number.isInteger(node.value) ? `${node.value}.0` : String(node.value);
    case "BooleanLiteral":
      return node.value ? "true" : "false";
    case "StringLiteral":
      return JSON.stringify(node.value);
    case "Identifier":
      return node.name.replaceAll(".", "_");
    case "UnaryExpr": {
      const arg = evalAstToSmt(node.operand);
      if (node.op === "+") return arg;
      return `(${node.op} ${arg})`;
    }
    case "BinaryExpr": {
      const l = evalAstToSmt(node.left);
      const r = evalAstToSmt(node.right);
      if (node.op === "^") {
        if (node.right.kind === "NumberLiteral" && node.right.value === 2) {
          return `(* ${l} ${l})`;
        }
        return `(^ ${l} ${r})`;
      }
      const smtOp = SMT_BINARY_OP_MAP[node.op] ?? node.op;
      return `(${smtOp} ${l} ${r})`;
    }
    case "ConditionalExpr":
      return `(ite ${evalAstToSmt(node.condition)} ${evalAstToSmt(node.thenExpr)} ${evalAstToSmt(node.elseExpr)})`;
    case "CallExpr": {
      const args = node.args.map(evalAstToSmt);
      return args.length > 0
        ? `(${node.callee.replaceAll(".", "_")} ${args.join(" ")})`
        : node.callee.replaceAll(".", "_");
    }
    case "QuantityExpr":
      return evalAstToSmt(node.expr);
    default:
      return formatSysML2Expr(node);
  }
}

/**
 * Converts a CST expression node into an SMT-LIB2 prefix S-expression string.
 */
function cstToSmt(node: SysmlCstNode | null | undefined): string | null {
  if (!node) return null;
  // Unwrap wrapper nodes
  while (
    node.type === "OwnedExpression" ||
    node.type === "SequenceExpression" ||
    node.type === "ResultExpressionMember" ||
    node.type === "_Expression" ||
    node.type === "_BaseExpression"
  ) {
    const inner: SysmlCstNode | null | undefined =
      node.childForFieldName?.("ownedRelatedElement") ||
      ((node.childCount ?? 0) > 0 ? (node.child ? node.child(0) : node.children?.[0]) : null);
    if (inner && inner !== node) {
      node = inner;
    } else {
      break;
    }
  }

  const count = node.childCount ?? 0;

  // Parenthesized: ( expr )
  if (count >= 3) {
    const first = node.child ? node.child(0) : node.children?.[0];
    const last = node.child ? node.child(count - 1) : node.children?.[count - 1];
    if (first?.text === "(" && last?.text === ")") {
      const inner = node.child ? node.child(1) : node.children?.[1];
      return cstToSmt(inner);
    }
  }

  // Binary expression
  if (count >= 3) {
    const op = node.child ? node.child(1)?.text : node.children?.[1]?.text;
    const left = cstToSmt(node.child ? node.child(0) : node.children?.[0]);
    const right = cstToSmt(node.child ? node.child(2) : node.children?.[2]);
    if (left !== null && right !== null && op) {
      if (op === "^" || op === "**") {
        if (right === "2" || right === "2.0") return `(* ${left} ${left})`;
      }
      return `(${op} ${left} ${right})`;
    }
  }

  // Unary expression
  if (count === 2) {
    const op = node.child ? node.child(0)?.text : node.children?.[0]?.text;
    const operand = cstToSmt(node.child ? node.child(1) : node.children?.[1]);
    if (op === "-" && operand !== null) return `(- ${operand})`;
    if (op === "+" && operand !== null) return operand;
  }

  // Number literal
  const nodeTrimmed = node.text.trim();
  if (isUnsignedNumberText(nodeTrimmed)) {
    const v = parseFloat(nodeTrimmed);
    return Number.isInteger(v) ? `${v}.0` : String(v);
  }

  // Identifier
  if (isDottedIdentText(nodeTrimmed)) {
    return nodeTrimmed.replaceAll(".", "_");
  }

  return null;
}

export function infixArithmeticToSmt(expr: string): string {
  const trimmed = expr.trim();
  if (!trimmed) return "0.0";
  // If already in prefix SMT form e.g. "(* x x)", return directly
  if (isSmtPrefixSexpr(trimmed)) {
    return trimmed;
  }
  // Fast path for single identifier or number
  if (isDottedIdentText(trimmed)) {
    return trimmed.replaceAll(".", "_");
  }
  const num = parseFloat(trimmed);
  if (!isNaN(num) && String(num) === trimmed) {
    return Number.isInteger(num) ? `${num}.0` : String(num);
  }

  // Fast-path: Native WASM GLR parser
  try {
    const root = parseSysmlSource(`calc def __E { return ${trimmed}; }`);
    if (root && !root.hasError) {
      const retNode =
        findFirstDescendant(root, "ReturnStatement") || findFirstDescendant(root, "ResultExpressionMember");
      if (retNode) {
        const exprChild =
          (retNode.childCount ?? 0) > 1
            ? retNode.child
              ? retNode.child(1)
              : retNode.children?.[1]
            : retNode.child
              ? retNode.child(0)
              : retNode.children?.[0];
        const smt = cstToSmt(exprChild);
        if (smt) return smt;
      }
    }
  } catch {
    // Fallback to evaluator expression AST
  }

  try {
    return evalAstToSmt(parseSysML2Expression(trimmed));
  } catch {
    return trimmed.replaceAll(".", "_");
  }
}

export function extractVariablesFromArithmetic(expr: string): string[] {
  try {
    const root = parseSysmlSource(`calc def __E { return ${expr.trim()}; }`);
    if (root && !root.hasError) {
      const vars: string[] = [];
      const idents = findCstDescendants(root, "Identification") || [];
      for (const idNode of idents) {
        if (idNode.text && idNode.text !== "__E") vars.push(idNode.text.replaceAll(".", "_"));
      }
      if (vars.length > 0) return vars;
    }
  } catch {
    // Fallback to CST expression token stream
  }

  const tokens = tokenizeSysmlExpressionCst(expr);
  const vars: string[] = [];
  for (const t of tokens) {
    if (t.type === "ident" && t.text !== "true" && t.text !== "false") {
      vars.push(t.text.replaceAll(".", "_"));
    }
  }
  return vars;
}

/**
 * Converts an infix comparison expression to prefix SMT-LIB2 syntax.
 * e.g. "x - y <= 5.0" -> "(<= (- x y) 5.0)"
 * e.g. "speed <= 100" -> "(<= speed 100.0)"
 * e.g. "x * y + z <= 10.0" -> "(<= (+ (* x y) z) 10.0)"
 */
export function expressionToSmtLib(c: ExtractedConstraint): string {
  const rhsNum = typeof c.rhs === "number" ? c.rhs : parseFloat(String(c.rhs));
  const rhsStr = Number.isFinite(rhsNum)
    ? Number.isInteger(rhsNum)
      ? `${rhsNum}.0`
      : rhsNum.toString()
    : infixArithmeticToSmt(String(c.rhs));

  const lhsSmt = infixArithmeticToSmt(c.lhs);

  const opMap: Record<string, string> = {
    "<=": "<=",
    "<": "<",
    ">=": ">=",
    ">": ">",
    "==": "=",
    "!=": "distinct",
  };

  const smtOp = opMap[c.operator] || "=";
  return `(${smtOp} ${lhsSmt} ${rhsStr})`;
}

/**
 * Extracts SysML v2 calc def and action def user functions into SMT-LIB define-fun statements.
 */
function extractUserFunctionsFromDb(db: QueryDB): SmtFunctionDef[] {
  const funcs: SmtFunctionDef[] = [];
  const entries = db.allEntries();
  const dbWithCst = db as { cstNode?(id: number): SysmlCstNode | null | undefined };

  for (const e of entries) {
    if (e.ruleName === "CalculationDefinition" || e.ruleName === "ActionDefinition") {
      let extracted: SmtFunctionDef | null = null;

      // 1. Direct CST inspection if QueryDB provides cstNode
      if (typeof dbWithCst.cstNode === "function") {
        try {
          const cst = dbWithCst.cstNode(e.id);
          if (cst) {
            const nameNode = findFirstDescendant(cst, "Name") || findFirstDescendant(cst, "ID");
            const name = nameNode?.text?.trim();
            if (name) {
              const params: { name: string; type?: string | undefined }[] = [];
              const paramNodes = [...findCstDescendants(cst, "Parameter"), ...findCstDescendants(cst, "InUsage")];
              for (const pn of paramNodes) {
                const pName = (findFirstDescendant(pn, "Name") || findFirstDescendant(pn, "ID"))?.text?.trim();
                const pType = stripLeadingChars(findFirstDescendant(pn, "FeatureTyping")?.text, ": \t\r\n");
                if (pName) {
                  params.push({ name: pName, type: pType || "Real" });
                }
              }

              const retNode = findFirstDescendant(cst, "ReturnFeature") || findFirstDescendant(cst, "FeatureTyping");
              const returnType = stripLeadingChars(retNode?.text, ": \t\r\n") || "Real";

              const returnExpr =
                findFirstDescendant(cst, "ResultExpressionMember") ||
                findFirstDescendant(cst, "ReturnStatement") ||
                findFirstDescendant(cst, "OwnedExpression");
              const bodyText = trimReturnExpr(returnExpr?.text);

              if (bodyText) {
                extracted = {
                  name,
                  params,
                  returnType: returnType === "Real" || returnType === "Integer" ? "Real" : returnType,
                  body: infixArithmeticToSmt(bodyText),
                };
              }
            }
          }
        } catch {
          // CST inspection fallback
        }
      }

      if (extracted) {
        funcs.push(extracted);
        continue;
      }

      // 2. Textual fallback via WASM CST leaves for mock QueryDB
      const text = db.cstText(e.startOffset, e.endOffset, e);
      if (!text) continue;

      const leaves = collectCstLeaves(parseSysmlSource(text));
      for (let i = 0; i + 4 < leaves.length; i++) {
        const kw = leaves[i]!.text;
        if ((kw !== "calc" && kw !== "action") || leaves[i + 1]!.text !== "def") continue;
        const name = leaves[i + 2]!.text;
        if (!isSysmlIdentLeaf(name) || leaves[i + 3]!.text !== "(") continue;

        let closeParen = i + 4;
        let parenDepth = 1;
        while (closeParen < leaves.length && parenDepth > 0) {
          if (leaves[closeParen]!.text === "(") parenDepth++;
          else if (leaves[closeParen]!.text === ")") parenDepth--;
          if (parenDepth === 0) break;
          closeParen++;
        }
        if (parenDepth !== 0) continue;

        const params: { name: string; type?: string | undefined }[] = [];
        let pIdx = i + 4;
        while (pIdx < closeParen) {
          let pEnd = pIdx;
          while (pEnd < closeParen && leaves[pEnd]!.text !== ",") pEnd++;
          for (let k = pIdx; k < pEnd; k++) {
            const pName = leaves[k]!.text;
            if (isSysmlIdentLeaf(pName) && pName !== "in" && pName !== "attribute" && pName !== "item") {
              const pType =
                leaves[k + 1]?.text === ":" && k + 2 < pEnd && isSysmlIdentLeaf(leaves[k + 2]?.text)
                  ? leaves[k + 2]!.text
                  : "Real";
              params.push({ name: pName, type: pType });
              break;
            }
          }
          pIdx = pEnd + 1;
        }

        let afterParen = closeParen + 1;
        let returnType = "Real";
        if (leaves[afterParen]?.text === ":" && isSysmlIdentLeaf(leaves[afterParen + 1]?.text)) {
          returnType = leaves[afterParen + 1]!.text;
          afterParen += 2;
        }
        if (leaves[afterParen]?.text !== "{") continue;

        const closeBrace = findMatchingBraceLeaf(leaves, afterParen);
        let bodyStartIdx = afterParen + 1;
        const retIdx = leaves.slice(afterParen + 1, closeBrace).findIndex((lf) => lf.text === "return");
        if (retIdx !== -1) {
          bodyStartIdx = afterParen + 1 + retIdx + 1;
        }
        let bodyEndIdx = bodyStartIdx;
        while (bodyEndIdx < closeBrace && leaves[bodyEndIdx]!.text !== ";") {
          bodyEndIdx++;
        }
        const bodyExpr =
          bodyEndIdx > bodyStartIdx
            ? text.slice(leaves[bodyStartIdx]!.start, leaves[bodyEndIdx - 1]!.end).trim()
            : "0.0";

        funcs.push({
          name,
          params,
          returnType: returnType === "Real" || returnType === "Integer" ? "Real" : returnType,
          body: infixArithmeticToSmt(bodyExpr),
        });
        break;
      }
    }
  }

  return funcs;
}

/**
 * Exports SysML v2 extracted constraints into standard SMT-LIB v2 text.
 */
export function exportToSmtLib(db: QueryDB, options: SmtLibExportOptions = {}): string {
  const constraints = extractSysML2Constraints(db, options.scopeFilter);

  // Auto-detect nonlinear arithmetic
  let hasNonlinear = false;
  for (const c of constraints) {
    if (hasNonlinearOp(c.lhs) || (typeof c.rhs === "string" && hasNonlinearOp(c.rhs))) {
      hasNonlinear = true;
      break;
    }
  }
  if (!hasNonlinear && options.minimize?.some((e) => hasNonlinearOp(e))) hasNonlinear = true;
  if (!hasNonlinear && options.maximize?.some((e) => hasNonlinearOp(e))) hasNonlinear = true;
  if (!hasNonlinear && options.functions?.some((f) => hasNonlinearOp(f.body))) hasNonlinear = true;

  const logic = options.logic || (hasNonlinear ? "QF_NRA" : "QF_LRA");

  const lines: string[] = [];
  lines.push(`; SMT-LIB v2 generated by ModelScript Formal Verification Bridge`);
  lines.push(`; Scope: ${options.scopeFilter || "global"}`);
  lines.push(`(set-logic ${logic})`);
  lines.push(`(set-option :produce-models ${options.produceModels ?? true})`);
  lines.push("");

  // Collect and emit user functions (define-fun)
  const funcs: SmtFunctionDef[] = [...(options.functions ?? []), ...extractUserFunctionsFromDb(db)];
  const functionNames = new Set(funcs.map((f) => f.name));

  if (funcs.length > 0) {
    lines.push("; Function Definitions (calc def / action def)");
    for (const f of funcs) {
      const paramList = f.params.map((p) => `(${p.name} ${p.type ?? "Real"})`).join(" ");
      const retType = f.returnType ?? "Real";
      const bodySmt = infixArithmeticToSmt(f.body);
      lines.push(`(define-fun ${f.name} (${paramList}) ${retType} ${bodySmt})`);
    }
    lines.push("");
  }

  // Collect all unique variables
  const variables = new Set<string>();
  for (const c of constraints) {
    for (const v of extractVariablesFromArithmetic(c.lhs)) {
      if (!functionNames.has(v)) variables.add(v);
    }
    if (typeof c.rhs === "string") {
      for (const v of extractVariablesFromArithmetic(c.rhs)) {
        if (!functionNames.has(v)) variables.add(v);
      }
    }
  }

  // Declare constants with inferred sorts (Bool, Int, Natural, Positive, Enum, Real)
  const sortedVars = Array.from(variables).sort();
  const enumDecls = new Map<string, string[]>();
  const varSorts = new Map<string, InferredSmtSort>();
  for (const v of sortedVars) {
    const inferred = inferSymbolSmtSort(db, v);
    varSorts.set(v, inferred);
    if (inferred.kind === "enum") {
      enumDecls.set(inferred.enumTypeName, inferred.literals);
    }
  }
  if (enumDecls.size > 0) {
    lines.push("; Enumeration Datatypes");
    for (const [enumName, lits] of enumDecls) {
      const safeName = sanitizeSmtSym(enumName);
      const constructors = lits.map((l) => `(${sanitizeSmtSym(`${enumName}_${l}`)})`).join(" ");
      lines.push(`(declare-datatypes ((${safeName} 0)) ((${constructors})))`);
    }
    lines.push("");
  }

  lines.push("; Variable Declarations");
  for (const v of sortedVars) {
    const sort = varSorts.get(v)!;
    const smtSort =
      sort.kind === "bool"
        ? "Bool"
        : sort.kind === "int"
          ? "Int"
          : sort.kind === "enum"
            ? sanitizeSmtSym(sort.enumTypeName)
            : "Real";
    lines.push(`(declare-const ${v} ${smtSort})`);
    if (sort.kind === "int" && sort.lowerBound !== undefined) {
      lines.push(`(assert (>= ${v} ${sort.lowerBound}))`);
    }
  }
  lines.push("");

  // Assert constraints
  lines.push("; Assertions");
  for (const c of constraints) {
    const smtExpr = expressionToSmtLib(c);
    const comment = c.requirementName ? ` ; from requirement ${c.requirementName}` : "";
    lines.push(`(assert ${smtExpr})${comment}`);
  }
  lines.push("");

  // Optimization Objectives (minimize / maximize)
  if (options.minimize && options.minimize.length > 0) {
    lines.push("; Optimization Objectives");
    for (const minExpr of options.minimize) {
      lines.push(`(minimize ${infixArithmeticToSmt(minExpr)})`);
    }
    lines.push("");
  }
  if (options.maximize && options.maximize.length > 0) {
    if (!options.minimize || options.minimize.length === 0) lines.push("; Optimization Objectives");
    for (const maxExpr of options.maximize) {
      lines.push(`(maximize ${infixArithmeticToSmt(maxExpr)})`);
    }
    lines.push("");
  }

  // Check satisfiability
  lines.push("(check-sat)");
  if (options.produceModels ?? true) {
    lines.push("(get-model)");
  }

  return lines.join("\n");
}

export type InferredSmtSort =
  | { kind: "bool" }
  | { kind: "int"; lowerBound?: number | undefined }
  | { kind: "real" }
  | { kind: "enum"; enumTypeName: string; literals: string[] };

export interface SmtFreeVarInfo {
  display: string;
  smtSym: string;
  sort: InferredSmtSort;
  unitDisplay?: string | undefined;
  unitScale?: Rational | undefined;
  writtenUnitDisplay?: string | undefined;
  writtenUnitScale?: Rational | undefined;
  unitDimension?: DimensionVector | undefined;
}

function makeSiUnitDisplay(dim: DimensionVector): string {
  const labels = ["m", "kg", "s", "A", "K", "mol", "cd"];
  const parts: string[] = [];
  for (let i = 0; i < 7; i++) {
    const exp = dim[i]!;
    if (exp === 0) continue;
    parts.push(exp === 1 ? labels[i]! : `${labels[i]}^${exp}`);
  }
  return parts.length > 0 ? parts.join("*") : "1";
}

export interface SmtTranslatedConstraint {
  ok: true;
  smtAssertion: string;
  vars: SmtFreeVarInfo[];
  enumValueMap: Map<string, string>;
  hasOverApproximatedVar: boolean;
  overApproximatedVarNames: Set<string>;
  requiresNonlinear: boolean;
  requiresInt: boolean;
  buildScript: (
    mode: "validity" | "satisfiability",
    timeoutMs?: number,
    propagatedBounds?: ReadonlyMap<string, PropagatedDomain>,
  ) => string;
}

export interface SmtTranslateError {
  ok: false;
  reason: string;
}

function sanitizeSmtSym(raw: string): string {
  return raw.replace(/[^A-Za-z0-9_]/g, "_");
}

/** Infers the SMT sort (`Bool`, `Int` + bounds, `Real`, `Enum`) of a declared symbol or variable name. */
export function inferSymbolSmtSort(db: QueryDB, varOrSym: string | SymbolEntry): InferredSmtSort {
  const evaluator = new SysML2ModelEvaluator(db);
  const sym =
    typeof varOrSym === "string"
      ? (evaluator.resolveQualified(varOrSym.replaceAll("_", "::")) ??
        db.byName(varOrSym.split(/[._:]/).pop() ?? varOrSym)[0])
      : varOrSym;
  if (!sym) return { kind: "real" };

  const chain = evaluator.collectTypeChain(sym);
  for (const t of chain) {
    const short = t.name.split("::").pop() ?? t.name;
    if (short === "Boolean") return { kind: "bool" };
    if (short === "Positive") return { kind: "int", lowerBound: 1 };
    if (short === "Natural") return { kind: "int", lowerBound: 0 };
    if (short === "Integer") return { kind: "int" };
    if (short === "Real" || short === "Rational" || short === "Number") return { kind: "real" };
    if (t.ruleName === "EnumerationDefinition") {
      const literals = db
        .childrenOf(t.id)
        .filter((c) => (c.ruleName === "EnumeratedValue" || c.ruleName === "EnumerationUsage") && c.name)
        .map((c) => c.name);
      if (literals.length > 0) {
        return { kind: "enum", enumTypeName: t.name, literals };
      }
    }
  }
  return { kind: "real" };
}

interface UnitTag {
  dimension: DimensionVector;
  scale: Rational;
  display: string;
}

interface TranslatedExpr {
  smt: string;
  sort: "Bool" | "Int" | "Real" | string;
  unit?: UnitTag | undefined;
}

function rationalToSmtReal(r: Rational): string {
  if (r.den === 1n) {
    return r.num < 0n ? `(- ${(-r.num).toString()}.0)` : `${r.num.toString()}.0`;
  }
  const n = r.num < 0n ? `(- ${(-r.num).toString()}.0)` : `${r.num.toString()}.0`;
  return `(/ ${n} ${r.den.toString()}.0)`;
}

function rationalToSmtInt(n: bigint): string {
  return n < 0n ? `(- ${(-n).toString()})` : n.toString();
}

/**
 * Translates a SysML v2 constraint expression into an SMT-LIB 2 assertion against `QueryDB`,
 * inlining bound feature values and non-recursive `calc def` bodies, propagating unit scales,
 * inferring Bool/Int/Real/Enum sorts, and tracking over-approximated defining expressions.
 */
export function translateConstraintToSmtLib(
  db: QueryDB,
  exprText: string,
  scope?: SymbolEntry | null,
): SmtTranslatedConstraint | SmtTranslateError {
  const evaluator = new SysML2ModelEvaluator(db);
  const ast = parseKermlExpression(exprText);

  const vars = new Map<string, SmtFreeVarInfo>();
  const enumDefs = new Map<string, string[]>();
  const enumValueMap = new Map<string, string>();
  const visitingFeatures = new Set<number>();
  let hasOverApproximatedVar = false;
  const overApproximatedVarNames = new Set<string>();
  let requiresNonlinear = false;
  let requiresInt = false;

  const ensureVar = (
    display: string,
    sym?: SymbolEntry | null,
    demandedSort?: "Bool" | "Int" | "Real",
  ): SmtFreeVarInfo => {
    const existing = vars.get(display);
    if (existing) {
      if (demandedSort === "Int" && existing.sort.kind === "real") {
        existing.sort = { kind: "int" };
        requiresInt = true;
      } else if (demandedSort === "Bool" && existing.sort.kind === "real") {
        existing.sort = { kind: "bool" };
      }
      return existing;
    }
    let sort = sym ? inferSymbolSmtSort(db, sym) : inferSymbolSmtSort(db, display);
    if (sort.kind === "real" && demandedSort === "Bool") sort = { kind: "bool" };
    if (sort.kind === "real" && demandedSort === "Int") sort = { kind: "int" };
    if (sort.kind === "int") requiresInt = true;
    if (sort.kind === "enum") {
      enumDefs.set(sort.enumTypeName, sort.literals);
      for (const lit of sort.literals) {
        enumValueMap.set(sanitizeSmtSym(`${sort.enumTypeName}_${lit}`), `${sort.enumTypeName}::${lit}`);
      }
    }
    const info: SmtFreeVarInfo = {
      display,
      smtSym: sanitizeSmtSym(display),
      sort,
    };
    vars.set(display, info);
    return info;
  };

  const toRealSmt = (t: TranslatedExpr): string => {
    if (t.sort === "Int") return `(to_real ${t.smt})`;
    return t.smt;
  };

  const translateNode = (
    node: SysML2ExprAst,
    localSubs: ReadonlyMap<string, TranslatedExpr>,
    curScopeId: number | null,
  ): TranslatedExpr | { err: string } => {
    switch (node.kind) {
      case "BooleanLiteral":
        return { smt: node.value ? "true" : "false", sort: "Bool" };
      case "NumberLiteral": {
        const v = node.raw ? fromNumberLiteralText(node.raw) : null;
        if (v?.kind === "integer") {
          return { smt: rationalToSmtInt(v.value), sort: "Int" };
        }
        const r = v ? toRational(v) : Rational.fromNumber(node.value);
        if (!r) return { err: `Non-finite literal '${node.raw ?? node.value}'` };
        return { smt: rationalToSmtReal(r), sort: "Real" };
      }
      case "Identifier": {
        if (localSubs.has(node.name)) return localSubs.get(node.name)!;
        const sym = evaluator.resolveQualified(node.name, curScopeId);
        if (sym) {
          if (sym.ruleName === "EnumeratedValue" || sym.ruleName === "EnumerationUsage") {
            const p = sym.parentId !== null ? db.symbol(sym.parentId) : undefined;
            if (p) {
              const sort = inferSymbolSmtSort(db, p);
              if (sort.kind === "enum") {
                enumDefs.set(sort.enumTypeName, sort.literals);
                const ctor = sanitizeSmtSym(`${sort.enumTypeName}_${sym.name}`);
                enumValueMap.set(ctor, `${sort.enumTypeName}::${sym.name}`);
                return { smt: ctor, sort: sanitizeSmtSym(sort.enumTypeName) };
              }
            }
          }
          // Inline bound feature defining expression if possible
          const exprBody = extractFeatureValueExpressionText(db, sym);
          if (exprBody && !visitingFeatures.has(sym.id)) {
            visitingFeatures.add(sym.id);
            const inlined = translateNode(parseKermlExpression(exprBody), new Map(), sym.parentId);
            visitingFeatures.delete(sym.id);
            if (!("err" in inlined)) return inlined;
            // Sound over-approximation: relax unencodable definition to free variable
            hasOverApproximatedVar = true;
            overApproximatedVarNames.add(node.name);
          }
        }
        const info = ensureVar(node.name, sym);
        const sortStr =
          info.sort.kind === "bool"
            ? "Bool"
            : info.sort.kind === "int"
              ? "Int"
              : info.sort.kind === "enum"
                ? sanitizeSmtSym(info.sort.enumTypeName)
                : "Real";
        return {
          smt: info.smtSym,
          sort: sortStr,
          ...(info.unitScale && info.unitDisplay
            ? {
                unit: {
                  dimension: info.unitDimension ?? [0, 0, 0, 0, 0, 0, 0],
                  scale: info.unitScale,
                  display: info.unitDisplay,
                },
              }
            : {}),
        };
      }
      case "QuantityExpr": {
        const inner = translateNode(node.expr, localSubs, curScopeId);
        if ("err" in inner) return inner;
        const unitInfo = computeExactUnitScale(node.unitText, db);
        if (!unitInfo) return { err: `Unknown measurement unit '${node.unitText}'` };
        if (node.expr.kind === "Identifier") {
          const info = vars.get(node.expr.name);
          if (info) {
            if (!info.unitDisplay) {
              info.unitDisplay = unitInfo.display;
              info.unitScale = unitInfo.scale;
            }
            if (!info.writtenUnitDisplay) {
              info.writtenUnitDisplay = unitInfo.display;
              info.writtenUnitScale = unitInfo.scale;
            }
            if (!info.unitDimension) {
              info.unitDimension = unitInfo.dimension;
            }
          }
        }
        return {
          smt: inner.smt,
          sort: inner.sort,
          unit: { dimension: unitInfo.dimension, scale: unitInfo.scale, display: unitInfo.display },
        };
      }
      case "UnaryExpr": {
        const sub = translateNode(node.operand, localSubs, curScopeId);
        if ("err" in sub) return sub;
        if (node.op === "not") return { smt: `(not ${sub.smt})`, sort: "Bool" };
        if (node.op === "-") return { smt: `(- ${sub.smt})`, sort: sub.sort, ...(sub.unit ? { unit: sub.unit } : {}) };
        return sub;
      }
      case "ConditionalExpr": {
        const c = translateNode(node.condition, localSubs, curScopeId);
        if ("err" in c) return c;
        const t = translateNode(node.thenExpr, localSubs, curScopeId);
        if ("err" in t) return t;
        const e = translateNode(node.elseExpr, localSubs, curScopeId);
        if ("err" in e) return e;
        const useReal = t.sort === "Real" || e.sort === "Real";
        return {
          smt: `(ite ${c.smt} ${useReal ? toRealSmt(t) : t.smt} ${useReal ? toRealSmt(e) : e.smt})`,
          sort: useReal ? "Real" : t.sort,
          ...(t.unit ? { unit: t.unit } : {}),
        };
      }
      case "CallExpr": {
        const calcSym = evaluator.resolveQualified(node.callee, curScopeId);
        if (calcSym && (calcSym.ruleName === "CalculationDefinition" || calcSym.ruleName === "CalculationUsage")) {
          const params = db
            .childrenOf(calcSym.id)
            .filter((c) => /^\s*in\b/.test(db.cstText(c.startOffset, c.endOffset, c) ?? ""));
          const subMap = new Map<string, TranslatedExpr>();
          const args: SysML2NamedArg[] = node.namedArgs ?? node.args.map((v) => ({ value: v }));
          let idx = 0;
          for (const a of args) {
            const tr = translateNode(a.value, localSubs, curScopeId);
            if ("err" in tr) return tr;
            const pName = a.name ?? params[idx++]?.name;
            if (pName) subMap.set(pName, tr);
          }
          const bodyExpr = extractBodyResultExpressionText(db, calcSym);
          if (bodyExpr) {
            return translateNode(parseKermlExpression(bodyExpr), subMap, calcSym.id);
          }
        }
        return { err: `Unsupported function call '${node.callee}' in SMT fragment` };
      }
      case "BinaryExpr": {
        if (node.op === "and" || node.op === "or" || node.op === "implies" || node.op === "xor") {
          const l = translateNode(node.left, localSubs, curScopeId);
          if ("err" in l) return l;
          const r = translateNode(node.right, localSubs, curScopeId);
          if ("err" in r) return r;
          const smtOp = node.op === "implies" ? "=>" : node.op;
          return { smt: `(${smtOp} ${l.smt} ${r.smt})`, sort: "Bool" };
        }
        const l = translateNode(node.left, localSubs, curScopeId);
        if ("err" in l) return l;
        const r = translateNode(node.right, localSubs, curScopeId);
        if ("err" in r) return r;

        if (
          node.op === "+" ||
          node.op === "-" ||
          node.op === "<=" ||
          node.op === "<" ||
          node.op === ">=" ||
          node.op === ">" ||
          node.op === "==" ||
          node.op === "!="
        ) {
          let lSmt = l.smt;
          let lSort = l.sort;
          let rSmt = r.smt;
          let rSort = r.sort;
          let resultUnit = l.unit ?? r.unit;
          const isCompare =
            node.op === "<=" ||
            node.op === "<" ||
            node.op === ">=" ||
            node.op === ">" ||
            node.op === "==" ||
            node.op === "!=";

          const recordVarSiUnitFromOther = (varName: string, otherUnit: UnitTag): UnitTag => {
            const siDisplay = makeSiUnitDisplay(otherUnit.dimension);
            const info = vars.get(varName);
            if (info) {
              if (!info.unitDisplay) {
                info.unitDisplay = siDisplay;
                info.unitScale = Rational.ONE;
                info.unitDimension = otherUnit.dimension;
              }
              if (
                !info.writtenUnitDisplay &&
                (!otherUnit.scale.equals(Rational.ONE) || otherUnit.display !== siDisplay)
              ) {
                info.writtenUnitDisplay = otherUnit.display;
                info.writtenUnitScale = otherUnit.scale;
              }
              if (!info.unitDimension) {
                info.unitDimension = otherUnit.dimension;
              }
            }
            return { dimension: otherUnit.dimension, scale: Rational.ONE, display: siDisplay };
          };

          let lUnit = l.unit;
          let rUnit = r.unit;
          if (!lUnit && rUnit && node.left.kind === "Identifier") {
            lUnit = recordVarSiUnitFromOther(node.left.name, rUnit);
          } else if (lUnit && !rUnit && node.right.kind === "Identifier") {
            rUnit = recordVarSiUnitFromOther(node.right.name, lUnit);
          }

          if (lUnit && rUnit) {
            if (!areDimensionsEqual(lUnit.dimension, rUnit.dimension)) {
              return {
                err: `Incompatible dimensions: ${formatDimension(lUnit.dimension)} vs ${formatDimension(rUnit.dimension)}`,
              };
            }
            if (!lUnit.scale.equals(rUnit.scale)) {
              const factor = rUnit.scale.div(lUnit.scale);
              rSmt = `(* ${rationalToSmtReal(factor)} ${toRealSmt(r)})`;
              rSort = "Real";
            }
            if (node.left.kind === "Identifier") {
              const info = vars.get(node.left.name);
              const siDisplay = makeSiUnitDisplay(rUnit.dimension);
              if (
                info &&
                !info.writtenUnitDisplay &&
                (!rUnit.scale.equals(Rational.ONE) || rUnit.display !== siDisplay)
              ) {
                info.writtenUnitDisplay = rUnit.display;
                info.writtenUnitScale = rUnit.scale;
              }
            }
            if (node.right.kind === "Identifier") {
              const info = vars.get(node.right.name);
              const siDisplay = makeSiUnitDisplay(lUnit.dimension);
              if (
                info &&
                !info.writtenUnitDisplay &&
                (!lUnit.scale.equals(Rational.ONE) || lUnit.display !== siDisplay)
              ) {
                info.writtenUnitDisplay = lUnit.display;
                info.writtenUnitScale = lUnit.scale;
              }
            }
            resultUnit = lUnit;
          } else if (lUnit && !rUnit) {
            if (node.op === "+" || node.op === "-") {
              return { err: "Cannot add or subtract a quantity and a dimensionless expression" };
            }
            if (isCompare && !lUnit.scale.equals(Rational.ONE)) {
              const siDisplay = makeSiUnitDisplay(lUnit.dimension);
              lSmt = `(* ${rationalToSmtReal(lUnit.scale)} ${toRealSmt(l)})`;
              lSort = "Real";
              resultUnit = { dimension: lUnit.dimension, scale: Rational.ONE, display: siDisplay };
            }
          } else if (!lUnit && rUnit) {
            if (isCompare && !rUnit.scale.equals(Rational.ONE)) {
              const siDisplay = makeSiUnitDisplay(rUnit.dimension);
              rSmt = `(* ${rationalToSmtReal(rUnit.scale)} ${toRealSmt(r)})`;
              rSort = "Real";
              resultUnit = { dimension: rUnit.dimension, scale: Rational.ONE, display: siDisplay };
            }
          }

          const isNumeric = lSort === "Int" || lSort === "Real" || rSort === "Int" || rSort === "Real";
          const useReal = isNumeric && (lSort === "Real" || rSort === "Real");
          const lFin = useReal ? (lSort === "Int" ? `(to_real ${lSmt})` : lSmt) : lSmt;
          const rFin = useReal ? (rSort === "Int" ? `(to_real ${rSmt})` : rSmt) : rSmt;
          if (isCompare) {
            const smtOp = node.op === "==" ? "=" : node.op === "!=" ? "distinct" : node.op;
            return { smt: `(${smtOp} ${lFin} ${rFin})`, sort: "Bool" };
          }
          return {
            smt: `(${node.op} ${lFin} ${rFin})`,
            sort: useReal ? "Real" : lSort,
            ...(resultUnit ? { unit: resultUnit } : {}),
          };
        }

        if (node.op === "*" || node.op === "/") {
          if (node.left.kind !== "NumberLiteral" && node.right.kind !== "NumberLiteral") {
            requiresNonlinear = true;
          }
          if (node.op === "/") requiresNonlinear = true;
          const useReal = node.op === "/" || l.sort === "Real" || r.sort === "Real";
          const lFin = useReal ? toRealSmt(l) : l.smt;
          const rFin = useReal ? toRealSmt(r) : r.smt;
          let resultUnit: UnitTag | undefined;
          if (l.unit && r.unit) {
            const dim =
              node.op === "*"
                ? addDimensions(l.unit.dimension, r.unit.dimension)
                : subtractDimensions(l.unit.dimension, r.unit.dimension);
            if (!isDimensionless(dim)) {
              const scale = node.op === "*" ? l.unit.scale.mul(r.unit.scale) : l.unit.scale.div(r.unit.scale);
              resultUnit = { dimension: dim, scale, display: `${l.unit.display}${node.op}${r.unit.display}` };
            }
          } else {
            resultUnit = l.unit ?? r.unit;
          }
          return {
            smt: `(${node.op} ${lFin} ${rFin})`,
            sort: useReal ? "Real" : "Int",
            ...(resultUnit ? { unit: resultUnit } : {}),
          };
        }
        return { err: `Unsupported operator '${node.op}' in SMT fragment` };
      }
      default:
        return { err: `Construct '${node.kind}' is outside the decidable SMT fragment` };
    }
  };

  const translated = translateNode(ast, new Map(), scope?.id ?? null);
  if ("err" in translated) {
    return { ok: false, reason: translated.err };
  }

  const varList = Array.from(vars.values());

  const buildScript = (
    mode: "validity" | "satisfiability",
    timeoutMs = 4000,
    propagatedBounds?: ReadonlyMap<string, PropagatedDomain>,
  ): string => {
    const out: string[] = [];
    const logic =
      enumDefs.size > 0
        ? "ALL"
        : requiresNonlinear
          ? requiresInt
            ? "QF_NIA"
            : "QF_NRA"
          : requiresInt
            ? "QF_LIA"
            : "QF_LRA";
    out.push(`(set-logic ${logic})`);
    out.push(`(set-option :timeout ${timeoutMs})`);
    for (const [enumName, lits] of enumDefs) {
      const safeName = sanitizeSmtSym(enumName);
      const constructors = lits.map((l) => `(${sanitizeSmtSym(`${enumName}_${l}`)})`).join(" ");
      out.push(`(declare-datatypes ((${safeName} 0)) ((${constructors})))`);
    }
    for (const v of varList) {
      const smtSort =
        v.sort.kind === "bool"
          ? "Bool"
          : v.sort.kind === "int"
            ? "Int"
            : v.sort.kind === "enum"
              ? sanitizeSmtSym(v.sort.enumTypeName)
              : "Real";
      out.push(`(declare-const ${v.smtSym} ${smtSort})`);
      if (v.sort.kind === "int" && v.sort.lowerBound !== undefined) {
        out.push(`(assert (>= ${v.smtSym} ${v.sort.lowerBound}))`);
      }
    }

    if (mode === "satisfiability" && propagatedBounds) {
      for (const v of varList) {
        const dom = propagatedBounds.get(v.display);
        if (!dom) continue;
        if (dom.kind === "int") {
          if (dom.lo !== null) out.push(`(assert (>= ${v.smtSym} ${rationalToSmtInt(dom.lo)}))`);
          if (dom.hi !== null) out.push(`(assert (<= ${v.smtSym} ${rationalToSmtInt(dom.hi)}))`);
        } else if (dom.kind === "real") {
          const scale = v.unitScale && !v.unitScale.equals(Rational.ONE) ? v.unitScale : null;
          const loOp = (dom as { loOpen?: boolean }).loOpen ? ">" : ">=";
          const hiOp = (dom as { hiOpen?: boolean }).hiOpen ? "<" : "<=";
          if (dom.lo.kind === "fin") {
            const loVal = scale ? dom.lo.value.div(scale) : dom.lo.value;
            out.push(`(assert (${loOp} ${v.smtSym} ${rationalToSmtReal(loVal)}))`);
          }
          if (dom.hi.kind === "fin") {
            const hiVal = scale ? dom.hi.value.div(scale) : dom.hi.value;
            out.push(`(assert (${hiOp} ${v.smtSym} ${rationalToSmtReal(hiVal)}))`);
          }
        }
      }
    }

    out.push(mode === "validity" ? `(assert (not ${translated.smt}))` : `(assert ${translated.smt})`);
    out.push("(check-sat)");
    if (mode === "satisfiability" && varList.length > 0) {
      out.push(`(get-value (${varList.map((v) => v.smtSym).join(" ")}))`);
    }
    return out.join("\n");
  };

  return {
    ok: true,
    smtAssertion: translated.smt,
    vars: varList,
    enumValueMap,
    hasOverApproximatedVar,
    overApproximatedVarNames,
    requiresNonlinear,
    requiresInt,
    buildScript,
  };
}
