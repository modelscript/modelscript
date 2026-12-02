// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/ampl — Shared Expression & SourceRange Bridge for Formal Verification.
 *
 * Bridges AMPL AST (`AmplExpr`) and flat instantiated expressions (`FlatExpression`)
 * to `@modelscript/runtime`'s `ExprNode`, `Interval`, and outward-rounded interval arithmetic.
 */

import {
  Hc4Contractor,
  Interval,
  NumericalInterval,
  ivAdd,
  ivMul,
  outwardRoundInterval,
  type ExprNode,
} from "@modelscript/runtime";
import type { AmplExpr, AmplModel, FlatExpression, InstantiatedVar, SourceRange } from "../types.js";

/**
 * Strips any `[...]` index suffix from an instantiated symbol name to get its base declaration name.
 */
export function stripIndexSuffix(name: string): string {
  const idx = name.indexOf("[");
  return idx >= 0 ? name.slice(0, idx) : name;
}

/**
 * Resolves the `SourceRange` of an instantiated constraint from the source `AmplModel`.
 */
export function findConstraintSourceRange(conName: string, model?: AmplModel): SourceRange | undefined {
  if (!model) return undefined;
  const direct = model.constraints.get(conName);
  if (direct) return direct.range ?? direct.nameRange;
  const base = stripIndexSuffix(conName);
  const decl = model.constraints.get(base);
  return decl ? (decl.range ?? decl.nameRange) : undefined;
}

/**
 * Resolves the `SourceRange` of an instantiated variable from the source `AmplModel`.
 */
export function findVarSourceRange(varObj: InstantiatedVar, model?: AmplModel): SourceRange | undefined {
  if (!model) return undefined;
  const decl = model.vars.get(varObj.baseName) ?? model.vars.get(stripIndexSuffix(varObj.name));
  return decl ? (decl.range ?? decl.nameRange) : undefined;
}

/**
 * Resolves the `SourceRange` of an instantiated objective from the source `AmplModel`.
 */
export function findObjectiveSourceRange(objName: string, model?: AmplModel): SourceRange | undefined {
  if (!model) return undefined;
  const direct = model.objectives.get(objName);
  if (direct) return direct.range ?? direct.nameRange;
  const base = stripIndexSuffix(objName);
  const decl = model.objectives.get(base);
  return decl ? (decl.range ?? decl.nameRange) : undefined;
}

/**
 * Converts a `SourceRange` into a `DiagnosticItem` `relatedInformation` entry.
 */
export function rangeToRelatedInfo(
  message: string,
  range?: SourceRange,
): {
  message: string;
  line?: number | undefined;
  col?: number | undefined;
  endLine?: number | undefined;
  endCol?: number | undefined;
  startOffset?: number | undefined;
  endOffset?: number | undefined;
} {
  if (!range) return { message };
  return {
    message,
    line: range.start.line,
    col: range.start.column,
    endLine: range.end.line,
    endCol: range.end.column,
    startOffset: range.start.offset,
    endOffset: range.end.offset,
  };
}

/**
 * Resolves an `AmplExpr` variable/subscript node name.
 */
export function resolveAmplVarName(expr: AmplExpr): string | null {
  if (expr.kind === "identifier") return expr.name;
  if (expr.kind === "subscript") {
    const idxStr = expr.indices
      .map((i) => {
        if (i.kind === "number") return String(i.value);
        if (i.kind === "string") return i.value;
        if (i.kind === "identifier") return i.name;
        return "?";
      })
      .join(",");
    return `${expr.name}[${idxStr}]`;
  }
  return null;
}

/**
 * Converts an `AmplExpr` AST node into an `Hc4Contractor` `ExprNode`.
 * Returns `null` if the expression contains unsupported constructs (e.g. unrolled reductions).
 */
