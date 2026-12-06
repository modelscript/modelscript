// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Static Analysis & Domain Linter for `@modelscript/idl`.
 *
 * Implements diagnostic rules IDL1001–IDL4002: syntax & unclosed blocks,
 * duplicate routines, undefined symbol detection, array allocation validation,
 * domain/structural checks, unused variables, and missing main END.
 */

import { IdlErrorCode, type IdlSeverity } from "../errors.js";
import { parseIdl } from "../parser/index.js";
import type { IdlExpr, IdlProgram, IdlSpan, IdlStatement } from "../types.js";

export interface IdlDiagnostic {
  code: number;
  id: string;
  rule: string;
  severity: IdlSeverity;
  message: string;
  line: number;
  column: number;
  startOffset: number;
  endOffset: number;
}

export const IDL_ARRAY_CONSTRUCTORS = new Set<string>([
  "FINDGEN",
  "FLTARR",
  "DBLARR",
  "DINDGEN",
  "INDGEN",
  "INTARR",
  "LINDGEN",
  "LONARR",
  "BYTARR",
  "STRARR",
]);

export const IDL_INTRINSICS = new Set<string>([
  ...IDL_ARRAY_CONSTRUCTORS,
  // Math & transcendental
  "EXP",
  "ALOG",
  "ALOG10",
  "SIN",
  "COS",
  "TAN",
  "ASIN",
  "ACOS",
  "ATAN",
  "SINH",
  "COSH",
  "TANH",
  "SQRT",
  "ABS",
  "ROUND",
  "FLOOR",
  "CEIL",
  "FIX",
  "FLOAT",
  "DOUBLE",
  "LONG",
  "BYTE",
  "FINITE",
  "MIN",
  "MAX",
  "MEAN",
  "STDDEV",
  "VARIANCE",
  "TOTAL",
  "MEDIAN",
  "SMOOTH",
  "REBIN",
  "CONGRID",
  "INTERPOL",
  "INTERPOLATE",
  "FFT",
  "TRANSPOSE",
  "REVERSE",
  "SHIFT",
  "SORT",
  "UNIQ",
  "WHERE",
  "N_ELEMENTS",
  "SIZE",
  "HISTOGRAM",
  // I/O & plotting
  "PLOT",
  "OPLOT",
  "PLOTS",
  "XYOUTS",
  "CONTOUR",
  "SURFACE",
  "SHADE_SURF",
  "TV",
  "TVSCL",
  "PRINT",
  "PRINTF",
  "READF",
  "OPENR",
  "OPENW",
  "CLOSE",
  "FREE_LUN",
  "GET_LUN",
  "STRTRIM",
  "STRING",
  "STRSPLIT",
  "SYSTIME",
  // System constants
  "!PI",
  "!DPI",
  "!DTOR",
  "!RADEG",
  "!VALUES",
]);

