// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Static Analysis and Linter Engine for `@modelscript/gasp4` (GASP41001–GASP44002).
 */

import { Gasp4ErrorCode, type Gasp4Diagnostic } from "../errors.js";
import { parseGasp4 } from "../parser/index.js";
import type { Gasp4Expr, Gasp4Program, Gasp4Span } from "../types.js";

export { Gasp4ErrorCode, type Gasp4Diagnostic };

const GASP4_BUILTINS = new Set<string>([
  "TNOW",
  "DTNOW",
  "TTNEX",
  "TTSAV",
  "DTACC",
  "DTMIN",
  "DTMAX",
  "DTSAV",
  "NNSET",
  "NSET",
  "QSET",
  "ISEED",
  "IIEVT",
  "NNEQD",
  "NNEQS",
  "NNEQT",
  "SS",
  "DD",
  "ATRIB",
  "SSL",
  "DDL",
  "SIN",
  "COS",
  "TAN",
  "EXP",
  "ALOG",
  "ALOG10",
  "SQRT",
  "ABS",
  "IABS",
  "AMAX1",
  "AMIN1",
  "MAX",
  "MIN",
  "MOD",
  "UNFRM",
  "ERLNG",
  "RNORM",
  "NPSSN",
  "EXPON",
  "DRAND",
  "RLOGN",
  "GAMA",
  "BETA",
  "TRIAG",
  "EVNTS",
  "STATE",
  "SCOND",
  "FILEM",
  "RMOVE",
  "COLCT",
  "TIMST",
  "HISTO",
  "HIST",
  "STAT",
  "PRNTQ",
  "SUMQ",
  "PRODQ",
  "GPLOT",
  "GTABL",
]);

function makeDiag(
  entry: {
    code: number;
    id: string;
    rule: string;
    severity: "error" | "warning" | "info";
  },
  message: string,
  span: Gasp4Span,
): Gasp4Diagnostic {
  return {
    code: entry.code,
    id: entry.id,
    rule: entry.rule,
    severity: entry.severity,
    message,
    line: span.line,
    column: span.col,
    endLine: span.endLine ?? span.line,
    endColumn: span.endCol ?? span.col,
    startOffset: span.startOffset,
    endOffset: span.endOffset,
  };
}

function collectExprChecks(expr: Gasp4Expr, definedSymbols: Set<string>, diagnostics: Gasp4Diagnostic[]): void {
  switch (expr.kind) {
    case "number":
      return;
    case "ident": {
      const upper = expr.name.toUpperCase();
      if (!definedSymbols.has(upper) && !GASP4_BUILTINS.has(upper)) {
        diagnostics.push(
          makeDiag(Gasp4ErrorCode.UNDEFINED_SYMBOL, Gasp4ErrorCode.UNDEFINED_SYMBOL.message(expr.name), expr.span),
        );
      }
      return;
    }
    case "stateRef": {
      if (!Number.isInteger(expr.index) || expr.index <= 0) {
        diagnostics.push(
          makeDiag(
            Gasp4ErrorCode.INVALID_STATE_INDEX,
            Gasp4ErrorCode.INVALID_STATE_INDEX.message(
              `${expr.array}(${expr.index}) index must be a positive 1-based integer`,
            ),
            expr.span,
          ),
        );
      }
      return;
    }
    case "unary":
      collectExprChecks(expr.operand, definedSymbols, diagnostics);
      return;
    case "binary":
      collectExprChecks(expr.left, definedSymbols, diagnostics);
      collectExprChecks(expr.right, definedSymbols, diagnostics);
      return;
    case "call":
      for (const arg of expr.args) {
        collectExprChecks(arg, definedSymbols, diagnostics);
      }
      return;
  }
}

/**
 * Runs GASP IV syntax and semantic lint checks on a source string or parsed `Gasp4Program`.
 */