export function amplExprToHc4Node(expr: AmplExpr): ExprNode | null {
  switch (expr.kind) {
    case "number":
      return { kind: "const", value: expr.value };
    case "identifier":
      return { kind: "var", name: expr.name };
    case "subscript": {
      const name = resolveAmplVarName(expr);
      return name ? { kind: "var", name } : null;
    }
    case "unary": {
      const child = amplExprToHc4Node(expr.expr);
      if (!child) return null;
      if (expr.op === "-") return { kind: "neg", child };
      if (expr.op === "+") return child;
      return null;
    }
    case "binary": {
      const left = amplExprToHc4Node(expr.left);
      const right = amplExprToHc4Node(expr.right);
      if (!left || !right) return null;
      switch (expr.op) {
        case "+":
          return { kind: "add", left, right };
        case "-":
          return { kind: "sub", left, right };
        case "*":
          return { kind: "mul", left, right };
        case "/":
          return { kind: "div", left, right };
        case "^":
        case "**":
          return { kind: "pow", left, right };
        default:
          return null;
      }
    }
    case "call": {
      const args: ExprNode[] = [];
      for (const a of expr.args) {
        const converted = amplExprToHc4Node(a);
        if (!converted) return null;
        args.push(converted);
      }
      const fn = expr.fn.toLowerCase();
      if (fn === "sqr" && args[0]) return { kind: "sqr", child: args[0] };
      if (fn === "sqrt" && args[0]) return { kind: "sqrt", child: args[0] };
      if (fn === "sin" && args[0]) return { kind: "sin", child: args[0] };
      if (fn === "cos" && args[0]) return { kind: "cos", child: args[0] };
      return { kind: "call", fn: expr.fn, args };
    }
    default:
      return null;
  }
}

/**
 * Converts a `FlatExpression` (constant + linearTerms + quadraticTerms + nonlinearTree)
 * into an `Hc4Contractor` `ExprNode`.
 */
export function flatExprToHc4Node(
  expr: FlatExpression,
  variables: InstantiatedVar[],
  excludeVarId?: number,
): ExprNode | null {
  const parts: ExprNode[] = [];

  if (expr.constant !== 0) {
    parts.push({ kind: "const", value: expr.constant });
  }

  for (const term of expr.linearTerms) {
    if (term.varId === excludeVarId || term.coeff === 0) continue;
    const v = variables[term.varId];
    if (!v) continue;
    const vNode: ExprNode = { kind: "var", name: v.name };
    if (term.coeff === 1) {
      parts.push(vNode);
    } else if (term.coeff === -1) {
      parts.push({ kind: "neg", child: vNode });
    } else {
      parts.push({ kind: "mul", left: { kind: "const", value: term.coeff }, right: vNode });
    }
  }

  if (!expr.nonlinearTree && expr.quadraticTerms) {
    for (const qt of expr.quadraticTerms) {
      if (qt.coeff === 0) continue;
      const v1 = variables[qt.var1Id];
      const v2 = variables[qt.var2Id];
      if (!v1 || !v2) continue;
      const base: ExprNode =
        qt.var1Id === qt.var2Id
          ? { kind: "sqr", child: { kind: "var", name: v1.name } }
          : { kind: "mul", left: { kind: "var", name: v1.name }, right: { kind: "var", name: v2.name } };
      if (qt.coeff === 1) {
        parts.push(base);
      } else if (qt.coeff === -1) {
        parts.push({ kind: "neg", child: base });
      } else {
        parts.push({ kind: "mul", left: { kind: "const", value: qt.coeff }, right: base });
      }
    }
  }

  if (expr.nonlinearTree) {
    const nlNode = amplExprToHc4Node(expr.nonlinearTree);
    if (!nlNode) return null;
    parts.push(nlNode);
  }

  if (parts.length === 0) {
    return { kind: "const", value: 0 };
  }

  let acc = parts[0]!;
  for (let i = 1; i < parts.length; i++) {
    acc = { kind: "add", left: acc, right: parts[i]! };
  }
  return acc;
}

/**
 * Evaluates a `FlatExpression` over a variable `Interval` box with outward rounding.
 */
