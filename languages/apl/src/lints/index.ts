// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Static Analysis & Domain Linter for `@modelscript/apl`.
 *
 * Implements diagnostic rules APL1001–APL4001: syntax, unclosed `∇` tradfns,
 * undefined symbols (`VALUE ERROR`), duplicate tradfns, domain/structural errors,
 * static vector conformability (`LENGTH ERROR`), and unused assignments.
 */

import { AplErrorCode } from "../errors.js";
import { parseApl } from "../parser/index.js";
import type { AplExpr, AplProgram, AplSpan, AplStatement } from "../types.js";

export interface AplDiagnostic {
  code: number;
  id: string;
  rule: string;
  severity: "error" | "warning" | "info";
  message: string;
  line: number;
  column: number;
  startOffset: number;
  endOffset: number;
}

const ELEMENTWISE_CONFORM_OPS = new Set<string>([
  "+",
  "-",
  "×",
  "÷",
  "⋆",
  "⍟",
  "⌈",
  "⌊",
  "=",
  "≠",
  "<",
  "≤",
  ">",
  "≥",
  "∧",
  "∨",
  "⍲",
  "⍱",
]);

const DFN_IMPLICIT_VARS = new Set<string>(["⍺", "⍵", "⍺⍺", "⍵⍵"]);

function makeDiag(
  entry: { code: number; id: string; rule: string; severity: "error" | "warning" | "info" },
  message: string,
  span: AplSpan,
): AplDiagnostic {
  return {
    code: entry.code,
    id: entry.id,
    rule: entry.rule,
    severity: entry.severity,
    message,
    line: span.line,
    column: span.col,
    startOffset: span.startOffset,
    endOffset: span.endOffset,
  };
}

function staticVectorLength(expr: AplExpr, knownLengths: Map<string, number>): number | undefined {
  switch (expr.kind) {
    case "vector":
      return expr.elements.length;
    case "number":
      return 1;
    case "paren":
      return staticVectorLength(expr.expr, knownLengths);
    case "ident":
      return knownLengths.get(expr.name);
    case "monadic":
      if (expr.op === "⍳" && expr.operand.kind === "number" && expr.operand.isInt && expr.operand.value >= 0) {
        return expr.operand.value;
      }
      if (expr.op === "⍴") {
        return 1;
      }
      return staticVectorLength(expr.operand, knownLengths);
    case "dyadic": {
      if (!ELEMENTWISE_CONFORM_OPS.has(expr.op)) return undefined;
      const l = staticVectorLength(expr.left, knownLengths);
      const r = staticVectorLength(expr.right, knownLengths);
      if (l !== undefined && l > 1) return l;
      if (r !== undefined && r > 1) return r;
      if (l === 1 && r === 1) return 1;
      return undefined;
    }
    case "reduce":
      return 1;
    default:
      return undefined;
  }
}

function collectExprRefsAndValidate(
  expr: AplExpr,
  scope: Set<string>,
  knownLengths: Map<string, number>,
  insideDfn: boolean,
  referenced: Set<string>,
  diagnostics: AplDiagnostic[],
  fallbackSpan: AplSpan,
): void {
  const span = expr.span ?? fallbackSpan;

  switch (expr.kind) {
    case "number":
    case "vector":
    case "string":
    case "quad":
      return;

    case "ident": {
      if (DFN_IMPLICIT_VARS.has(expr.name)) {
        if (!insideDfn) {
          diagnostics.push(
            makeDiag(
              AplErrorCode.DOMAIN_ERROR,
              AplErrorCode.DOMAIN_ERROR.message(`dfn argument '${expr.name}' used outside a '{ ... }' dfn`),
              span,
            ),
          );
        }
        return;
      }
      if (!scope.has(expr.name)) {
        diagnostics.push(
          makeDiag(AplErrorCode.UNDEFINED_SYMBOL, AplErrorCode.UNDEFINED_SYMBOL.message(expr.name), span),
        );
      } else {
        referenced.add(expr.name);
      }
      return;
    }

    case "paren":
      collectExprRefsAndValidate(expr.expr, scope, knownLengths, insideDfn, referenced, diagnostics, span);
      return;

    case "monadic": {
      if (expr.op === "⍳" && expr.operand.kind === "number" && expr.operand.value < 0) {
        diagnostics.push(
          makeDiag(
            AplErrorCode.DOMAIN_ERROR,
            AplErrorCode.DOMAIN_ERROR.message(
              `index generator '⍳' requires non-negative integer, got ${expr.operand.value}`,
            ),
            span,
          ),
        );
      }
      collectExprRefsAndValidate(expr.operand, scope, knownLengths, insideDfn, referenced, diagnostics, span);
      return;
    }

    case "reduce":
      collectExprRefsAndValidate(expr.operand, scope, knownLengths, insideDfn, referenced, diagnostics, span);
      return;

    case "dyadic": {
      collectExprRefsAndValidate(expr.left, scope, knownLengths, insideDfn, referenced, diagnostics, span);
      collectExprRefsAndValidate(expr.right, scope, knownLengths, insideDfn, referenced, diagnostics, span);

      if (expr.op === "÷" && expr.right.kind === "number" && expr.right.value === 0) {
        diagnostics.push(
          makeDiag(AplErrorCode.DOMAIN_ERROR, AplErrorCode.DOMAIN_ERROR.message("division by zero"), span),
        );
      }

      if (ELEMENTWISE_CONFORM_OPS.has(expr.op)) {
        const lLen = staticVectorLength(expr.left, knownLengths);
        const rLen = staticVectorLength(expr.right, knownLengths);
        if (lLen !== undefined && rLen !== undefined && lLen > 1 && rLen > 1 && lLen !== rLen) {
          diagnostics.push(
            makeDiag(AplErrorCode.SHAPE_MISMATCH, AplErrorCode.SHAPE_MISMATCH.message(lLen, rLen), span),
          );
        }
      }
      return;
    }

    case "outerProduct":
    case "innerProduct":
      collectExprRefsAndValidate(expr.left, scope, knownLengths, insideDfn, referenced, diagnostics, span);
      collectExprRefsAndValidate(expr.right, scope, knownLengths, insideDfn, referenced, diagnostics, span);
      return;

    case "call": {
      if (!scope.has(expr.callee)) {
        diagnostics.push(
          makeDiag(AplErrorCode.UNDEFINED_SYMBOL, AplErrorCode.UNDEFINED_SYMBOL.message(expr.callee), span),
        );
      } else {
        referenced.add(expr.callee);
      }
      if (expr.leftArg) {
        collectExprRefsAndValidate(expr.leftArg, scope, knownLengths, insideDfn, referenced, diagnostics, span);
      }
      collectExprRefsAndValidate(expr.rightArg, scope, knownLengths, insideDfn, referenced, diagnostics, span);
      return;
    }

    case "index":
      collectExprRefsAndValidate(expr.target, scope, knownLengths, insideDfn, referenced, diagnostics, span);
      for (const idx of expr.indices) {
        collectExprRefsAndValidate(idx, scope, knownLengths, insideDfn, referenced, diagnostics, span);
      }
      return;

    case "dfn": {
      if (expr.body.length === 0) {
        diagnostics.push(
          makeDiag(AplErrorCode.DOMAIN_ERROR, AplErrorCode.DOMAIN_ERROR.message("empty dfn '{}' has no body"), span),
        );
        return;
      }
      const dfnScope = new Set(scope);
      for (const implicit of DFN_IMPLICIT_VARS) dfnScope.add(implicit);
      const dfnLengths = new Map(knownLengths);
      for (const s of expr.body) {
        validateStatement(s, dfnScope, dfnLengths, true, referenced, diagnostics);
      }
      return;
    }
  }
}

