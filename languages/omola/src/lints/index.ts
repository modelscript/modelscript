// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Static analysis & domain lint checks for OMOLA (Lund University, 1989).
 */

import { OmolaErrorCode } from "../errors.js";
import { parseOmola } from "../parser/index.js";
import type { OmolaExpr, OmolaProgram, OmolaSpan } from "../types.js";

export interface OmolaDiagnostic {
  id: string;
  code: number;
  rule: string;
  severity: "error" | "warning" | "info";
  message: string;
  line: number;
  column: number;
  endLine: number;
  endColumn: number;
  startOffset: number;
  endOffset: number;
}

const BUILTIN_IDENTIFIERS = new Set<string>([
  "time",
  "pi",
  "e",
  "der",
  "sin",
  "cos",
  "tan",
  "asin",
  "acos",
  "atan",
  "sinh",
  "cosh",
  "tanh",
  "exp",
  "log",
  "log10",
  "sqrt",
  "abs",
  "min",
  "max",
  "sign",
  "floor",
  "ceil",
  "mod",
]);

function makeDiagnostic(
  spec: { code: number; id: string; rule: string; severity: "error" | "warning" | "info" },
  message: string,
  span: OmolaSpan,
): OmolaDiagnostic {
  const length = Math.max(1, span.endOffset - span.startOffset);
  return {
    id: spec.id,
    code: spec.code,
    rule: spec.rule,
    severity: spec.severity,
    message,
    line: span.line,
    column: span.col,
    endLine: span.line,
    endColumn: span.col + length,
    startOffset: span.startOffset,
    endOffset: span.endOffset,
  };
}

function collectExprRefs(
  expr: OmolaExpr | undefined,
  referenced: Set<string>,
  differentiated: Array<{ name: string; span: OmolaSpan }>,
  refsWithSpans: Array<{ name: string; span: OmolaSpan }>,
): void {
  if (!expr) return;
  switch (expr.kind) {
    case "ident":
      referenced.add(expr.name);
      refsWithSpans.push({ name: expr.name, span: expr.span });
      return;
    case "der":
      referenced.add(expr.varName);
      differentiated.push({ name: expr.varName, span: expr.span });
      refsWithSpans.push({ name: expr.varName, span: expr.span });
      return;
    case "member":
      referenced.add(expr.object);
      refsWithSpans.push({ name: expr.object, span: expr.span });
      return;
    case "unary":
      collectExprRefs(expr.operand, referenced, differentiated, refsWithSpans);
      return;
    case "binary":
      collectExprRefs(expr.left, referenced, differentiated, refsWithSpans);
      collectExprRefs(expr.right, referenced, differentiated, refsWithSpans);
      return;
    case "call": {
      const firstArg = expr.args[0];
      if (expr.callee.toUpperCase() === "DER" && expr.args.length === 1 && firstArg && firstArg.kind === "ident") {
        referenced.add(firstArg.name);
        differentiated.push({ name: firstArg.name, span: expr.span });
        refsWithSpans.push({ name: firstArg.name, span: firstArg.span });
        return;
      }
      for (const arg of expr.args) {
        collectExprRefs(arg, referenced, differentiated, refsWithSpans);
      }
      return;
    }
    default:
      return;
  }
}

/**
 * Runs syntactic and domain-semantic lint checks on an OMOLA source string or parsed {@link OmolaProgram}.
 */
