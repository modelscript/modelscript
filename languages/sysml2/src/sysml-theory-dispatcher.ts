// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @fileoverview Nelson-Oppen Multi-Theory Dispatcher for SysML v2 / KerML Constraints.
 *
 * Bridges SysML v2 constraint ASTs (`SysML2ExprAst`) to `@modelscript/runtime`'s
 * `SemanticTheoryCoordinator` across:
 *   - `StringTheoryOracle` (word equations, concatenation, length, prefix/suffix/contains)
 *   - `ArrayTheoryOracle` (McCarthy read-over-write & congruence closure)
 *   - `BitVectorTheoryOracle` (fixed-width bit-vectors, bitmasks, modular arithmetic)
 *   - `ConstraintTheoryOracle` (LRA/LIA Simplex + interval bounds for cross-theory coupling)
 *   - Incremental EUF congruence closure (`funcApply` + `checkCongruenceClosure`)
 *
 * Soundness invariant:
 *   Never returns false `"unsatisfiable"` or false `"satisfiable"` when a formula
 *   contains unmodeled constructs or hits DNF splitting limits; degrades soundly
 *   to `status: "unknown"`.
 */

import {
  ArrayTheoryOracle,
  BitVectorTheoryOracle,
  ConstraintTheoryOracle,
  SemanticTheoryCoordinator,
  StringTheoryOracle,
  type QueryDB,
  type SymbolEntry,
} from "@modelscript/runtime";
import { computeExactUnitScale } from "./dimensions.js";
import {
  collectExpressionIdentifiers,
  formatSysML2Expr,
  parseKermlExpression,
  sysmlAstSome,
  type SysML2ExprAst,
} from "./evaluator.js";
import { fromJsNumber, type SysML2Value } from "./exact-value.js";
import type { PropagatedDomain } from "./interval-propagator.js";

/** Result returned by `solveSysmlMultiTheoryConstraint`. */
export interface MultiTheorySolveResult {
  handled: boolean;
  status: "satisfiable" | "unsatisfiable" | "unknown";
  reason?: string | undefined;
  witness?: Record<string, SysML2Value> | undefined;
  oracleUsed: string[];
}

type VarSort = "string" | "array" | "bv" | "int" | "real" | "bool";

type ComparisonOp = "<=" | "<" | ">=" | ">" | "==" | "!=";

interface DnfLit {
  ast: SysML2ExprAst;
  negated: boolean;
}

const MAX_DNF_BRANCHES = 64;

const STRING_PREDICATE_NAMES = new Set([
  "startswith",
  "prefixof",
  "strprefixof",
  "endswith",
  "suffixof",
  "strsuffixof",
  "contains",
  "strcontains",
  "streq",
  "strneq",
]);

const STRING_VALUE_NAMES = new Set(["length", "strlen", "size", "concat", "strconcat", "strconst", "tostring"]);

const ARRAY_OP_NAMES = new Set(["select", "arrayselect", "store", "arraystore", "arrayeq", "arrayneq"]);

const BV_BIN_OP_MAP: Record<string, "bvAdd" | "bvSub" | "bvMul" | "bvAnd" | "bvOr" | "bvXor" | "bvShl" | "bvLshr"> = {
  bvadd: "bvAdd",
  bvsub: "bvSub",
  bvmul: "bvMul",
  bvand: "bvAnd",
  bitand: "bvAnd",
  bvor: "bvOr",
  bitor: "bvOr",
  bvxor: "bvXor",
  bitxor: "bvXor",
  bvshl: "bvShl",
  shl: "bvShl",
  bvlshr: "bvLshr",
  lshr: "bvLshr",
};

const BV_UNARY_OP_MAP: Record<string, "bvNot" | "bvNeg"> = {
  bvnot: "bvNot",
  bitnot: "bvNot",
  bvneg: "bvNeg",
};

const BV_CMP_OP_MAP: Record<string, { op: "bvUlt" | "bvUle" | "bvSlt" | "bvSle"; swap: boolean }> = {
  bvult: { op: "bvUlt", swap: false },
  bvule: { op: "bvUle", swap: false },
  bvugt: { op: "bvUlt", swap: true },
  bvuge: { op: "bvUle", swap: true },
  bvslt: { op: "bvSlt", swap: false },
  bvsle: { op: "bvSle", swap: false },
  bvsgt: { op: "bvSlt", swap: true },
  bvsge: { op: "bvSle", swap: true },
};

const BV_EXTRA_NAMES = new Set(["bvdeclare", "bvconst", "bveq", "bvneq"]);

const STANDARD_PURE_MATH_NAMES = new Set([
  "abs",
  "sqrt",
  "min",
  "max",
  "pow",
  "sin",
  "cos",
  "tan",
  "asin",
  "acos",
  "atan",
  "atan2",
  "exp",
  "ln",
  "log",
  "floor",
  "ceil",
  "round",
  "sign",
  "sum",
  "product",
  "isempty",
  "notempty",
]);

const COLLECTION_LAMBDA_NAMES = new Set(["select", "reject", "collect", "forall", "exists", "reduce"]);

function normalizeCalleeName(raw: string): string {
  const idx = raw.lastIndexOf("::");
  return (idx !== -1 ? raw.slice(idx + 2) : raw).toLowerCase();
}

function isBitVectorFunctionName(fnLower: string): boolean {
  return (
    fnLower in BV_BIN_OP_MAP ||
    fnLower in BV_UNARY_OP_MAP ||
    fnLower in BV_CMP_OP_MAP ||
    BV_EXTRA_NAMES.has(fnLower) ||
    /^bv[a-z0-9_]+$/.test(fnLower)
  );
}

function flattenIdentifierPath(node: SysML2ExprAst): string | null {
  if (node.kind === "Identifier") return node.name;
  if (node.kind === "MemberExpr") {
    const base = flattenIdentifierPath(node.target);
    return base ? `${base}.${node.member}` : null;
  }
  return null;
}

function tryResolveQuantityAsIndex(
  node: Extract<SysML2ExprAst, { kind: "QuantityExpr" }>,
  db?: QueryDB,
): { target: SysML2ExprAst; index: SysML2ExprAst } | null {
  if (node.expr.kind === "NumberLiteral" || node.expr.kind === "UnaryExpr") {
    return null;
  }
  if (computeExactUnitScale(node.unitText, db) !== null) {
    return null;
  }
  const trimmed = node.unitText.trim();
  if (!trimmed) return null;
  const indexAst = /^[A-Za-z_][A-Za-z0-9_.]*$/.test(trimmed)
    ? ({ kind: "Identifier", name: trimmed } satisfies SysML2ExprAst)
    : parseKermlExpression(trimmed);
  return { target: node.expr, index: indexAst };
}

function resolveDbVarSort(
  db: QueryDB | undefined,
  scopeSym: SymbolEntry | undefined,
  varName: string,
): { sort?: VarSort | undefined; bvWidth?: number | undefined } {
  if (!db || !scopeSym) return {};
  try {
    const segs = varName.split(".");
    let curSym: SymbolEntry | undefined = scopeSym;
    for (let i = 0; i < segs.length; i++) {
      const seg = segs[i]!;
      let found: SymbolEntry | undefined;
      let walkSym: SymbolEntry | undefined = curSym;
      while (walkSym) {
        const children = db.childrenOf(walkSym.id);
        found = children.find((c) => c.name === seg);
        if (found) break;
        if (i > 0) break;
        walkSym = walkSym.parentId != null ? db.symbol(walkSym.parentId) : undefined;
      }
      if (!found) return {};
      curSym = found;
    }

    const meta = (curSym.metadata ?? {}) as Record<string, unknown>;
    const rawType = String(meta["declaredType"] ?? meta["typeName"] ?? "");
    const shortType = normalizeCalleeName(rawType);
    if (shortType === "string") return { sort: "string" };
    if (shortType === "integer" || shortType === "natural" || shortType === "positive") return { sort: "int" };
    if (shortType === "real") return { sort: "real" };
    if (shortType === "boolean") return { sort: "bool" };
    const bvMatch = /^(?:bitvector|bv)_?(\d+)$/i.exec(shortType);
    if (bvMatch) {
      return { sort: "bv", bvWidth: Math.max(1, Number(bvMatch[1])) };
    }
  } catch {
    // Minimal/partial QueryDB fallback
  }
  return {};
}

/**
 * Quickly detects whether a SysML v2 constraint AST exercises multi-theory constructs:
 * strings, array/sequence indexing, bit-vectors/bitwise ops, or uninterpreted function calls.
 */
export function containsMultiTheoryConstruct(ast: SysML2ExprAst, db?: QueryDB, scopeSym?: SymbolEntry): boolean {
  return sysmlAstSome(ast, (node) => {
    switch (node.kind) {
      case "StringLiteral":
      case "IndexExpr":
      case "SequenceExpr":
        return true;
      case "QuantityExpr":
        return tryResolveQuantityAsIndex(node, db) !== null;
      case "CallExpr": {
        const fn = normalizeCalleeName(node.callee);
        if (
          STRING_PREDICATE_NAMES.has(fn) ||
          STRING_VALUE_NAMES.has(fn) ||
          ARRAY_OP_NAMES.has(fn) ||
          isBitVectorFunctionName(fn)
        ) {
          return true;
        }
        return !STANDARD_PURE_MATH_NAMES.has(fn);
      }
      case "ArrowExpr": {
        const fn = normalizeCalleeName(node.fn);
        if (node.lambda && COLLECTION_LAMBDA_NAMES.has(fn)) {
          return false;
        }
        if (
          STRING_PREDICATE_NAMES.has(fn) ||
          STRING_VALUE_NAMES.has(fn) ||
          ARRAY_OP_NAMES.has(fn) ||
          isBitVectorFunctionName(fn)
        ) {
          return true;
        }
        return !STANDARD_PURE_MATH_NAMES.has(fn);
      }
      case "Identifier":
      case "MemberExpr": {
        const path = flattenIdentifierPath(node);
        if (!path) return false;
        const resolved = resolveDbVarSort(db, scopeSym, path);
        return resolved.sort === "string" || resolved.sort === "bv" || resolved.sort === "array";
      }
      default:
        return false;
    }
  });
}