function validateStatement(
  stmt: AplStatement,
  scope: Set<string>,
  knownLengths: Map<string, number>,
  insideDfn: boolean,
  referenced: Set<string>,
  diagnostics: AplDiagnostic[],
): void {
  collectExprRefsAndValidate(stmt.expr, scope, knownLengths, insideDfn, referenced, diagnostics, stmt.span);
  if (stmt.kind === "assign" && !stmt.isQuadOutput) {
    scope.add(stmt.target);
    const len = staticVectorLength(stmt.expr, knownLengths);
    if (len !== undefined) {
      knownLengths.set(stmt.target, len);
    }
  }
}

/**
 * Runs static semantic analysis and domain linting on an APL source string or parsed `AplProgram`.
 */
export function lintApl(textOrProgram: string | AplProgram): AplDiagnostic[] {
  const program = typeof textOrProgram === "string" ? parseApl(textOrProgram) : textOrProgram;
  const diagnostics: AplDiagnostic[] = [];

  for (const pd of program.parseDiagnostics) {
    const entry =
      pd.code === AplErrorCode.UNCLOSED_TRADFN.id
        ? AplErrorCode.UNCLOSED_TRADFN
        : pd.code === AplErrorCode.DUPLICATE_TRADFN.id
          ? AplErrorCode.DUPLICATE_TRADFN
          : AplErrorCode.SYNTAX_ERROR;
    diagnostics.push(makeDiag(entry, pd.message, pd.span));
  }

  const topScope = new Set<string>();
  for (const fnName of program.tradfns.keys()) {
    topScope.add(fnName);
  }
  const knownLengths = new Map<string, number>();
  const referenced = new Set<string>();

  for (const stmt of program.statements) {
    validateStatement(stmt, topScope, knownLengths, false, referenced, diagnostics);
    if (stmt.kind === "output" && stmt.expr.kind === "ident") {
      referenced.add(stmt.expr.name);
    }
  }

  for (const [fnName, fn] of program.tradfns) {
    const fnScope = new Set<string>(topScope);
    fnScope.add(fnName);
    if (fn.resultVar) fnScope.add(fn.resultVar);
    if (fn.leftArg) fnScope.add(fn.leftArg);
    if (fn.rightArg) fnScope.add(fn.rightArg);
    for (const loc of fn.locals) fnScope.add(loc);

    const fnLengths = new Map<string, number>(knownLengths);
    const fnReferenced = new Set<string>();
    for (const stmt of fn.body) {
      validateStatement(stmt, fnScope, fnLengths, false, fnReferenced, diagnostics);
    }

    for (const loc of fn.locals) {
      if (!fnReferenced.has(loc) && loc !== fn.resultVar) {
        diagnostics.push(makeDiag(AplErrorCode.UNUSED_VARIABLE, AplErrorCode.UNUSED_VARIABLE.message(loc), fn.span));
      }
    }
  }

  for (const [name, info] of program.variables) {
    if (!referenced.has(name)) {
      diagnostics.push(makeDiag(AplErrorCode.UNUSED_VARIABLE, AplErrorCode.UNUSED_VARIABLE.message(name), info.span));
    }
  }

  return diagnostics;
}