export function lintOmola(textOrProgram: string | OmolaProgram): OmolaDiagnostic[] {
  const program = typeof textOrProgram === "string" ? parseOmola(textOrProgram) : textOrProgram;
  const diagnostics: OmolaDiagnostic[] = [];

  for (const pd of program.parseDiagnostics) {
    diagnostics.push(
      makeDiagnostic(OmolaErrorCode.SYNTAX_ERROR, OmolaErrorCode.SYNTAX_ERROR.message(pd.message), pd.span),
    );
  }

  for (const cls of program.classes) {
    if (!cls.closed) {
      diagnostics.push(
        makeDiagnostic(OmolaErrorCode.UNCLOSED_CLASS, OmolaErrorCode.UNCLOSED_CLASS.message(cls.name), cls.span),
      );
    }

    if (cls.endName !== undefined && cls.endName !== cls.name) {
      diagnostics.push(
        makeDiagnostic(
          OmolaErrorCode.MISMATCHED_END_NAME,
          OmolaErrorCode.MISMATCHED_END_NAME.message(cls.name, cls.endName),
          cls.span,
        ),
      );
    }

    const declared = new Map<string, string>();
    const parameterNames = new Set<string>();

    const registerDecl = (name: string, kind: string, span: OmolaSpan): void => {
      if (declared.has(name)) {
        diagnostics.push(
          makeDiagnostic(OmolaErrorCode.DUPLICATE_SYMBOL, OmolaErrorCode.DUPLICATE_SYMBOL.message(name, kind), span),
        );
      } else {
        declared.set(name, kind);
      }
    };

    for (const param of cls.parameters) {
      registerDecl(param.name, "PARAMETER", param.span);
      parameterNames.add(param.name);
    }
    for (const term of cls.terminals) {
      registerDecl(term.name, "TERMINAL", term.span);
    }
    for (const variable of cls.variables) {
      registerDecl(variable.name, "VARIABLE", variable.span);
    }
    for (const comp of cls.components) {
      registerDecl(comp.name, "COMPONENT", comp.span);
    }

    const referenced = new Set<string>();
    const differentiated: Array<{ name: string; span: OmolaSpan }> = [];
    const refsWithSpans: Array<{ name: string; span: OmolaSpan }> = [];

    for (const param of cls.parameters) {
      collectExprRefs(param.expr, referenced, differentiated, refsWithSpans);
    }
    for (const variable of cls.variables) {
      collectExprRefs(variable.expr, referenced, differentiated, refsWithSpans);
    }
    for (const term of cls.terminals) {
      collectExprRefs(term.expr, referenced, differentiated, refsWithSpans);
    }
    for (const eq of cls.equations) {
      collectExprRefs(eq.lhs, referenced, differentiated, refsWithSpans);
      collectExprRefs(eq.rhs, referenced, differentiated, refsWithSpans);
    }
    for (const evt of cls.events) {
      collectExprRefs(evt.condition, referenced, differentiated, refsWithSpans);
      for (const assign of evt.assignments) {
        referenced.add(assign.target);
        refsWithSpans.push({ name: assign.target, span: assign.span });
        collectExprRefs(assign.expr, referenced, differentiated, refsWithSpans);
      }
    }

    const reportedUndefined = new Set<string>();
    for (const ref of refsWithSpans) {
      if (!declared.has(ref.name) && !BUILTIN_IDENTIFIERS.has(ref.name.toLowerCase())) {
        if (!reportedUndefined.has(ref.name)) {
          reportedUndefined.add(ref.name);
          diagnostics.push(
            makeDiagnostic(
              OmolaErrorCode.UNDEFINED_SYMBOL,
              OmolaErrorCode.UNDEFINED_SYMBOL.message(ref.name),
              ref.span,
            ),
          );
        }
      }
    }

    for (const diff of differentiated) {
      if (parameterNames.has(diff.name)) {
        diagnostics.push(
          makeDiagnostic(
            OmolaErrorCode.DIFFERENTIAL_PARAMETER,
            OmolaErrorCode.DIFFERENTIAL_PARAMETER.message(diff.name),
            diff.span,
          ),
        );
      }
    }

    if (cls.equations.length === 0 && cls.components.length === 0 && cls.events.length === 0) {
      diagnostics.push(
        makeDiagnostic(OmolaErrorCode.EMPTY_MODEL, OmolaErrorCode.EMPTY_MODEL.message(cls.name), cls.span),
      );
    } else if (
      cls.events.length === 0 &&
      cls.components.length === 0 &&
      cls.variables.length > 0 &&
      cls.equations.length > 0 &&
      cls.equations.length < cls.variables.length
    ) {
      diagnostics.push(
        makeDiagnostic(
          OmolaErrorCode.UNBALANCED_SYSTEM,
          OmolaErrorCode.UNBALANCED_SYSTEM.message(
            cls.name,
            `declared ${cls.variables.length} variables but only ${cls.equations.length} equations`,
          ),
          cls.span,
        ),
      );
    }

    for (const param of cls.parameters) {
      if (!referenced.has(param.name)) {
        diagnostics.push(
          makeDiagnostic(
            OmolaErrorCode.UNUSED_SYMBOL,
            OmolaErrorCode.UNUSED_SYMBOL.message(param.name, "parameter"),
            param.span,
          ),
        );
      }
    }

    for (const variable of cls.variables) {
      if (!referenced.has(variable.name)) {
        diagnostics.push(
          makeDiagnostic(
            OmolaErrorCode.UNUSED_SYMBOL,
            OmolaErrorCode.UNUSED_SYMBOL.message(variable.name, "variable"),
            variable.span,
          ),
        );
      }
    }
  }

  return diagnostics;
}