function isExplicitBooleanAst(node: SysML2ExprAst): boolean {
  if (node.kind === "BooleanLiteral") return true;
  if (node.kind === "UnaryExpr" && node.op === "not") return true;
  if (node.kind === "BinaryExpr") {
    return (
      node.op === "and" ||
      node.op === "or" ||
      node.op === "xor" ||
      node.op === "implies" ||
      node.op === "==" ||
      node.op === "!=" ||
      node.op === "<" ||
      node.op === "<=" ||
      node.op === ">" ||
      node.op === ">="
    );
  }
  if (node.kind === "CallExpr") {
    const fn = normalizeCalleeName(node.callee);
    return STRING_PREDICATE_NAMES.has(fn) || fn in BV_CMP_OP_MAP || fn === "bveq" || fn === "bvneq";
  }
  if (node.kind === "ArrowExpr" && !node.lambda) {
    const fn = normalizeCalleeName(node.fn);
    return STRING_PREDICATE_NAMES.has(fn) || fn in BV_CMP_OP_MAP || fn === "bveq" || fn === "bvneq";
  }
  return false;
}

function expandToDnf(node: SysML2ExprAst, negated: boolean): { branches: DnfLit[][]; truncated: boolean } {
  if (node.kind === "BooleanLiteral") {
    const effective = negated ? !node.value : node.value;
    return { branches: effective ? [[]] : [], truncated: false };
  }

  if (node.kind === "UnaryExpr" && node.op === "not") {
    return expandToDnf(node.operand, !negated);
  }

  if (node.kind === "ConditionalExpr") {
    const asOr: SysML2ExprAst = {
      kind: "BinaryExpr",
      op: "or",
      left: { kind: "BinaryExpr", op: "and", left: node.condition, right: node.thenExpr },
      right: {
        kind: "BinaryExpr",
        op: "and",
        left: { kind: "UnaryExpr", op: "not", operand: node.condition },
        right: node.elseExpr,
      },
    };
    return expandToDnf(asOr, negated);
  }

  if (node.kind === "BinaryExpr") {
    if (node.op === "and" || node.op === "or" || node.op === "implies" || node.op === "xor") {
      if (node.op === "xor") {
        const rewritten: SysML2ExprAst = !negated
          ? {
              kind: "BinaryExpr",
              op: "or",
              left: {
                kind: "BinaryExpr",
                op: "and",
                left: node.left,
                right: { kind: "UnaryExpr", op: "not", operand: node.right },
              },
              right: {
                kind: "BinaryExpr",
                op: "and",
                left: { kind: "UnaryExpr", op: "not", operand: node.left },
                right: node.right,
              },
            }
          : {
              kind: "BinaryExpr",
              op: "or",
              left: { kind: "BinaryExpr", op: "and", left: node.left, right: node.right },
              right: {
                kind: "BinaryExpr",
                op: "and",
                left: { kind: "UnaryExpr", op: "not", operand: node.left },
                right: { kind: "UnaryExpr", op: "not", operand: node.right },
              },
            };
        return expandToDnf(rewritten, false);
      }

      let effectiveOp: "and" | "or";
      let leftNeg = negated;
      let rightNeg = negated;
      if (node.op === "implies") {
        if (!negated) {
          effectiveOp = "or";
          leftNeg = true;
          rightNeg = false;
        } else {
          effectiveOp = "and";
          leftNeg = false;
          rightNeg = true;
        }
      } else {
        effectiveOp = negated ? (node.op === "and" ? "or" : "and") : node.op;
      }

      const left = expandToDnf(node.left, leftNeg);
      const right = expandToDnf(node.right, rightNeg);
      let truncated = left.truncated || right.truncated;

      if (effectiveOp === "or") {
        const combined = [...left.branches, ...right.branches];
        if (combined.length > MAX_DNF_BRANCHES) {
          return { branches: combined.slice(0, MAX_DNF_BRANCHES), truncated: true };
        }
        return { branches: combined, truncated };
      }

      const product: DnfLit[][] = [];
      for (const lb of left.branches) {
        for (const rb of right.branches) {
          product.push([...lb, ...rb]);
          if (product.length >= MAX_DNF_BRANCHES) {
            truncated = true;
            return { branches: product, truncated };
          }
        }
      }
      return { branches: product, truncated };
    }

    // Simplify boolean-predicate equivalences like `startsWith(s, "a") == false`
    if (node.op === "==" || node.op === "!=") {
      const effectiveEq = negated ? node.op === "!=" : node.op === "==";
      if (isExplicitBooleanAst(node.left) && isExplicitBooleanAst(node.right)) {
        const iff: SysML2ExprAst = effectiveEq
          ? {
              kind: "BinaryExpr",
              op: "or",
              left: { kind: "BinaryExpr", op: "and", left: node.left, right: node.right },
              right: {
                kind: "BinaryExpr",
                op: "and",
                left: { kind: "UnaryExpr", op: "not", operand: node.left },
                right: { kind: "UnaryExpr", op: "not", operand: node.right },
              },
            }
          : {
              kind: "BinaryExpr",
              op: "or",
              left: {
                kind: "BinaryExpr",
                op: "and",
                left: node.left,
                right: { kind: "UnaryExpr", op: "not", operand: node.right },
              },
              right: {
                kind: "BinaryExpr",
                op: "and",
                left: { kind: "UnaryExpr", op: "not", operand: node.left },
                right: node.right,
              },
            };
        return expandToDnf(iff, false);
      }
    }

    // Lift top-level ConditionalExpr out of comparisons: `(if c then t else e) op r`
    if (
      (node.op === "==" ||
        node.op === "!=" ||
        node.op === "<" ||
        node.op === "<=" ||
        node.op === ">" ||
        node.op === ">=") &&
      (node.left.kind === "ConditionalExpr" || node.right.kind === "ConditionalExpr")
    ) {
      if (node.left.kind === "ConditionalExpr") {
        const c = node.left;
        const lifted: SysML2ExprAst = {
          kind: "BinaryExpr",
          op: "or",
          left: {
            kind: "BinaryExpr",
            op: "and",
            left: c.condition,
            right: { kind: "BinaryExpr", op: node.op, left: c.thenExpr, right: node.right },
          },
          right: {
            kind: "BinaryExpr",
            op: "and",
            left: { kind: "UnaryExpr", op: "not", operand: c.condition },
            right: { kind: "BinaryExpr", op: node.op, left: c.elseExpr, right: node.right },
          },
        };
        return expandToDnf(lifted, negated);
      }
      const c = node.right as Extract<SysML2ExprAst, { kind: "ConditionalExpr" }>;
      const lifted: SysML2ExprAst = {
        kind: "BinaryExpr",
        op: "or",
        left: {
          kind: "BinaryExpr",
          op: "and",
          left: c.condition,
          right: { kind: "BinaryExpr", op: node.op, left: node.left, right: c.thenExpr },
        },
        right: {
          kind: "BinaryExpr",
          op: "and",
          left: { kind: "UnaryExpr", op: "not", operand: c.condition },
          right: { kind: "BinaryExpr", op: node.op, left: node.left, right: c.elseExpr },
        },
      };
      return expandToDnf(lifted, negated);
    }
  }

  return { branches: [[{ ast: node, negated }]], truncated: false };
}

function flipComparisonOp(op: ComparisonOp): ComparisonOp {
  switch (op) {
    case "==":
      return "!=";
    case "!=":
      return "==";
    case "<":
      return ">=";
    case "<=":
      return ">";
    case ">":
      return "<=";
    case ">=":
      return "<";
  }
}

function reverseOrderingOp(op: "<" | "<=" | ">" | ">="): "<" | "<=" | ">" | ">=" {
  switch (op) {
    case "<":
      return ">";
    case "<=":
      return ">=";
    case ">":
      return "<";
    case ">=":
      return "<=";
  }
}

function extractNumericConstant(node: SysML2ExprAst): { value: number; isInteger: boolean } | null {
  if (node.kind === "NumberLiteral") {
    if (!Number.isFinite(node.value)) return null;
    const isInt = node.raw ? /^[+-]?\d+$/.test(node.raw.trim().replaceAll("_", "")) : Number.isInteger(node.value);
    return { value: node.value, isInteger: isInt };
  }
  if (node.kind === "UnaryExpr" && (node.op === "-" || node.op === "+")) {
    const inner = extractNumericConstant(node.operand);
    if (!inner) return null;
    return {
      value: node.op === "-" ? -inner.value : inner.value,
      isInteger: inner.isInteger,
    };
  }
  if (node.kind === "QuantityExpr" && node.expr.kind === "NumberLiteral") {
    const unitInfo = computeExactUnitScale(node.unitText);
    if (unitInfo) {
      const val = node.expr.value * unitInfo.scale.toNumber();
      return Number.isFinite(val) ? { value: val, isInteger: Number.isInteger(val) } : null;
    }
  }
  return null;
}

interface BranchContext {
  db?: QueryDB | undefined;
  scopeSym?: SymbolEntry | undefined;
  coordinator: SemanticTheoryCoordinator;
  strOracle: StringTheoryOracle;
  arrOracle: ArrayTheoryOracle;
  bvOracle: BitVectorTheoryOracle;
  arithOracle: ConstraintTheoryOracle;
  tempCounter: number;
  hasUnmodeled: boolean;
  unmodeledReasons: string[];
  immediateUnsatReason?: string | undefined;
  usedOracles: Set<string>;
  varSorts: Map<string, VarSort>;
  bvWidths: Map<string, number>;
  strConstVars: Map<string, string>;
  bvConstVars: Map<string, string>;
  numConstVars: Map<string, string>;
  boolConstVars: Map<boolean, string>;
  eufTermCache: Map<string, string>;
  linearExprCache: Map<string, string>;
}

function createBranchContext(db?: QueryDB, scopeSym?: SymbolEntry): BranchContext {
  const coordinator = new SemanticTheoryCoordinator();
  const strOracle = new StringTheoryOracle();
  const arrOracle = new ArrayTheoryOracle();
  const bvOracle = new BitVectorTheoryOracle();
  const arithOracle = new ConstraintTheoryOracle();
  coordinator.registerOracle(strOracle);
  coordinator.registerOracle(arrOracle);
  coordinator.registerOracle(bvOracle);
  coordinator.registerOracle(arithOracle);
  return {
    db,
    scopeSym,
    coordinator,
    strOracle,
    arrOracle,
    bvOracle,
    arithOracle,
    tempCounter: 0,
    hasUnmodeled: false,
    unmodeledReasons: [],
    usedOracles: new Set(),
    varSorts: new Map(),
    bvWidths: new Map(),
    strConstVars: new Map(),
    bvConstVars: new Map(),
    numConstVars: new Map(),
    boolConstVars: new Map(),
    eufTermCache: new Map(),
    linearExprCache: new Map(),
  };
}