export function evalFlatExprInterval(
  expr: FlatExpression,
  box: Map<string, Interval>,
  variables: InstantiatedVar[],
  excludeVarId?: number,
): Interval {
  let acc = outwardRoundInterval(expr.constant, expr.constant);

  for (const term of expr.linearTerms) {
    if (term.varId === excludeVarId || term.coeff === 0) continue;
    const v = variables[term.varId];
    if (!v) continue;
    const vIv = box.get(v.name) ?? new Interval(v.lb, v.ub);
    if (vIv.lo > vIv.hi) return new Interval(NaN, NaN);
    const cIv = outwardRoundInterval(term.coeff, term.coeff);
    acc = ivAdd(acc, ivMul(cIv, vIv));
  }

  if (expr.nonlinearTree) {
    const nlNode = amplExprToHc4Node(expr.nonlinearTree);
    if (!nlNode) {
      return new Interval(-Infinity, Infinity);
    }
    const nlIv = Hc4Contractor.evalInterval(nlNode, box);
    if (Number.isNaN(nlIv.lo) || Number.isNaN(nlIv.hi)) {
      return new Interval(NaN, NaN);
    }
    acc = ivAdd(acc, nlIv);
  } else if (expr.quadraticTerms) {
    for (const qt of expr.quadraticTerms) {
      if (qt.coeff === 0) continue;
      const v1 = variables[qt.var1Id];
      const v2 = variables[qt.var2Id];
      if (!v1 || !v2) continue;
      const iv1 = box.get(v1.name) ?? new Interval(v1.lb, v1.ub);
      const iv2 = box.get(v2.name) ?? new Interval(v2.lb, v2.ub);
      const prod =
        qt.var1Id === qt.var2Id
          ? iv1.lo >= 0
            ? outwardRoundInterval(iv1.lo * iv1.lo, iv1.hi * iv1.hi)
            : iv1.hi <= 0
              ? outwardRoundInterval(iv1.hi * iv1.hi, iv1.lo * iv1.lo)
              : outwardRoundInterval(0, Math.max(iv1.lo * iv1.lo, iv1.hi * iv1.hi))
          : ivMul(iv1, iv2);
      const cIv = outwardRoundInterval(qt.coeff, qt.coeff);
      acc = ivAdd(acc, ivMul(cIv, prod));
    }
  }

  return acc;
}

/**
 * Converts a `NumericalInterval` box to a `Map<string, Interval>`.
 */
export function toHc4Box(numBox: Map<string, NumericalInterval>): Map<string, Interval> {
  const out = new Map<string, Interval>();
  for (const [name, iv] of numBox.entries()) {
    out.set(name, new Interval(iv.low, iv.high));
  }
  return out;
}

/**
 * Formats a `FlatExpression` into a human-readable string for diagnostic messages.
 */
export function formatFlatExprSummary(expr: FlatExpression, variables: InstantiatedVar[]): string {
  const parts: string[] = [];
  for (const t of expr.linearTerms) {
    const vName = variables[t.varId]?.name ?? `v${t.varId}`;
    if (t.coeff === 1) parts.push(vName);
    else if (t.coeff === -1) parts.push(`-${vName}`);
    else parts.push(`${t.coeff}*${vName}`);
  }
  if (expr.quadraticTerms) {
    for (const qt of expr.quadraticTerms) {
      const n1 = variables[qt.var1Id]?.name ?? `v${qt.var1Id}`;
      const n2 = variables[qt.var2Id]?.name ?? `v${qt.var2Id}`;
      const term = qt.var1Id === qt.var2Id ? `${n1}^2` : `${n1}*${n2}`;
      parts.push(qt.coeff === 1 ? term : `${qt.coeff}*${term}`);
    }
  }
  if (expr.nonlinearTree) {
    parts.push("<nonlinear>");
  }
  if (expr.constant !== 0 || parts.length === 0) {
    parts.push(String(expr.constant));
  }
  return parts.join(" + ").replace(/\+ -/g, "- ");
}