function makeDiag(
  entry: { code: number; id: string; rule: string; severity: IdlSeverity },
  message: string,
  span: IdlSpan,
): IdlDiagnostic {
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

function evalStaticNumber(expr: IdlExpr): number | undefined {
  if (expr.kind === "number") return expr.value;
  if (expr.kind === "paren") return evalStaticNumber(expr.expr);
  if (expr.kind === "unary") {
    const v = evalStaticNumber(expr.operand);
    if (v === undefined) return undefined;
    return expr.op === "-" ? -v : expr.op === "+" ? v : undefined;
  }
  return undefined;
}

function isWildcardIdent(name: string): boolean {
  return name === "*";
}

function collectExprReadsAndValidate(
  expr: IdlExpr,
  defined: Set<string>,
  routineNames: Set<string>,
  reads: Set<string>,
  diagnostics: IdlDiagnostic[],
  reportedUndefined: Set<string>,
  fallbackSpan: IdlSpan,
): void {
  const span = expr.span ?? fallbackSpan;

  switch (expr.kind) {
    case "number":
    case "string":
      return;

    case "ident": {
      if (isWildcardIdent(expr.name)) return;
      const upper = expr.name.toUpperCase();
      reads.add(upper);
      if (!defined.has(upper) && !IDL_INTRINSICS.has(upper) && !routineNames.has(upper)) {
        const key = `${upper}@${span.line}:${span.col}`;
        if (!reportedUndefined.has(key)) {
          reportedUndefined.add(key);
          diagnostics.push(
            makeDiag(IdlErrorCode.UNDEFINED_SYMBOL, IdlErrorCode.UNDEFINED_SYMBOL.message(expr.name), span),
          );
        }
      }
      return;
    }

    case "array":
      for (const el of expr.elements) {
        collectExprReadsAndValidate(el, defined, routineNames, reads, diagnostics, reportedUndefined, span);
      }
      return;

    case "paren":
      collectExprReadsAndValidate(expr.expr, defined, routineNames, reads, diagnostics, reportedUndefined, span);
      return;

    case "unary":
      collectExprReadsAndValidate(expr.operand, defined, routineNames, reads, diagnostics, reportedUndefined, span);
      return;

    case "binary":
      collectExprReadsAndValidate(expr.left, defined, routineNames, reads, diagnostics, reportedUndefined, span);
      collectExprReadsAndValidate(expr.right, defined, routineNames, reads, diagnostics, reportedUndefined, span);
      if (expr.op === "/") {
        const rhsVal = evalStaticNumber(expr.right);
        if (rhsVal === 0) {
          diagnostics.push(
            makeDiag(
              IdlErrorCode.DOMAIN_ERROR,
              IdlErrorCode.DOMAIN_ERROR.message("division by zero literal"),
              expr.right.span ?? span,
            ),
          );
        }
      }
      return;

    case "index":
      collectExprReadsAndValidate(expr.target, defined, routineNames, reads, diagnostics, reportedUndefined, span);
      for (const idx of expr.indices) {
        collectExprReadsAndValidate(idx, defined, routineNames, reads, diagnostics, reportedUndefined, span);
      }
      return;

    case "call": {
      const calleeUpper = expr.callee.toUpperCase();
      if (IDL_ARRAY_CONSTRUCTORS.has(calleeUpper)) {
        if (expr.args.length === 0) {
          diagnostics.push(
            makeDiag(
              IdlErrorCode.INVALID_ARRAY_ALLOC,
              IdlErrorCode.INVALID_ARRAY_ALLOC.message(calleeUpper, "expected at least one dimension argument"),
              span,
            ),
          );
        } else {
          for (const arg of expr.args) {
            const dimVal = evalStaticNumber(arg);
            if (dimVal !== undefined && dimVal <= 0) {
              diagnostics.push(
                makeDiag(
                  IdlErrorCode.INVALID_ARRAY_ALLOC,
                  IdlErrorCode.INVALID_ARRAY_ALLOC.message(calleeUpper, `dimension must be positive, got ${dimVal}`),
                  arg.span ?? span,
                ),
              );
            }
          }
        }
      }
      for (const arg of expr.args) {
        collectExprReadsAndValidate(arg, defined, routineNames, reads, diagnostics, reportedUndefined, span);
      }
      for (const kw of expr.keywords) {
        if (kw.value) {
          collectExprReadsAndValidate(kw.value, defined, routineNames, reads, diagnostics, reportedUndefined, span);
        }
      }
      return;
    }
  }
}

interface ScopeTracker {
  defined: Set<string>;
  reads: Set<string>;
  assignedLocals: Array<{ upper: string; name: string; span: IdlSpan }>;
  protectedParams: Set<string>;
}

function lintStatements(
  stmts: IdlStatement[],
  routineKind: "pro" | "function" | "main",
  routineNames: Set<string>,
  tracker: ScopeTracker,
  diagnostics: IdlDiagnostic[],
  reportedUndefined: Set<string>,
): void {
  for (const stmt of stmts) {
    switch (stmt.kind) {
      case "common":
        for (const v of stmt.variables) {
          const upper = v.toUpperCase();
          tracker.defined.add(upper);
          tracker.protectedParams.add(upper);
        }
        break;

      case "assign": {
        if (stmt.indices) {
          for (const idx of stmt.indices) {
            collectExprReadsAndValidate(
              idx,
              tracker.defined,
              routineNames,
              tracker.reads,
              diagnostics,
              reportedUndefined,
              stmt.span,
            );
          }
        }
        collectExprReadsAndValidate(
          stmt.expr,
          tracker.defined,
          routineNames,
          tracker.reads,
          diagnostics,
          reportedUndefined,
          stmt.span,
        );
        const targetUpper = stmt.target.toUpperCase();
        if (!tracker.defined.has(targetUpper)) {
          tracker.defined.add(targetUpper);
          if (!tracker.protectedParams.has(targetUpper)) {
            tracker.assignedLocals.push({ upper: targetUpper, name: stmt.target, span: stmt.span });
          }
        }
        break;
      }

      case "for": {
        collectExprReadsAndValidate(
          stmt.start,
          tracker.defined,
          routineNames,
          tracker.reads,
          diagnostics,
          reportedUndefined,
          stmt.span,
        );
        collectExprReadsAndValidate(
          stmt.end,
          tracker.defined,
          routineNames,
          tracker.reads,
          diagnostics,
          reportedUndefined,
          stmt.span,
        );
        if (stmt.step) {
          collectExprReadsAndValidate(
            stmt.step,
            tracker.defined,
            routineNames,
            tracker.reads,
            diagnostics,
            reportedUndefined,
            stmt.span,
          );
        }
        const loopUpper = stmt.variable.toUpperCase();
        tracker.defined.add(loopUpper);
        tracker.protectedParams.add(loopUpper);
        lintStatements(stmt.body, routineKind, routineNames, tracker, diagnostics, reportedUndefined);
        break;
      }

      case "while":
        collectExprReadsAndValidate(
          stmt.condition,
          tracker.defined,
          routineNames,
          tracker.reads,
          diagnostics,
          reportedUndefined,
          stmt.span,
        );
        lintStatements(stmt.body, routineKind, routineNames, tracker, diagnostics, reportedUndefined);
        break;

      case "if":
        collectExprReadsAndValidate(
          stmt.condition,
          tracker.defined,
          routineNames,
          tracker.reads,
          diagnostics,
          reportedUndefined,
          stmt.span,
        );
        lintStatements(stmt.thenBody, routineKind, routineNames, tracker, diagnostics, reportedUndefined);
        lintStatements(stmt.elseBody, routineKind, routineNames, tracker, diagnostics, reportedUndefined);
        break;

      case "return":
        if (stmt.expr !== undefined) {
          if (routineKind === "pro") {
            diagnostics.push(
              makeDiag(
                IdlErrorCode.DOMAIN_ERROR,
                IdlErrorCode.DOMAIN_ERROR.message("PRO procedures cannot return a value via RETURN"),
                stmt.span,
              ),
            );
          }
          collectExprReadsAndValidate(
            stmt.expr,
            tracker.defined,
            routineNames,
            tracker.reads,
            diagnostics,
            reportedUndefined,
            stmt.span,
          );
        }
        break;

      case "proCall":
        for (const arg of stmt.args) {
          collectExprReadsAndValidate(
            arg,
            tracker.defined,
            routineNames,
            tracker.reads,
            diagnostics,
            reportedUndefined,
            stmt.span,
          );
        }
        for (const kw of stmt.keywords) {
          if (kw.value) {
            collectExprReadsAndValidate(
              kw.value,
              tracker.defined,
              routineNames,
              tracker.reads,
              diagnostics,
              reportedUndefined,
              stmt.span,
            );
          }
        }
        break;
    }
  }
}

/**
 * Runs static semantic and domain checks (`IDL1001`–`IDL4002`) on IDL source or a parsed `IdlProgram`.
 */
export function lintIdl(textOrProgram: string | IdlProgram): IdlDiagnostic[] {
  const program = typeof textOrProgram === "string" ? parseIdl(textOrProgram) : textOrProgram;
  const diagnostics: IdlDiagnostic[] = [];
  const reportedUndefined = new Set<string>();

  for (const pd of program.parseDiagnostics) {
    const entry = pd.code === IdlErrorCode.UNCLOSED_BLOCK.id ? IdlErrorCode.UNCLOSED_BLOCK : IdlErrorCode.SYNTAX_ERROR;
    diagnostics.push(makeDiag(entry, pd.message, pd.span));
  }

  const seenRoutines = new Set<string>();
  const routineNames = new Set<string>();
  for (const routine of program.routineOrder) {
    const key = routine.name.toLowerCase();
    routineNames.add(routine.name.toUpperCase());
    if (seenRoutines.has(key)) {
      diagnostics.push(
        makeDiag(
          IdlErrorCode.DUPLICATE_ROUTINE,
          IdlErrorCode.DUPLICATE_ROUTINE.message(routine.kind, routine.name),
          routine.span,
        ),
      );
    } else {
      seenRoutines.add(key);
    }
  }

  for (const routine of program.routineOrder) {
    const tracker: ScopeTracker = {
      defined: new Set<string>(),
      reads: new Set<string>(),
      assignedLocals: [],
      protectedParams: new Set<string>(),
    };

    for (const p of routine.params) {
      const upper = p.toUpperCase();
      tracker.defined.add(upper);
      tracker.protectedParams.add(upper);
    }
    for (const k of routine.keywords) {
      const upper = k.toUpperCase();
      tracker.defined.add(upper);
      tracker.protectedParams.add(upper);
    }
    for (const cm of routine.commons) {
      for (const v of cm.variables) {
        const upper = v.toUpperCase();
        tracker.defined.add(upper);
        tracker.protectedParams.add(upper);
      }
    }

    lintStatements(routine.body, routine.kind, routineNames, tracker, diagnostics, reportedUndefined);

    for (const local of tracker.assignedLocals) {
      if (!tracker.reads.has(local.upper)) {
        diagnostics.push(
          makeDiag(IdlErrorCode.UNUSED_VARIABLE, IdlErrorCode.UNUSED_VARIABLE.message(local.name), local.span),
        );
      }
    }
  }

  if (program.statements.length > 0) {
    const mainTracker: ScopeTracker = {
      defined: new Set<string>(),
      reads: new Set<string>(),
      assignedLocals: [],
      protectedParams: new Set<string>(),
    };
    for (const cm of program.commons) {
      for (const v of cm.variables) {
        const upper = v.toUpperCase();
        mainTracker.defined.add(upper);
        mainTracker.protectedParams.add(upper);
      }
    }

    lintStatements(program.statements, "main", routineNames, mainTracker, diagnostics, reportedUndefined);

    for (const local of mainTracker.assignedLocals) {
      if (!mainTracker.reads.has(local.upper)) {
        diagnostics.push(
          makeDiag(IdlErrorCode.UNUSED_VARIABLE, IdlErrorCode.UNUSED_VARIABLE.message(local.name), local.span),
        );
      }
    }

    if (program.routineOrder.length === 0 && !program.hasMainEnd) {
      const lastStmt = program.statements[program.statements.length - 1]!;
      diagnostics.push(makeDiag(IdlErrorCode.MISSING_END, IdlErrorCode.MISSING_END.message(), lastStmt.span));
    }
  }

  return diagnostics;
}