function freshVar(ctx: BranchContext, prefix: string): string {
  return `__${prefix}_${ctx.tempCounter++}`;
}

function markUnmodeled(ctx: BranchContext, reason: string): void {
  ctx.hasUnmodeled = true;
  if (!ctx.unmodeledReasons.includes(reason)) {
    ctx.unmodeledReasons.push(reason);
  }
}

function assertLit(
  ctx: BranchContext,
  predicate: string,
  args: unknown[],
  domain?: "custom" | "constraint" | "algebraic",
  isNegated?: boolean,
): void {
  if (domain === "constraint") ctx.usedOracles.add("ConstraintTheoryOracle");
  if (predicate === "funcApply") ctx.usedOracles.add("EUF");
  if (predicate.startsWith("str")) ctx.usedOracles.add("StringTheoryOracle");
  if (predicate.startsWith("array")) ctx.usedOracles.add("ArrayTheoryOracle");
  if (predicate.startsWith("bv")) ctx.usedOracles.add("BitVectorTheoryOracle");

  ctx.coordinator.assertLiteral({
    predicate,
    args,
    ...(domain ? { domain } : {}),
    ...(isNegated !== undefined ? { isNegated } : {}),
  });
}

function inferAstSort(ctx: BranchContext, node: SysML2ExprAst): VarSort | "unknown" {
  switch (node.kind) {
    case "StringLiteral":
      return "string";
    case "BooleanLiteral":
      return "bool";
    case "SequenceExpr":
      return "array";
    case "NumberLiteral": {
      const c = extractNumericConstant(node);
      return c?.isInteger ? "int" : "real";
    }
    case "Identifier":
    case "MemberExpr": {
      const path = flattenIdentifierPath(node);
      if (path) {
        return ctx.varSorts.get(path) ?? "unknown";
      }
      return "unknown";
    }
    case "QuantityExpr": {
      if (tryResolveQuantityAsIndex(node, ctx.db)) return "unknown";
      return "real";
    }
    case "CallExpr": {
      const fn = normalizeCalleeName(node.callee);
      if (fn === "concat" || fn === "strconcat" || fn === "strconst" || fn === "tostring") return "string";
      if (fn === "length" || fn === "strlen" || fn === "size") return "int";
      if (fn === "store" || fn === "arraystore") return "array";
      if (STRING_PREDICATE_NAMES.has(fn) || fn in BV_CMP_OP_MAP || fn === "bveq" || fn === "bvneq") return "bool";
      if (isBitVectorFunctionName(fn)) return "bv";
      const path = flattenIdentifierPath(node);
      if (path && ctx.varSorts.get(path) === "array") return "unknown";
      return "unknown";
    }
    case "ArrowExpr": {
      const fn = normalizeCalleeName(node.fn);
      if (fn === "concat" || fn === "strconcat" || fn === "tostring") return "string";
      if (fn === "length" || fn === "strlen" || fn === "size") return "int";
      if (fn === "store" || fn === "arraystore") return "array";
      if (STRING_PREDICATE_NAMES.has(fn) || fn in BV_CMP_OP_MAP) return "bool";
      if (isBitVectorFunctionName(fn)) return "bv";
      return "unknown";
    }
    case "BinaryExpr": {
      if (node.op === "+") {
        const l = inferAstSort(ctx, node.left);
        const r = inferAstSort(ctx, node.right);
        if (l === "string" || r === "string") return "string";
        if (l === "int" && r === "int") return "int";
        if (l === "real" || r === "real") return "real";
      }
      if (node.op === "-" || node.op === "*") {
        const l = inferAstSort(ctx, node.left);
        const r = inferAstSort(ctx, node.right);
        if (l === "int" && r === "int") return "int";
        if (l === "real" || r === "real" || l === "int" || r === "int") return "real";
      }
      if (
        node.op === "==" ||
        node.op === "!=" ||
        node.op === "<" ||
        node.op === "<=" ||
        node.op === ">" ||
        node.op === ">=" ||
        node.op === "and" ||
        node.op === "or" ||
        node.op === "xor" ||
        node.op === "implies"
      ) {
        return "bool";
      }
      return "unknown";
    }
    case "UnaryExpr":
      return node.op === "not" ? "bool" : inferAstSort(ctx, node.operand);
    default:
      return "unknown";
  }
}

function inferAstBvWidth(ctx: BranchContext, node: SysML2ExprAst): number | undefined {
  const path = flattenIdentifierPath(node);
  if (path) return ctx.bvWidths.get(path);
  if (node.kind === "CallExpr") {
    const fn = normalizeCalleeName(node.callee);
    if (fn === "bvconst" && node.args.length >= 2) {
      const w = extractNumericConstant(node.args[node.args.length === 3 ? 2 : 1]!);
      if (w && w.isInteger && w.value >= 1) return Math.trunc(w.value);
    }
    for (const a of node.args) {
      const w = inferAstBvWidth(ctx, a);
      if (w !== undefined) return w;
    }
  }
  if (node.kind === "ArrowExpr") {
    const tw = inferAstBvWidth(ctx, node.target);
    if (tw !== undefined) return tw;
    for (const a of node.args ?? []) {
      const w = inferAstBvWidth(ctx, a);
      if (w !== undefined) return w;
    }
  }
  return undefined;
}

function recordVarSort(ctx: BranchContext, varName: string, sort: VarSort, bvWidth?: number): boolean {
  let changed = false;
  const existing = ctx.varSorts.get(varName);
  if (!existing) {
    ctx.varSorts.set(varName, sort);
    changed = true;
  } else if (existing === "int" && sort === "real") {
    ctx.varSorts.set(varName, "real");
    changed = true;
  }
  if (sort === "bv" && bvWidth !== undefined && !ctx.bvWidths.has(varName)) {
    ctx.bvWidths.set(varName, bvWidth);
    changed = true;
  }
  return changed;
}

function inferBranchSorts(
  ctx: BranchContext,
  lits: readonly DnfLit[],
  narrowedRanges?: Map<string, PropagatedDomain>,
): void {
  // Seed from db & narrowedRanges
  const ids = new Set<string>();
  for (const lit of lits) {
    collectExpressionIdentifiers(lit.ast, ids);
  }
  for (const id of ids) {
    const dbInfo = resolveDbVarSort(ctx.db, ctx.scopeSym, id);
    if (dbInfo.sort) {
      recordVarSort(ctx, id, dbInfo.sort, dbInfo.bvWidth);
    }
    const dom = narrowedRanges?.get(id);
    if (dom) {
      if (dom.kind === "int") recordVarSort(ctx, id, "int");
      else if (dom.kind === "real") recordVarSort(ctx, id, "real");
      else if (dom.kind === "bool") recordVarSort(ctx, id, "bool");
    }
  }

  const walkExpr = (node: SysML2ExprAst): boolean => {
    let changed = false;
    switch (node.kind) {
      case "IndexExpr": {
        const arrPath = flattenIdentifierPath(node.target);
        if (arrPath && recordVarSort(ctx, arrPath, "array")) changed = true;
        if (walkExpr(node.target)) changed = true;
        if (walkExpr(node.index)) changed = true;
        break;
      }
      case "QuantityExpr": {
        const qIdx = tryResolveQuantityAsIndex(node, ctx.db);
        if (qIdx) {
          const arrPath = flattenIdentifierPath(qIdx.target);
          if (arrPath && recordVarSort(ctx, arrPath, "array")) changed = true;
          if (walkExpr(qIdx.target)) changed = true;
          if (walkExpr(qIdx.index)) changed = true;
        } else {
          if (walkExpr(node.expr)) changed = true;
        }
        break;
      }
      case "CallExpr": {
        const fn = normalizeCalleeName(node.callee);
        if (fn === "bvdeclare" && node.args.length === 2) {
          const vPath = flattenIdentifierPath(node.args[0]!);
          const wConst = extractNumericConstant(node.args[1]!);
          if (vPath && wConst && wConst.isInteger && wConst.value >= 1) {
            if (recordVarSort(ctx, vPath, "bv", Math.trunc(wConst.value))) changed = true;
          }
        } else if (fn === "bvconst" && node.args.length === 3) {
          const vPath = flattenIdentifierPath(node.args[0]!);
          const wConst = extractNumericConstant(node.args[2]!);
          if (vPath && wConst && wConst.isInteger && wConst.value >= 1) {
            if (recordVarSort(ctx, vPath, "bv", Math.trunc(wConst.value))) changed = true;
          }
        } else if (
          fn in BV_BIN_OP_MAP ||
          fn in BV_UNARY_OP_MAP ||
          fn in BV_CMP_OP_MAP ||
          fn === "bveq" ||
          fn === "bvneq"
        ) {
          for (const a of node.args) {
            const p = flattenIdentifierPath(a);
            if (p && recordVarSort(ctx, p, "bv")) changed = true;
          }
        } else if (fn === "select" || fn === "arrayselect" || fn === "store" || fn === "arraystore") {
          const arrArg =
            (fn === "arrayselect" && node.args.length === 3) || (fn === "arraystore" && node.args.length === 4)
              ? node.args[1]
              : node.args[0];
          if (arrArg) {
            const p = flattenIdentifierPath(arrArg);
            if (p && recordVarSort(ctx, p, "array")) changed = true;
          }
          if (fn === "arraystore" && node.args.length === 4 && node.args[0]) {
            const rp = flattenIdentifierPath(node.args[0]);
            if (rp && recordVarSort(ctx, rp, "array")) changed = true;
          }
        } else if (fn === "arrayeq" || fn === "arrayneq") {
          for (const a of node.args) {
            const p = flattenIdentifierPath(a);
            if (p && recordVarSort(ctx, p, "array")) changed = true;
          }
        } else if (
          fn === "concat" ||
          fn === "strconcat" ||
          fn === "startswith" ||
          fn === "prefixof" ||
          fn === "strprefixof" ||
          fn === "endswith" ||
          fn === "suffixof" ||
          fn === "strsuffixof" ||
          fn === "contains" ||
          fn === "strcontains" ||
          fn === "streq" ||
          fn === "strneq" ||
          fn === "strconst" ||
          fn === "length" ||
          fn === "strlen"
        ) {
          const strIndices =
            fn === "strconst" || fn === "strlen" || fn === "length" ? [0] : node.args.map((_, idx) => idx);
          for (const idx of strIndices) {
            const a = node.args[idx];
            if (!a) continue;
            const p = flattenIdentifierPath(a);
            if (p && recordVarSort(ctx, p, "string")) changed = true;
          }
        } else if (fn === "size" && node.args.length === 1) {
          const p = flattenIdentifierPath(node.args[0]!);
          if (p && ctx.varSorts.get(p) !== "array" && !ctx.varSorts.has(p)) {
            if (recordVarSort(ctx, p, "string")) changed = true;
          }
        }
        for (const a of node.args) {
          if (walkExpr(a)) changed = true;
        }
        break;
      }
      case "ArrowExpr": {
        const fn = normalizeCalleeName(node.fn);
        if (fn === "select" || fn === "store") {
          const p = flattenIdentifierPath(node.target);
          if (p && recordVarSort(ctx, p, "array")) changed = true;
        } else if (
          fn === "concat" ||
          fn === "startswith" ||
          fn === "prefixof" ||
          fn === "endswith" ||
          fn === "suffixof" ||
          fn === "contains" ||
          fn === "length" ||
          fn === "strlen"
        ) {
          const p = flattenIdentifierPath(node.target);
          if (p && recordVarSort(ctx, p, "string")) changed = true;
        } else if (isBitVectorFunctionName(fn)) {
          const p = flattenIdentifierPath(node.target);
          if (p && recordVarSort(ctx, p, "bv")) changed = true;
        }
        if (walkExpr(node.target)) changed = true;
        for (const a of node.args ?? []) {
          if (walkExpr(a)) changed = true;
        }
        break;
      }
      case "BinaryExpr": {
        if (walkExpr(node.left)) changed = true;
        if (walkExpr(node.right)) changed = true;
        if (node.op === "==" || node.op === "!=") {
          const ls = inferAstSort(ctx, node.left);
          const rs = inferAstSort(ctx, node.right);
          const lw = inferAstBvWidth(ctx, node.left);
          const rw = inferAstBvWidth(ctx, node.right);
          const lp = flattenIdentifierPath(node.left);
          const rp = flattenIdentifierPath(node.right);
          if ((ls === "string" || ls === "array" || ls === "bv") && rp && rs === "unknown") {
            if (recordVarSort(ctx, rp, ls, lw)) changed = true;
          }
          if ((rs === "string" || rs === "array" || rs === "bv") && lp && ls === "unknown") {
            if (recordVarSort(ctx, lp, rs, rw)) changed = true;
          }
        }
        if (node.op === "+") {
          const ls = inferAstSort(ctx, node.left);
          const rs = inferAstSort(ctx, node.right);
          const lp = flattenIdentifierPath(node.left);
          const rp = flattenIdentifierPath(node.right);
          if (ls === "string" && rp && rs === "unknown") {
            if (recordVarSort(ctx, rp, "string")) changed = true;
          }
          if (rs === "string" && lp && ls === "unknown") {
            if (recordVarSort(ctx, lp, "string")) changed = true;
          }
        }
        break;
      }
      case "UnaryExpr":
        if (walkExpr(node.operand)) changed = true;
        break;
      default:
        break;
    }
    return changed;
  };

  for (let pass = 0; pass < 8; pass++) {
    let anyChanged = false;
    for (const lit of lits) {
      if (walkExpr(lit.ast)) anyChanged = true;
    }
    if (!anyChanged) break;
  }
}