export function lintGasp4(textOrProgram: string | Gasp4Program): Gasp4Diagnostic[] {
  const program = typeof textOrProgram === "string" ? parseGasp4(textOrProgram) : textOrProgram;
  const diagnostics: Gasp4Diagnostic[] = [];

  // GASP41001: Parser syntax diagnostics
  for (const err of program.parseDiagnostics) {
    diagnostics.push(makeDiag(Gasp4ErrorCode.SYNTAX_ERROR, Gasp4ErrorCode.SYNTAX_ERROR.message(err.message), err.span));
  }

  // GASP42001: Duplicate PARAM declarations
  const seenParams = new Set<string>();
  for (const decl of program.parameterList) {
    if (seenParams.has(decl.name)) {
      diagnostics.push(
        makeDiag(Gasp4ErrorCode.DUPLICATE_PARAMETER, Gasp4ErrorCode.DUPLICATE_PARAMETER.message(decl.name), decl.span),
      );
    }
    seenParams.add(decl.name);
  }

  // Collect all defined symbols (PARAMs + subroutine args + assigned scalar variables)
  const definedSymbols = new Set<string>(program.parameters.keys());
  for (const sub of program.subroutines) {
    for (const arg of sub.args) {
      definedSymbols.add(arg);
    }
  }
  for (const assign of program.assignments) {
    if (assign.targetKind === "VAR") {
      definedSymbols.add(assign.targetName);
    }
  }

  // GASP43002: Unclosed SUBROUTINE blocks
  let hasStateSubroutine = false;
  for (const sub of program.subroutines) {
    if (sub.kind === "STATE") hasStateSubroutine = true;
    if (!sub.hasEnd) {
      diagnostics.push(
        makeDiag(Gasp4ErrorCode.UNCLOSED_SUBROUTINE, Gasp4ErrorCode.UNCLOSED_SUBROUTINE.message(sub.name), sub.span),
      );
    }

    for (const stmt of sub.statements) {
      if (stmt.kind === "if") {
        collectExprChecks(stmt.condition, definedSymbols, diagnostics);
        if (stmt.thenAction?.kind === "assignment") {
          collectExprChecks(stmt.thenAction.expr, definedSymbols, diagnostics);
        } else if (stmt.thenAction?.kind === "call") {
          for (const arg of stmt.thenAction.args) {
            collectExprChecks(arg, definedSymbols, diagnostics);
          }
        }
      } else if (stmt.kind === "call") {
        for (const arg of stmt.args) {
          collectExprChecks(arg, definedSymbols, diagnostics);
        }
      }
    }
  }

  // GASP43001 & GASP42002: Check assignment targets and RHS expressions
  let usesContinuousState = false;
  for (const assign of program.assignments) {
    if (
      assign.targetKind === "SS" ||
      assign.targetKind === "DD" ||
      assign.targetKind === "ATRIB" ||
      assign.targetKind === "SSL" ||
      assign.targetKind === "DDL"
    ) {
      if (assign.targetKind === "SS" || assign.targetKind === "DD") {
        usesContinuousState = true;
      }
      if (assign.stateIndex === undefined || !Number.isInteger(assign.stateIndex) || assign.stateIndex <= 0) {
        diagnostics.push(
          makeDiag(
            Gasp4ErrorCode.INVALID_STATE_INDEX,
            Gasp4ErrorCode.INVALID_STATE_INDEX.message(
              `${assign.targetKind}(${assign.stateIndex ?? 0}) index must be a positive 1-based integer`,
            ),
            assign.span,
          ),
        );
      }
      if (assign.targetKind === "DD" && assign.subroutine !== undefined && assign.subroutine !== "STATE") {
        diagnostics.push(
          makeDiag(
            Gasp4ErrorCode.INVALID_STATE_INDEX,
            Gasp4ErrorCode.INVALID_STATE_INDEX.message(
              `Derivative assignment 'DD(${assign.stateIndex ?? 0})' should appear in SUBROUTINE STATE, found in '${assign.subroutine}'`,
            ),
            assign.span,
          ),
        );
      }
    }
    collectExprChecks(assign.expr, definedSymbols, diagnostics);
  }

  // GASP44002: Continuous state variables used without SUBROUTINE STATE
  if (usesContinuousState && !hasStateSubroutine) {
    const firstState = program.assignments.find((a) => a.targetKind === "SS" || a.targetKind === "DD");
    const span: Gasp4Span = firstState?.span ?? { startOffset: 0, endOffset: 0, line: 1, col: 1 };
    diagnostics.push(
      makeDiag(Gasp4ErrorCode.MISSING_STATE_SUBROUTINE, Gasp4ErrorCode.MISSING_STATE_SUBROUTINE.message(), span),
    );
  }

  // GASP44001: Missing FIN card
  if (!program.hasFin) {
    diagnostics.push(
      makeDiag(Gasp4ErrorCode.MISSING_FIN, Gasp4ErrorCode.MISSING_FIN.message(), {
        startOffset: 0,
        endOffset: 0,
        line: 1,
        col: 1,
      }),
    );
  }

  return diagnostics;
}