function getOrCreateStrConst(ctx: BranchContext, value: string): string {
  const existing = ctx.strConstVars.get(value);
  if (existing) return existing;
  const v = freshVar(ctx, "strc");
  ctx.strConstVars.set(value, v);
  ctx.varSorts.set(v, "string");
  assertLit(ctx, "strConst", [v, value], "custom");
  return v;
}

function getOrCreateBvConst(ctx: BranchContext, value: bigint | number, width: number): string {
  const mod = 1n << BigInt(width);
  const big = typeof value === "bigint" ? value : BigInt(Math.trunc(value));
  const norm = ((big % mod) + mod) % mod;
  const key = `${width}:${norm.toString()}`;
  const existing = ctx.bvConstVars.get(key);
  if (existing) return existing;
  const v = freshVar(ctx, "bvc");
  ctx.bvConstVars.set(key, v);
  ctx.varSorts.set(v, "bv");
  ctx.bvWidths.set(v, width);
  assertLit(ctx, "bvConst", [v, norm, width], "custom");
  return v;
}

function getOrCreateNumConst(ctx: BranchContext, value: number, isInteger: boolean): string {
  const key = `${isInteger ? "i" : "r"}:${value}`;
  const existing = ctx.numConstVars.get(key);
  if (existing) return existing;
  const v = freshVar(ctx, "num");
  ctx.numConstVars.set(key, v);
  ctx.varSorts.set(v, isInteger ? "int" : "real");
  if (isInteger) {
    assertLit(ctx, "integer", [v], "constraint");
  }
  assertLit(ctx, "bound", [v, "==", value], "constraint");
  return v;
}

function getOrCreateBoolConst(ctx: BranchContext, value: boolean): string {
  const existing = ctx.boolConstVars.get(value);
  if (existing) return existing;
  const v = freshVar(ctx, "boolc");
  ctx.boolConstVars.set(value, v);
  ctx.varSorts.set(v, "bool");
  assertLit(ctx, "integer", [v], "constraint");
  assertLit(ctx, "bound", [v, "==", value ? 1 : 0], "constraint");
  return v;
}

/**
 * Attempts to extract a linear combination `constant + sum(coeff_i * var_i)` from `node`,
 * lowering embedded non-arithmetic subterms (like `length(s)`, `a[i]`, `f(x)`) to interface variables.
 */
function tryExtractLinearExpr(
  ctx: BranchContext,
  node: SysML2ExprAst,
): { constant: number; coeffs: Map<string, number> } | null {
  const numConst = extractNumericConstant(node);
  if (numConst) {
    return { constant: numConst.value, coeffs: new Map() };
  }

  if (node.kind === "UnaryExpr") {
    if (node.op === "+") return tryExtractLinearExpr(ctx, node.operand);
    if (node.op === "-") {
      const inner = tryExtractLinearExpr(ctx, node.operand);
      if (!inner) return null;
      const coeffs = new Map<string, number>();
      for (const [k, v] of inner.coeffs) coeffs.set(k, -v);
      return { constant: -inner.constant, coeffs };
    }
    return null;
  }

  if (node.kind === "BinaryExpr") {
    if (node.op === "+" || node.op === "-") {
      if (node.op === "+" && inferAstSort(ctx, node) === "string") return null;
      const l = tryExtractLinearExpr(ctx, node.left);
      const r = tryExtractLinearExpr(ctx, node.right);
      if (!l || !r) return null;
      const sign = node.op === "+" ? 1 : -1;
      const coeffs = new Map(l.coeffs);
      for (const [k, v] of r.coeffs) {
        const next = (coeffs.get(k) ?? 0) + sign * v;
        if (Math.abs(next) < 1e-15) coeffs.delete(k);
        else coeffs.set(k, next);
      }
      return { constant: l.constant + sign * r.constant, coeffs };
    }
    if (node.op === "*") {
      const lc = extractNumericConstant(node.left);
      const rc = extractNumericConstant(node.right);
      if (lc) {
        const r = tryExtractLinearExpr(ctx, node.right);
        if (!r) return null;
        const coeffs = new Map<string, number>();
        if (lc.value !== 0) {
          for (const [k, v] of r.coeffs) coeffs.set(k, lc.value * v);
        }
        return { constant: lc.value * r.constant, coeffs };
      }
      if (rc) {
        const l = tryExtractLinearExpr(ctx, node.left);
        if (!l) return null;
        const coeffs = new Map<string, number>();
        if (rc.value !== 0) {
          for (const [k, v] of l.coeffs) coeffs.set(k, rc.value * v);
        }
        return { constant: rc.value * l.constant, coeffs };
      }
      return null; // Nonlinear variable * variable
    }
    if (node.op === "/") {
      const rc = extractNumericConstant(node.right);
      if (rc && rc.value !== 0) {
        const l = tryExtractLinearExpr(ctx, node.left);
        if (!l) return null;
        const coeffs = new Map<string, number>();
        for (const [k, v] of l.coeffs) coeffs.set(k, v / rc.value);
        return { constant: l.constant / rc.value, coeffs };
      }
      return null;
    }
    return null;
  }

  if (node.kind === "QuantityExpr" && !tryResolveQuantityAsIndex(node, ctx.db)) {
    const unitInfo = computeExactUnitScale(node.unitText, ctx.db);
    if (!unitInfo) return null;
    const inner = tryExtractLinearExpr(ctx, node.expr);
    if (!inner) return null;
    const scale = unitInfo.scale.toNumber();
    const coeffs = new Map<string, number>();
    for (const [k, v] of inner.coeffs) coeffs.set(k, v * scale);
    return { constant: inner.constant * scale, coeffs };
  }

  // Atomic leaf/term variable (Identifier, MemberExpr, CallExpr, IndexExpr, etc.)
  const v = lowerValueExpr(ctx, node);
  if (!v) return null;
  return { constant: 0, coeffs: new Map([[v, 1]]) };
}

function lowerLinearToVar(ctx: BranchContext, lin: { constant: number; coeffs: Map<string, number> }): string {
  if (lin.coeffs.size === 0) {
    return getOrCreateNumConst(ctx, lin.constant, Number.isInteger(lin.constant));
  }
  if (lin.coeffs.size === 1 && lin.constant === 0) {
    const [onlyVar, coeff] = Array.from(lin.coeffs.entries())[0]!;
    if (coeff === 1) return onlyVar;
  }
  const entries = Array.from(lin.coeffs.entries()).sort((a, b) => a[0].localeCompare(b[0]));
  const cacheKey = `${lin.constant}|${entries.map(([k, c]) => `${c}*${k}`).join("+")}`;
  const cached = ctx.linearExprCache.get(cacheKey);
  if (cached) return cached;

  const v = freshVar(ctx, "arith");
  ctx.linearExprCache.set(cacheKey, v);
  const coeffsObj: Record<string, number> = { [v]: -1 };
  for (const [k, c] of entries) {
    coeffsObj[k] = (coeffsObj[k] ?? 0) + c;
  }
  assertLit(ctx, "hyperplane", [{ coeffs: coeffsObj, op: "==", rhs: -lin.constant }], "constraint");
  return v;
}

function lowerCallAsBvValue(
  ctx: BranchContext,
  fnLower: string,
  args: readonly SysML2ExprAst[],
  expectedWidth?: number,
): string | null {
  if (fnLower === "bvconst") {
    if (args.length === 2) {
      const val = extractNumericConstant(args[0]!);
      const w = extractNumericConstant(args[1]!);
      if (val && w && w.isInteger && w.value >= 1) {
        return getOrCreateBvConst(ctx, Math.trunc(val.value), Math.trunc(w.value));
      }
    }
    return null;
  }

  const unaryOp = BV_UNARY_OP_MAP[fnLower];
  if (unaryOp) {
    if (args.length < 1 || args.length > 2) return null;
    const explicitW = args.length === 2 ? extractNumericConstant(args[1]!) : null;
    const w =
      explicitW && explicitW.isInteger
        ? Math.trunc(explicitW.value)
        : (expectedWidth ?? inferAstBvWidth(ctx, args[0]!));
    const srcVar = lowerValueExpr(ctx, args[0]!, "bv", w);
    if (!srcVar) return null;
    const res = freshVar(ctx, "bv");
    ctx.varSorts.set(res, "bv");
    if (w !== undefined) ctx.bvWidths.set(res, w);
    assertLit(ctx, unaryOp, w !== undefined ? [res, srcVar, w] : [res, srcVar], "custom");
    return res;
  }

  const binOp = BV_BIN_OP_MAP[fnLower];
  if (binOp) {
    if (args.length < 2) return null;
    const isBitwiseFoldable =
      fnLower === "bitand" ||
      fnLower === "bvand" ||
      fnLower === "bitor" ||
      fnLower === "bvor" ||
      fnLower === "bitxor" ||
      fnLower === "bvxor";
    if (args.length > 2 && !isBitwiseFoldable) return null;

    const w = expectedWidth ?? inferAstBvWidth(ctx, args[0]!) ?? inferAstBvWidth(ctx, args[1]!) ?? 32;

    let acc = lowerValueExpr(ctx, args[0]!, "bv", w);
    if (!acc) return null;
    for (let i = 1; i < args.length; i++) {
      const rhsVar = lowerValueExpr(ctx, args[i]!, "bv", w);
      if (!rhsVar) return null;
      const res = freshVar(ctx, "bv");
      ctx.varSorts.set(res, "bv");
      ctx.bvWidths.set(res, w);
      assertLit(ctx, binOp, [res, acc, rhsVar, w], "custom");
      acc = res;
    }
    return acc;
  }

  return null;
}

function lowerCallAsStringValue(ctx: BranchContext, fnLower: string, args: readonly SysML2ExprAst[]): string | null {
  if (fnLower === "concat" || fnLower === "strconcat") {
    if (args.length === 0) return getOrCreateStrConst(ctx, "");
    const partVars: string[] = [];
    for (const a of args) {
      const pv = lowerValueExpr(ctx, a, "string");
      if (!pv) return null;
      partVars.push(pv);
    }
    if (partVars.length === 1) return partVars[0]!;
    const res = freshVar(ctx, "concat");
    ctx.varSorts.set(res, "string");
    assertLit(ctx, "strConcat", [res, ...partVars], "custom");
    return res;
  }

  if (fnLower === "length" || fnLower === "strlen" || fnLower === "size") {
    if (args.length !== 1) return null;
    const target = args[0]!;
    if (target.kind === "SequenceExpr") {
      return getOrCreateNumConst(ctx, target.items.length, true);
    }
    const targetSort = inferAstSort(ctx, target);
    if (fnLower === "size" && targetSort !== "string") {
      // Unbounded McCarthy arrays do not track size; keep sound!
      return null;
    }
    const strVar = lowerValueExpr(ctx, target, "string");
    if (!strVar) return null;
    const lenVar = freshVar(ctx, "len");
    ctx.varSorts.set(lenVar, "int");
    assertLit(ctx, "strLen", [strVar, lenVar], "custom");
    assertLit(ctx, "integer", [lenVar], "constraint");
    return lenVar;
  }

  return null;
}

function lowerIndexSelect(ctx: BranchContext, target: SysML2ExprAst, index: SysML2ExprAst): string | null {
  const arrVar = lowerValueExpr(ctx, target, "array");
  const idxVar = lowerValueExpr(ctx, index, "int");
  if (!arrVar || !idxVar) return null;
  const selVar = freshVar(ctx, "sel");
  assertLit(ctx, "arraySelect", [selVar, arrVar, idxVar], "custom");
  return selVar;
}

function lowerCallAsArrayValue(ctx: BranchContext, fnLower: string, args: readonly SysML2ExprAst[]): string | null {
  if (fnLower === "select" || fnLower === "arrayselect") {
    if (args.length !== 2) return null;
    return lowerIndexSelect(ctx, args[0]!, args[1]!);
  }
  if (fnLower === "store" || fnLower === "arraystore") {
    if (args.length !== 3) return null;
    const baseArr = lowerValueExpr(ctx, args[0]!, "array");
    const idxVar = lowerValueExpr(ctx, args[1]!, "int");
    const valVar = lowerValueExpr(ctx, args[2]!);
    if (!baseArr || !idxVar || !valVar) return null;
    const resArr = freshVar(ctx, "store");
    ctx.varSorts.set(resArr, "array");
    assertLit(ctx, "arrayStore", [resArr, baseArr, idxVar, valVar], "custom");
    return resArr;
  }
  return null;
}

function lowerEufCall(ctx: BranchContext, rawCallee: string, args: readonly SysML2ExprAst[]): string | null {
  const fnLower = normalizeCalleeName(rawCallee);
  if (STANDARD_PURE_MATH_NAMES.has(fnLower)) {
    markUnmodeled(ctx, `Unmodeled interpreted math function '${rawCallee}'`);
    return null;
  }
  if (fnLower === "tostring" || fnLower === "substring" || fnLower === "replace" || fnLower === "indexof") {
    markUnmodeled(ctx, `Unmodeled interpreted string function '${rawCallee}'`);
    return null;
  }

  const argVars: string[] = [];
  for (const a of args) {
    const av = lowerValueExpr(ctx, a);
    if (!av) return null;
    argVars.push(av);
  }

  const cacheKey = `${rawCallee}(${argVars.join(",")})`;
  const cached = ctx.eufTermCache.get(cacheKey);
  if (cached) return cached;

  const resVar = freshVar(ctx, "euf");
  ctx.eufTermCache.set(cacheKey, resVar);
  assertLit(ctx, "funcApply", [resVar, rawCallee, argVars], "algebraic");
  return resVar;
}

/**
 * Lowers any value expression AST into an oracle variable/constant identifier,
 * returning `null` (and marking `ctx.hasUnmodeled`) if an unmodeled construct is encountered.
 */
function lowerValueExpr(
  ctx: BranchContext,
  node: SysML2ExprAst,
  expectedSort?: VarSort,
  expectedBvWidth?: number,
): string | null {
  switch (node.kind) {
    case "StringLiteral":
      return getOrCreateStrConst(ctx, node.value);
    case "BooleanLiteral":
      return getOrCreateBoolConst(ctx, node.value);
    case "NumberLiteral": {
      const c = extractNumericConstant(node);
      if (!c) {
        markUnmodeled(ctx, `Non-finite number literal`);
        return null;
      }
      if (expectedSort === "bv" && c.isInteger) {
        const w = expectedBvWidth ?? 32;
        return getOrCreateBvConst(ctx, Math.trunc(c.value), w);
      }
      return getOrCreateNumConst(ctx, c.value, c.isInteger);
    }
    case "Identifier":
    case "MemberExpr": {
      const path = flattenIdentifierPath(node);
      if (!path) {
        markUnmodeled(ctx, `Unsupported member expression '${formatSysML2Expr(node)}'`);
        return null;
      }
      if (expectedSort === "bv") {
        const w = expectedBvWidth ?? ctx.bvWidths.get(path);
        recordVarSort(ctx, path, "bv", w);
        if (w !== undefined) {
          assertLit(ctx, "bvDeclare", [path, w], "custom");
        }
      } else if (expectedSort === "int") {
        assertLit(ctx, "integer", [path], "constraint");
      }
      return path;
    }
    case "IndexExpr":
      return lowerIndexSelect(ctx, node.target, node.index);
    case "QuantityExpr": {
      const qIdx = tryResolveQuantityAsIndex(node, ctx.db);
      if (qIdx) {
        return lowerIndexSelect(ctx, qIdx.target, qIdx.index);
      }
      const lin = tryExtractLinearExpr(ctx, node);
      if (lin) return lowerLinearToVar(ctx, lin);
      markUnmodeled(ctx, `Unmodeled quantity expression '${formatSysML2Expr(node)}'`);
      return null;
    }
    case "SequenceExpr": {
      let arr = freshVar(ctx, "seq");
      ctx.varSorts.set(arr, "array");
      for (let i = 0; i < node.items.length; i++) {
        const itemVar = lowerValueExpr(ctx, node.items[i]!);
        if (!itemVar) return null;
        const idxVar = getOrCreateNumConst(ctx, i + 1, true); // KerML 1-based indexing
        const nextArr = freshVar(ctx, "seq");
        ctx.varSorts.set(nextArr, "array");
        assertLit(ctx, "arrayStore", [nextArr, arr, idxVar, itemVar], "custom");
        arr = nextArr;
      }
      return arr;
    }
    case "CallExpr": {
      const fnLower = normalizeCalleeName(node.callee);
      // Handle `a#(i)` when `cst-utils.ts` stripped `#` and `a` is an array variable
      if (node.args.length === 1 && ctx.varSorts.get(node.callee) === "array") {
        return lowerIndexSelect(ctx, { kind: "Identifier", name: node.callee }, node.args[0]!);
      }
      const strRes = lowerCallAsStringValue(ctx, fnLower, node.args);
      if (strRes) return strRes;
      const arrRes = lowerCallAsArrayValue(ctx, fnLower, node.args);
      if (arrRes) return arrRes;
      const bvRes = lowerCallAsBvValue(ctx, fnLower, node.args, expectedBvWidth);
      if (bvRes) return bvRes;

      if (STRING_VALUE_NAMES.has(fnLower) || ARRAY_OP_NAMES.has(fnLower) || isBitVectorFunctionName(fnLower)) {
        markUnmodeled(ctx, `Unsupported arity/arguments for '${node.callee}'`);
        return null;
      }
      return lowerEufCall(ctx, node.callee, node.args);
    }
    case "ArrowExpr": {
      if (node.lambda) {
        markUnmodeled(ctx, `Collection lambda '->${node.fn}' is not modeled`);
        return null;
      }
      const fnLower = normalizeCalleeName(node.fn);
      const combinedArgs = [node.target, ...(node.args ?? [])];
      const strRes = lowerCallAsStringValue(ctx, fnLower, combinedArgs);
      if (strRes) return strRes;
      const arrRes = lowerCallAsArrayValue(ctx, fnLower, combinedArgs);
      if (arrRes) return arrRes;
      const bvRes = lowerCallAsBvValue(ctx, fnLower, combinedArgs, expectedBvWidth);
      if (bvRes) return bvRes;

      if (STRING_VALUE_NAMES.has(fnLower) || ARRAY_OP_NAMES.has(fnLower) || isBitVectorFunctionName(fnLower)) {
        markUnmodeled(ctx, `Unsupported arrow operation '->${node.fn}'`);
        return null;
      }
      return lowerEufCall(ctx, node.fn, combinedArgs);
    }
    case "UnaryExpr": {
      const numC = extractNumericConstant(node);
      if (numC) {
        if (expectedSort === "bv" && numC.isInteger) {
          return getOrCreateBvConst(ctx, Math.trunc(numC.value), expectedBvWidth ?? 32);
        }
        return getOrCreateNumConst(ctx, numC.value, numC.isInteger);
      }
      if (node.op === "-" || node.op === "+") {
        const lin = tryExtractLinearExpr(ctx, node);
        if (lin) return lowerLinearToVar(ctx, lin);
      }
      markUnmodeled(ctx, `Unmodeled unary value expression '${formatSysML2Expr(node)}'`);
      return null;
    }
    case "BinaryExpr": {
      if (node.op === "+" && (expectedSort === "string" || inferAstSort(ctx, node) === "string")) {
        return lowerCallAsStringValue(ctx, "concat", [node.left, node.right]);
      }
      if (node.op === "+" || node.op === "-" || node.op === "*" || node.op === "/") {
        const lin = tryExtractLinearExpr(ctx, node);
        if (lin) return lowerLinearToVar(ctx, lin);
      }
      markUnmodeled(ctx, `Unmodeled binary value expression '${formatSysML2Expr(node)}'`);
      return null;
    }
    default:
      markUnmodeled(ctx, `Unmodeled expression kind '${node.kind}'`);
      return null;
  }
}

function assertLinearComparison(
  ctx: BranchContext,
  op: "<=" | "<" | ">=" | ">" | "==" | "!=",
  lin: { constant: number; coeffs: Map<string, number> },
): void {
  if (lin.coeffs.size === 0) {
    const val = lin.constant;
    const holds =
      op === "=="
        ? Math.abs(val) <= 1e-12
        : op === "!="
          ? Math.abs(val) > 1e-12
          : op === "<="
            ? val <= 1e-12
            : op === "<"
              ? val < -1e-12
              : op === ">="
                ? val >= -1e-12
                : val > 1e-12;
    if (!holds) {
      ctx.immediateUnsatReason = `Constant arithmetic comparison ${val} ${op} 0 is false.`;
    }
    return;
  }

  if (lin.coeffs.size === 1) {
    const [varName, rawCoeff] = Array.from(lin.coeffs.entries())[0]!;
    const rhs = -lin.constant / rawCoeff;
    let effOp = op;
    if (rawCoeff < 0 && (op === "<" || op === "<=" || op === ">" || op === ">=")) {
      effOp = reverseOrderingOp(op);
    }
    assertLit(ctx, "bound", [varName, effOp, rhs], "constraint");
    return;
  }

  if (lin.coeffs.size === 2 && lin.constant === 0 && (op === "==" || op === "!=")) {
    const entries = Array.from(lin.coeffs.entries());
    const [vA, cA] = entries[0]!;
    const [vB, cB] = entries[1]!;
    if (Math.abs(cA + cB) <= 1e-12 && Math.abs(Math.abs(cA) - 1) <= 1e-12) {
      if (op === "==") {
        assertLit(ctx, "equal", [vA, vB], "algebraic");
        assertLit(ctx, "hyperplane", [{ coeffs: { [vA]: 1, [vB]: -1 }, op: "==", rhs: 0 }], "constraint");
      } else {
        assertLit(ctx, "notEqual", [vA, vB], "algebraic");
      }
      return;
    }
  }

  if (op === "!=") {
    const diffVar = freshVar(ctx, "diff");
    const coeffsObj: Record<string, number> = { [diffVar]: -1 };
    for (const [k, c] of lin.coeffs) coeffsObj[k] = c;
    assertLit(ctx, "hyperplane", [{ coeffs: coeffsObj, op: "==", rhs: -lin.constant }], "constraint");
    assertLit(ctx, "bound", [diffVar, "!=", 0], "constraint");
    return;
  }

  const coeffsObj: Record<string, number> = {};
  for (const [k, c] of lin.coeffs) coeffsObj[k] = c;
  assertLit(ctx, "hyperplane", [{ coeffs: coeffsObj, op, rhs: -lin.constant }], "constraint");
}

function lowerComparisonAtom(
  ctx: BranchContext,
  rawOp: ComparisonOp,
  lhs: SysML2ExprAst,
  rhs: SysML2ExprAst,
  negated: boolean,
): void {
  const op = negated ? flipComparisonOp(rawOp) : rawOp;
  const ls = inferAstSort(ctx, lhs);
  const rs = inferAstSort(ctx, rhs);

  // 1. Equality / Disequality
  if (op === "==" || op === "!=") {
    if (ls === "string" || rs === "string") {
      if ((ls !== "unknown" && ls !== "string") || (rs !== "unknown" && rs !== "string")) {
        markUnmodeled(ctx, `Cross-sort string comparison '${formatSysML2Expr(lhs)} ${op} ${formatSysML2Expr(rhs)}'`);
        return;
      }
      const vL = lowerValueExpr(ctx, lhs, "string");
      const vR = lowerValueExpr(ctx, rhs, "string");
      if (!vL || !vR) return;
      assertLit(ctx, op === "==" ? "strEq" : "strNeq", [vL, vR], "custom");
      assertLit(ctx, op === "==" ? "equal" : "notEqual", [vL, vR], "algebraic");
      return;
    }

    if (ls === "array" || rs === "array") {
      if ((ls !== "unknown" && ls !== "array") || (rs !== "unknown" && rs !== "array")) {
        markUnmodeled(ctx, `Cross-sort array comparison '${formatSysML2Expr(lhs)} ${op} ${formatSysML2Expr(rhs)}'`);
        return;
      }
      const vL = lowerValueExpr(ctx, lhs, "array");
      const vR = lowerValueExpr(ctx, rhs, "array");
      if (!vL || !vR) return;
      assertLit(ctx, op === "==" ? "arrayEq" : "arrayNeq", [vL, vR], "custom");
      assertLit(ctx, op === "==" ? "equal" : "notEqual", [vL, vR], "algebraic");
      return;
    }

    if (ls === "bv" || rs === "bv") {
      const w = inferAstBvWidth(ctx, lhs) ?? inferAstBvWidth(ctx, rhs) ?? 32;
      const lc = extractNumericConstant(lhs);
      const rc = extractNumericConstant(rhs);
      const maxBv = Number((1n << BigInt(w)) - 1n);

      if (rc && rc.isInteger && (rc.value < 0 || rc.value > maxBv)) {
        const vL = lowerValueExpr(ctx, lhs, "bv", w);
        if (!vL) return;
        assertLit(ctx, "bound", [vL, op, rc.value], "constraint");
        return;
      }
      if (lc && lc.isInteger && (lc.value < 0 || lc.value > maxBv)) {
        const vR = lowerValueExpr(ctx, rhs, "bv", w);
        if (!vR) return;
        assertLit(ctx, "bound", [vR, op, lc.value], "constraint");
        return;
      }

      const vL = lowerValueExpr(ctx, lhs, "bv", w);
      const vR = lowerValueExpr(ctx, rhs, "bv", w);
      if (!vL || !vR) return;
      assertLit(ctx, op === "==" ? "bvEq" : "bvNeq", [vL, vR], "custom");
      assertLit(ctx, op === "==" ? "equal" : "notEqual", [vL, vR], "algebraic");
      return;
    }

    // Numeric / Linear arithmetic equality or disequality
    const lin = tryExtractLinearExpr(ctx, { kind: "BinaryExpr", op: "-", left: lhs, right: rhs });
    if (lin) {
      assertLinearComparison(ctx, op, lin);
      return;
    }

    // General EUF / untyped value equality
    const vL = lowerValueExpr(ctx, lhs);
    const vR = lowerValueExpr(ctx, rhs);
    if (!vL || !vR) return;
    assertLit(ctx, op === "==" ? "equal" : "notEqual", [vL, vR], "algebraic");
    return;
  }

  // 2. Ordering comparisons (<, <=, >, >=)
  if (ls === "string" || rs === "string" || ls === "array" || rs === "array") {
    markUnmodeled(ctx, `Ordering '${op}' on non-numeric sort is not modeled`);
    return;
  }

  if (ls === "bv" || rs === "bv") {
    const w = inferAstBvWidth(ctx, lhs) ?? inferAstBvWidth(ctx, rhs) ?? 32;
    const lc = extractNumericConstant(lhs);
    const rc = extractNumericConstant(rhs);
    const maxBv = Number((1n << BigInt(w)) - 1n);

    if (rc && rc.isInteger) {
      const vL = lowerValueExpr(ctx, lhs, "bv", w);
      if (!vL) return;
      assertLit(ctx, "bound", [vL, op, rc.value], "constraint");
      if (rc.value >= 0 && rc.value <= maxBv) {
        const cVar = getOrCreateBvConst(ctx, Math.trunc(rc.value), w);
        if (op === "<") assertLit(ctx, "bvUlt", [vL, cVar, w], "custom");
        else if (op === "<=") assertLit(ctx, "bvUle", [vL, cVar, w], "custom");
        else if (op === ">") assertLit(ctx, "bvUlt", [cVar, vL, w], "custom");
        else if (op === ">=") assertLit(ctx, "bvUle", [cVar, vL, w], "custom");
      }
      return;
    }
    if (lc && lc.isInteger) {
      const vR = lowerValueExpr(ctx, rhs, "bv", w);
      if (!vR) return;
      assertLit(ctx, "bound", [vR, reverseOrderingOp(op), lc.value], "constraint");
      if (lc.value >= 0 && lc.value <= maxBv) {
        const cVar = getOrCreateBvConst(ctx, Math.trunc(lc.value), w);
        if (op === "<") assertLit(ctx, "bvUlt", [cVar, vR, w], "custom");
        else if (op === "<=") assertLit(ctx, "bvUle", [cVar, vR, w], "custom");
        else if (op === ">") assertLit(ctx, "bvUlt", [vR, cVar, w], "custom");
        else if (op === ">=") assertLit(ctx, "bvUle", [vR, cVar, w], "custom");
      }
      return;
    }

    const vL = lowerValueExpr(ctx, lhs, "bv", w);
    const vR = lowerValueExpr(ctx, rhs, "bv", w);
    if (!vL || !vR) return;
    if (op === "<") assertLit(ctx, "bvUlt", [vL, vR, w], "custom");
    else if (op === "<=") assertLit(ctx, "bvUle", [vL, vR, w], "custom");
    else if (op === ">") assertLit(ctx, "bvUlt", [vR, vL, w], "custom");
    else if (op === ">=") assertLit(ctx, "bvUle", [vR, vL, w], "custom");
    return;
  }

  const lin = tryExtractLinearExpr(ctx, { kind: "BinaryExpr", op: "-", left: lhs, right: rhs });
  if (lin) {
    assertLinearComparison(ctx, op, lin);
    return;
  }

  markUnmodeled(ctx, `Nonlinear or unmodeled comparison '${formatSysML2Expr(lhs)} ${op} ${formatSysML2Expr(rhs)}'`);
}

function lowerPredicateCallAtom(
  ctx: BranchContext,
  rawCallee: string,
  args: readonly SysML2ExprAst[],
  negated: boolean,
): void {
  const fnLower = normalizeCalleeName(rawCallee);

  // String predicates
  if (fnLower === "startswith" || fnLower === "prefixof" || fnLower === "strprefixof") {
    if (args.length !== 2) {
      markUnmodeled(ctx, `'${rawCallee}' expects 2 arguments`);
      return;
    }
    const prefixAst = fnLower === "startswith" ? args[1]! : args[0]!;
    const strAst = fnLower === "startswith" ? args[0]! : args[1]!;
    const pVar = lowerValueExpr(ctx, prefixAst, "string");
    const sVar = lowerValueExpr(ctx, strAst, "string");
    if (!pVar || !sVar) return;
    assertLit(ctx, "strPrefixOf", [pVar, sVar], "custom", negated);
    return;
  }

  if (fnLower === "endswith" || fnLower === "suffixof" || fnLower === "strsuffixof") {
    if (args.length !== 2) {
      markUnmodeled(ctx, `'${rawCallee}' expects 2 arguments`);
      return;
    }
    const suffixAst = fnLower === "endswith" ? args[1]! : args[0]!;
    const strAst = fnLower === "endswith" ? args[0]! : args[1]!;
    const sfxVar = lowerValueExpr(ctx, suffixAst, "string");
    const sVar = lowerValueExpr(ctx, strAst, "string");
    if (!sfxVar || !sVar) return;
    assertLit(ctx, "strSuffixOf", [sfxVar, sVar], "custom", negated);
    return;
  }

  if (fnLower === "contains" || fnLower === "strcontains") {
    if (args.length !== 2) {
      markUnmodeled(ctx, `'${rawCallee}' expects 2 arguments`);
      return;
    }
    const hVar = lowerValueExpr(ctx, args[0]!, "string");
    const nVar = lowerValueExpr(ctx, args[1]!, "string");
    if (!hVar || !nVar) return;
    assertLit(ctx, "strContains", [hVar, nVar], "custom", negated);
    return;
  }

  if (fnLower === "streq" || fnLower === "strneq") {
    if (args.length !== 2) {
      markUnmodeled(ctx, `'${rawCallee}' expects 2 arguments`);
      return;
    }
    const aVar = lowerValueExpr(ctx, args[0]!, "string");
    const bVar = lowerValueExpr(ctx, args[1]!, "string");
    if (!aVar || !bVar) return;
    const isEq = (fnLower === "streq") !== negated;
    assertLit(ctx, isEq ? "strEq" : "strNeq", [aVar, bVar], "custom");
    assertLit(ctx, isEq ? "equal" : "notEqual", [aVar, bVar], "algebraic");
    return;
  }

  if (fnLower === "strconst" && args.length === 2) {
    if (negated) {
      markUnmodeled(ctx, `Negated strConst is not supported`);
      return;
    }
    const vPath = flattenIdentifierPath(args[0]!);
    if (vPath && args[1]!.kind === "StringLiteral") {
      ctx.varSorts.set(vPath, "string");
      assertLit(ctx, "strConst", [vPath, args[1]!.value], "custom");
      return;
    }
  }

  if (fnLower === "arrayeq" || fnLower === "arrayneq") {
    if (args.length !== 2) {
      markUnmodeled(ctx, `'${rawCallee}' expects 2 arguments`);
      return;
    }
    const aVar = lowerValueExpr(ctx, args[0]!, "array");
    const bVar = lowerValueExpr(ctx, args[1]!, "array");
    if (!aVar || !bVar) return;
    const isEq = (fnLower === "arrayeq") !== negated;
    assertLit(ctx, isEq ? "arrayEq" : "arrayNeq", [aVar, bVar], "custom");
    assertLit(ctx, isEq ? "equal" : "notEqual", [aVar, bVar], "algebraic");
    return;
  }

  // BitVector predicates
  if (fnLower === "bvdeclare") {
    if (negated || args.length !== 2) {
      markUnmodeled(ctx, `Invalid or negated bvDeclare`);
      return;
    }
    const vPath = flattenIdentifierPath(args[0]!);
    const wConst = extractNumericConstant(args[1]!);
    if (!vPath || !wConst || !wConst.isInteger || wConst.value < 1) {
      markUnmodeled(ctx, `bvDeclare requires (identifier, positive integer width)`);
      return;
    }
    const w = Math.trunc(wConst.value);
    ctx.varSorts.set(vPath, "bv");
    ctx.bvWidths.set(vPath, w);
    assertLit(ctx, "bvDeclare", [vPath, w], "custom");
    return;
  }

  if (fnLower === "bvconst" && args.length === 3) {
    if (negated) {
      markUnmodeled(ctx, `Negated bvConst declaration is not supported`);
      return;
    }
    const vPath = flattenIdentifierPath(args[0]!);
    const valConst = extractNumericConstant(args[1]!);
    const wConst = extractNumericConstant(args[2]!);
    if (!vPath || !valConst || !valConst.isInteger || !wConst || !wConst.isInteger || wConst.value < 1) {
      markUnmodeled(ctx, `Invalid bvConst predicate`);
      return;
    }
    const w = Math.trunc(wConst.value);
    ctx.varSorts.set(vPath, "bv");
    ctx.bvWidths.set(vPath, w);
    assertLit(ctx, "bvConst", [vPath, BigInt(Math.trunc(valConst.value)), w], "custom");
    return;
  }

  if (fnLower === "bveq" || fnLower === "bvneq") {
    if (args.length !== 2) {
      markUnmodeled(ctx, `'${rawCallee}' expects 2 arguments`);
      return;
    }
    const w = inferAstBvWidth(ctx, args[0]!) ?? inferAstBvWidth(ctx, args[1]!) ?? 32;
    const aVar = lowerValueExpr(ctx, args[0]!, "bv", w);
    const bVar = lowerValueExpr(ctx, args[1]!, "bv", w);
    if (!aVar || !bVar) return;
    const isEq = (fnLower === "bveq") !== negated;
    assertLit(ctx, isEq ? "bvEq" : "bvNeq", [aVar, bVar], "custom");
    assertLit(ctx, isEq ? "equal" : "notEqual", [aVar, bVar], "algebraic");
    return;
  }

  const bvCmp = BV_CMP_OP_MAP[fnLower];
  if (bvCmp) {
    if (args.length < 2 || args.length > 3) {
      markUnmodeled(ctx, `'${rawCallee}' expects 2 or 3 arguments`);
      return;
    }
    const explicitW = args.length === 3 ? extractNumericConstant(args[2]!) : null;
    if (args.length === 3 && (!explicitW || !explicitW.isInteger || explicitW.value < 1)) {
      markUnmodeled(ctx, `Invalid width in '${rawCallee}'`);
      return;
    }
    const w = explicitW
      ? Math.trunc(explicitW.value)
      : (inferAstBvWidth(ctx, args[0]!) ?? inferAstBvWidth(ctx, args[1]!) ?? 32);
    const aVar = lowerValueExpr(ctx, args[0]!, "bv", w);
    const bVar = lowerValueExpr(ctx, args[1]!, "bv", w);
    if (!aVar || !bVar) return;
    const lhsVar = bvCmp.swap ? bVar : aVar;
    const rhsVar = bvCmp.swap ? aVar : bVar;
    assertLit(ctx, bvCmp.op, [lhsVar, rhsVar, w], "custom", negated);
    return;
  }

  if (
    STANDARD_PURE_MATH_NAMES.has(fnLower) ||
    isBitVectorFunctionName(fnLower) ||
    STRING_VALUE_NAMES.has(fnLower) ||
    ARRAY_OP_NAMES.has(fnLower)
  ) {
    markUnmodeled(ctx, `Unmodeled predicate call '${rawCallee}'`);
    return;
  }

  // Uninterpreted boolean predicate `P(x)` -> funcApply(res, "P", [x]) + res == 1 (or 0 if negated)
  const eufRes = lowerEufCall(ctx, rawCallee, args);
  if (!eufRes) return;
  assertLit(ctx, "integer", [eufRes], "constraint");
  assertLit(ctx, "bound", [eufRes, "==", negated ? 0 : 1], "constraint");
}

function lowerAtom(ctx: BranchContext, lit: DnfLit): void {
  const { ast, negated } = lit;
  if (ast.kind === "BooleanLiteral") {
    const holds = negated ? !ast.value : ast.value;
    if (!holds) {
      ctx.immediateUnsatReason = "Boolean literal false in branch.";
    }
    return;
  }

  if (ast.kind === "Identifier" || ast.kind === "MemberExpr") {
    const path = flattenIdentifierPath(ast);
    if (!path) {
      markUnmodeled(ctx, `Unmodeled boolean member expression`);
      return;
    }
    assertLit(ctx, "integer", [path], "constraint");
    assertLit(ctx, "bound", [path, "==", negated ? 0 : 1], "constraint");
    return;
  }

  if (ast.kind === "BinaryExpr") {
    if (ast.op === "==" || ast.op === "!=" || ast.op === "<" || ast.op === "<=" || ast.op === ">" || ast.op === ">=") {
      lowerComparisonAtom(ctx, ast.op, ast.left, ast.right, negated);
      return;
    }
    markUnmodeled(ctx, `Unmodeled boolean operator '${ast.op}'`);
    return;
  }

  if (ast.kind === "CallExpr") {
    lowerPredicateCallAtom(ctx, ast.callee, ast.args, negated);
    return;
  }

  if (ast.kind === "ArrowExpr") {
    if (ast.lambda) {
      markUnmodeled(ctx, `Collection lambda '->${ast.fn}' is not modeled`);
      return;
    }
    lowerPredicateCallAtom(ctx, ast.fn, [ast.target, ...(ast.args ?? [])], negated);
    return;
  }

  markUnmodeled(ctx, `Unmodeled AST node '${ast.kind}'`);
}

function seedNarrowedRanges(
  ctx: BranchContext,
  ast: SysML2ExprAst,
  narrowedRanges?: Map<string, PropagatedDomain>,
): void {
  if (!narrowedRanges || narrowedRanges.size === 0) return;
  const referenced = collectExpressionIdentifiers(ast);
  for (const varName of referenced) {
    const dom = narrowedRanges.get(varName);
    if (!dom) continue;
    if (dom.kind === "empty") {
      ctx.immediateUnsatReason = `Variable '${varName}' has an empty pre-propagated domain.`;
      return;
    }
    if (dom.kind === "int") {
      assertLit(ctx, "integer", [varName], "constraint");
      if (dom.lo !== null) assertLit(ctx, "bound", [varName, ">=", Number(dom.lo)], "constraint");
      if (dom.hi !== null) assertLit(ctx, "bound", [varName, "<=", Number(dom.hi)], "constraint");
    } else if (dom.kind === "real") {
      const loNum = dom.lo.kind === "fin" ? dom.lo.value.toNumber() : -Infinity;
      const hiNum = dom.hi.kind === "fin" ? dom.hi.value.toNumber() : Infinity;
      if (Number.isFinite(loNum)) assertLit(ctx, "bound", [varName, ">=", loNum], "constraint");
      if (Number.isFinite(hiNum)) assertLit(ctx, "bound", [varName, "<=", hiNum], "constraint");
    } else if (dom.kind === "bool") {
      assertLit(ctx, "integer", [varName], "constraint");
      assertLit(ctx, "bound", [varName, ">=", 0], "constraint");
      assertLit(ctx, "bound", [varName, "<=", 1], "constraint");
      if (!dom.canBeTrue && !dom.canBeFalse) {
        ctx.immediateUnsatReason = `Boolean variable '${varName}' has an empty domain.`;
        return;
      }
      if (dom.canBeTrue && !dom.canBeFalse) {
        assertLit(ctx, "bound", [varName, "==", 1], "constraint");
      } else if (!dom.canBeTrue && dom.canBeFalse) {
        assertLit(ctx, "bound", [varName, "==", 0], "constraint");
      }
    } else if (dom.kind === "enum") {
      if (dom.literals.size === 0) {
        ctx.immediateUnsatReason = `Enumeration variable '${varName}' has an empty domain.`;
        return;
      }
    }
  }
}

function buildWitness(ctx: BranchContext, models: Record<string, unknown> | undefined): Record<string, SysML2Value> {
  const witness: Record<string, SysML2Value> = {};
  if (!models) return witness;

  const strModel = models["StringTheoryOracle"] as Record<string, unknown> | undefined;
  const bvModel = models["BitVectorTheoryOracle"] as Record<string, unknown> | undefined;
  const arithModel = models["ConstraintTheoryOracle"] as Record<string, unknown> | undefined;
  const arrModel = models["ArrayTheoryOracle"] as Record<string, unknown> | undefined;

  const isUserVar = (name: string): boolean => !name.startsWith("__");

  if (bvModel) {
    for (const [k, v] of Object.entries(bvModel)) {
      if (!isUserVar(k) || typeof v !== "bigint") continue;
      witness[k] = { kind: "integer", value: v };
    }
  }
  if (strModel) {
    for (const [k, v] of Object.entries(strModel)) {
      if (!isUserVar(k) || k in witness) continue;
      if (typeof v === "string") {
        witness[k] = { kind: "string", value: v };
      } else if (typeof v === "number" && Number.isFinite(v)) {
        witness[k] = fromJsNumber(v);
      }
    }
  }
  if (arithModel) {
    for (const [k, v] of Object.entries(arithModel)) {
      if (!isUserVar(k) || k in witness) continue;
      if (typeof v === "number" && Number.isFinite(v)) {
        witness[k] = ctx.varSorts.get(k) === "bool" ? { kind: "boolean", value: v !== 0 } : fromJsNumber(v);
      }
    }
  }
  if (arrModel) {
    for (const [k, v] of Object.entries(arrModel)) {
      if (!isUserVar(k) || k in witness) continue;
      if (typeof v === "number" && Number.isFinite(v)) {
        witness[k] = fromJsNumber(v);
      } else if (typeof v === "string") {
        witness[k] = { kind: "string", value: v };
      }
    }
  }
  return witness;
}

function collectOracleNames(ctx: BranchContext): string[] {
  const names = new Set<string>(ctx.usedOracles);
  for (const name of ctx.coordinator.getAffectedOracleNames()) {
    names.add(name);
  }
  return Array.from(names).sort();
}

/**
 * Solves a SysML v2 / KerML multi-theory constraint using the Nelson-Oppen
 * `SemanticTheoryCoordinator` over strings, arrays, bit-vectors, linear arithmetic, and EUF.
 */
export function solveSysmlMultiTheoryConstraint(
  db: QueryDB | undefined,
  ast: SysML2ExprAst,
  scopeSym?: SymbolEntry,
  narrowedRanges?: Map<string, PropagatedDomain>,
): MultiTheorySolveResult {
  if (!containsMultiTheoryConstruct(ast, db, scopeSym)) {
    return {
      handled: false,
      status: "unknown",
      reason: "No multi-theory constructs detected in constraint.",
      oracleUsed: [],
    };
  }

  const dnf = expandToDnf(ast, false);
  if (dnf.branches.length === 0 && !dnf.truncated) {
    return {
      handled: true,
      status: "unsatisfiable",
      reason: "Boolean expansion yielded zero feasible branches.",
      oracleUsed: [],
    };
  }

  const allOracles = new Set<string>();
  const unsatReasons: string[] = [];
  const unknownReasons: string[] = [];
  let hasUnknownBranch = dnf.truncated;

  if (dnf.truncated) {
    unknownReasons.push(`DNF branch limit (${MAX_DNF_BRANCHES}) exceeded.`);
  }

  for (const branch of dnf.branches) {
    const ctx = createBranchContext(db, scopeSym);
    inferBranchSorts(ctx, branch, narrowedRanges);
    seedNarrowedRanges(ctx, ast, narrowedRanges);

    if (!ctx.immediateUnsatReason) {
      for (const lit of branch) {
        lowerAtom(ctx, lit);
        if (ctx.immediateUnsatReason) break;
      }
    }

    if (ctx.immediateUnsatReason) {
      for (const o of collectOracleNames(ctx)) allOracles.add(o);
      unsatReasons.push(ctx.immediateUnsatReason);
      continue;
    }

    const satRes = ctx.coordinator.checkSat();
    const branchOracles = collectOracleNames(ctx);
    for (const o of branchOracles) allOracles.add(o);

    if (satRes.status === "UNSAT") {
      // Weakening soundness: skipping unmodeled conjuncts cannot fabricate a conflict.
      unsatReasons.push(satRes.conflict?.explanation ?? "Multi-theory contradiction detected.");
      continue;
    }

    if (satRes.status === "UNKNOWN" || ctx.hasUnmodeled) {
      hasUnknownBranch = true;
      if (ctx.hasUnmodeled) {
        unknownReasons.push(...ctx.unmodeledReasons);
      } else if (satRes.reason) {
        unknownReasons.push(satRes.reason);
      }
      continue;
    }

    return {
      handled: true,
      status: "satisfiable",
      witness: buildWitness(ctx, satRes.models),
      oracleUsed: branchOracles,
    };
  }

  if (!hasUnknownBranch && unsatReasons.length > 0) {
    return {
      handled: true,
      status: "unsatisfiable",
      reason: unsatReasons.join(" | "),
      oracleUsed: Array.from(allOracles).sort(),
    };
  }

  return {
    handled: true,
    status: "unknown",
    reason: unknownReasons[0] ?? "Multi-theory satisfiability could not be decided completely.",
    oracleUsed: Array.from(allOracles).sort(),
  };
}
