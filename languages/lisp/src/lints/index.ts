// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Static Analysis & Linter for `@modelscript/lisp`.
 *
 * Implements diagnostic rules LISP1001–LISP4002 for syntax/paren balance,
 * duplicate definitions, undefined symbols, malformed special forms,
 * CAS/function arity mismatches, and unused local bindings.
 */

import { LispErrorCode, type LispDiagnosticSeverity } from "../errors.js";
import { parseLisp } from "../parser/index.js";
import type { LispDefunDecl, LispExpr, LispProgram, LispSpan } from "../types.js";

export interface LispDiagnostic {
  code: number;
  id: string;
  rule: string;
  severity: LispDiagnosticSeverity;
  message: string;
  line: number;
  column: number;
  startOffset: number;
  endOffset: number;
}

export const LISP_BUILTIN_SYMBOLS = new Set<string>([
  "T",
  "NIL",
  "TRUE",
  "FALSE",
  "PI",
  "%PI",
  "E",
  "%E",
  "%I",
  "INF",
  "MINF",
  "CAR",
  "CDR",
  "CAAR",
  "CADR",
  "CDAR",
  "CDDR",
  "CONS",
  "ATOM",
  "EQ",
  "EQL",
  "EQUAL",
  "NULL",
  "LIST",
  "APPEND",
  "LENGTH",
  "REVERSE",
  "MEMBER",
  "ASSOC",
  "MAPCAR",
  "APPLY",
  "FUNCALL",
  "EVAL",
  "QUOTE",
  "COND",
  "LAMBDA",
  "LET",
  "DEFUN",
  "SETQ",
  "SET",
  "AND",
  "OR",
  "NOT",
  "EXPT",
  "MOD",
  "REM",
  "ZEROP",
  "PLUSP",
  "MINUSP",
  "NUMBERP",
  "SYMBOLP",
  "LISTP",
  "PRINT",
  "PRINC",
  "TERPRI",
  "READ",
  "FORMAT",
  "ERROR",
  "PROGN",
  "PROG1",
  "RETURN",
  "GO",
  "+",
  "-",
  "*",
  "/",
  "^",
  "**",
  "=",
  "<",
  "<=",
  ">",
  ">=",
  "/=",
  "!=",
  // Math & Macsyma CAS functions
  "ABS",
  "SQRT",
  "EXP",
  "LOG",
  "LN",
  "SIN",
  "COS",
  "TAN",
  "ASIN",
  "ACOS",
  "ATAN",
  "ATAN2",
  "SINH",
  "COSH",
  "TANH",
  "FLOOR",
  "CEILING",
  "ROUND",
  "MAX",
  "MIN",
  "DIFF",
  "INTEGRATE",
  "SOLVE",
  "ODE2",
  "IC1",
  "IC2",
  "BC2",
  "DESOLVE",
  "LAPLACE",
  "ILT",
  "RATSIMP",
  "FULLRATSIMP",
  "EXPAND",
  "FACTOR",
  "SUBST",
  "EV",
  "FLOAT",
  "LIMIT",
  "SUM",
  "PRODUCT",
  "TAYLOR",
  "MATRIX",
  "DETERMINANT",
  "INVERT",
  "EIGENVALUES",
]);

const SPECIAL_FORMS = new Set<string>(["DEFUN", "SETQ", "LAMBDA", "COND", "LET"]);

const SYMBOLIC_CAS_CALLEES = new Set<string>([
  "DIFF",
  "INTEGRATE",
  "SOLVE",
  "ODE2",
  "IC1",
  "IC2",
  "BC2",
  "DESOLVE",
  "LAPLACE",
  "ILT",
  "LIMIT",
  "SUM",
  "PRODUCT",
  "TAYLOR",
  "SUBST",
]);

interface ScopeSymbol {
  name: string;
  kind: "defun" | "setq" | "param" | "let";
  span: LispSpan;
  used: boolean;
  trackUnused: boolean;
}

class ScopeFrame {
  readonly symbols = new Map<string, ScopeSymbol>();
  readonly parent: ScopeFrame | null;

  constructor(parent: ScopeFrame | null) {
    this.parent = parent;
  }

  lookup(name: string): ScopeSymbol | undefined {
    const key = name.toUpperCase();
    const local = this.symbols.get(key);
    if (local) return local;
    return this.parent?.lookup(key);
  }

  define(sym: ScopeSymbol): void {
    this.symbols.set(sym.name.toUpperCase(), sym);
  }
}

function makeDiagnostic(
  code: number,
  id: string,
  rule: string,
  severity: LispDiagnosticSeverity,
  message: string,
  span: LispSpan,
): LispDiagnostic {
  return {
    code,
    id,
    rule,
    severity,
    message,
    line: span.line,
    column: span.col,
    startOffset: span.startOffset,
    endOffset: span.endOffset,
  };
}

/**
 * Runs static semantic analysis on a LISP 1.5 / Macsyma source string or parsed `LispProgram`.
 */
export function lintLisp(textOrProgram: string | LispProgram): LispDiagnostic[] {
  const program = typeof textOrProgram === "string" ? parseLisp(textOrProgram) : textOrProgram;
  const diagnostics: LispDiagnostic[] = [];

  for (const err of program.parseDiagnostics) {
    diagnostics.push(makeDiagnostic(err.code, err.id, err.rule, "error", err.message, err.span));
  }

  const globalScope = new ScopeFrame(null);
  const functionMap = new Map<string, LispDefunDecl>();

  for (const fn of program.functions) {
    const key = fn.name.toUpperCase();
    if (functionMap.has(key)) {
      diagnostics.push(
        makeDiagnostic(
          LispErrorCode.DUPLICATE_SYMBOL.code,
          LispErrorCode.DUPLICATE_SYMBOL.id,
          LispErrorCode.DUPLICATE_SYMBOL.rule,
          LispErrorCode.DUPLICATE_SYMBOL.severity,
          LispErrorCode.DUPLICATE_SYMBOL.message(fn.name, "function"),
          fn.span,
        ),
      );
    } else {
      functionMap.set(key, fn);
      globalScope.define({
        name: fn.name,
        kind: "defun",
        span: fn.span,
        used: false,
        trackUnused: false,
      });
    }
  }

  for (const assign of program.assignments) {
    if (!globalScope.lookup(assign.target)) {
      globalScope.define({
        name: assign.target,
        kind: "setq",
        span: assign.span,
        used: false,
        trackUnused: false,
      });
    }
  }

  function checkSpecialFormOrCallArity(callee: string, args: LispExpr[], span: LispSpan): boolean {
    const upper = callee.toUpperCase();
    if (SPECIAL_FORMS.has(upper)) {
      diagnostics.push(
        makeDiagnostic(
          LispErrorCode.INVALID_SPECIAL_FORM.code,
          LispErrorCode.INVALID_SPECIAL_FORM.id,
          LispErrorCode.INVALID_SPECIAL_FORM.rule,
          LispErrorCode.INVALID_SPECIAL_FORM.severity,
          LispErrorCode.INVALID_SPECIAL_FORM.message(upper, "invalid syntax or missing operands"),
          span,
        ),
      );
      return true;
    }

    if (upper === "NOT" && args.length !== 1) {
      diagnostics.push(
        makeDiagnostic(
          LispErrorCode.ARITY_MISMATCH.code,
          LispErrorCode.ARITY_MISMATCH.id,
          LispErrorCode.ARITY_MISMATCH.rule,
          LispErrorCode.ARITY_MISMATCH.severity,
          LispErrorCode.ARITY_MISMATCH.message(callee, "1", args.length),
          span,
        ),
      );
    } else if (upper === "EXPT" && args.length !== 2) {
      diagnostics.push(
        makeDiagnostic(
          LispErrorCode.ARITY_MISMATCH.code,
          LispErrorCode.ARITY_MISMATCH.id,
          LispErrorCode.ARITY_MISMATCH.rule,
          LispErrorCode.ARITY_MISMATCH.severity,
          LispErrorCode.ARITY_MISMATCH.message(callee, "2", args.length),
          span,
        ),
      );
    } else if (upper === "DIFF" && (args.length < 2 || args.length > 3)) {
      diagnostics.push(
        makeDiagnostic(
          LispErrorCode.ARITY_MISMATCH.code,
          LispErrorCode.ARITY_MISMATCH.id,
          LispErrorCode.ARITY_MISMATCH.rule,
          LispErrorCode.ARITY_MISMATCH.severity,
          LispErrorCode.ARITY_MISMATCH.message(callee, "2 or 3", args.length),
          span,
        ),
      );
    } else if (upper === "INTEGRATE" && (args.length < 2 || args.length > 4)) {
      diagnostics.push(
        makeDiagnostic(
          LispErrorCode.ARITY_MISMATCH.code,
          LispErrorCode.ARITY_MISMATCH.id,
          LispErrorCode.ARITY_MISMATCH.rule,
          LispErrorCode.ARITY_MISMATCH.severity,
          LispErrorCode.ARITY_MISMATCH.message(callee, "2 to 4", args.length),
          span,
        ),
      );
    } else if (upper === "SOLVE" && args.length !== 2) {
      diagnostics.push(
        makeDiagnostic(
          LispErrorCode.ARITY_MISMATCH.code,
          LispErrorCode.ARITY_MISMATCH.id,
          LispErrorCode.ARITY_MISMATCH.rule,
          LispErrorCode.ARITY_MISMATCH.severity,
          LispErrorCode.ARITY_MISMATCH.message(callee, "2", args.length),
          span,
        ),
      );
    } else if (upper === "ODE2" && args.length !== 3) {
      diagnostics.push(
        makeDiagnostic(
          LispErrorCode.ARITY_MISMATCH.code,
          LispErrorCode.ARITY_MISMATCH.id,
          LispErrorCode.ARITY_MISMATCH.rule,
          LispErrorCode.ARITY_MISMATCH.severity,
          LispErrorCode.ARITY_MISMATCH.message(callee, "3", args.length),
          span,
        ),
      );
    }

    const userFn = functionMap.get(upper);
    if (userFn && args.length !== userFn.params.length) {
      diagnostics.push(
        makeDiagnostic(
          LispErrorCode.ARITY_MISMATCH.code,
          LispErrorCode.ARITY_MISMATCH.id,
          LispErrorCode.ARITY_MISMATCH.rule,
          LispErrorCode.ARITY_MISMATCH.severity,
          LispErrorCode.ARITY_MISMATCH.message(callee, String(userFn.params.length), args.length),
          span,
        ),
      );
    }

    return false;
  }

  function checkExpr(expr: LispExpr, scope: ScopeFrame, symbolicContext: boolean): void {
    switch (expr.kind) {
      case "number":
      case "boolean":
      case "string":
        return;

      case "symbol": {
        if (expr.quoted) return;
        const sym = scope.lookup(expr.name);
        if (sym) {
          sym.used = true;
          return;
        }
        if (LISP_BUILTIN_SYMBOLS.has(expr.name.toUpperCase()) || symbolicContext) {
          return;
        }
        diagnostics.push(
          makeDiagnostic(
            LispErrorCode.UNDEFINED_SYMBOL.code,
            LispErrorCode.UNDEFINED_SYMBOL.id,
            LispErrorCode.UNDEFINED_SYMBOL.rule,
            LispErrorCode.UNDEFINED_SYMBOL.severity,
            LispErrorCode.UNDEFINED_SYMBOL.message(expr.name),
            expr.span ?? program.span,
          ),
        );
        return;
      }

      case "unary":
        checkExpr(expr.operand, scope, symbolicContext);
        return;

      case "binary": {
        const nextSymbolic = symbolicContext || expr.op === "=";
        checkExpr(expr.left, scope, nextSymbolic);
        checkExpr(expr.right, scope, nextSymbolic);
        return;
      }

      case "call": {
        const span = expr.span ?? program.span;
        const handledSpecial = checkSpecialFormOrCallArity(expr.callee, expr.args, span);
        if (!handledSpecial && !expr.quoted) {
          const upper = expr.callee.toUpperCase();
          const sym = scope.lookup(expr.callee);
          if (sym) {
            sym.used = true;
          } else if (!LISP_BUILTIN_SYMBOLS.has(upper)) {
            diagnostics.push(
              makeDiagnostic(
                LispErrorCode.UNDEFINED_SYMBOL.code,
                LispErrorCode.UNDEFINED_SYMBOL.id,
                LispErrorCode.UNDEFINED_SYMBOL.rule,
                LispErrorCode.UNDEFINED_SYMBOL.severity,
                LispErrorCode.UNDEFINED_SYMBOL.message(expr.callee),
                span,
              ),
            );
          }
        }
        const argSymbolic =
          symbolicContext || Boolean(expr.quoted) || SYMBOLIC_CAS_CALLEES.has(expr.callee.toUpperCase());
        for (const arg of expr.args) {
          checkExpr(arg, scope, argSymbolic);
        }
        return;
      }

      case "lambda": {
        const lambdaScope = new ScopeFrame(scope);
        const span = expr.span ?? program.span;
        for (const p of expr.params) {
          if (lambdaScope.symbols.has(p.toUpperCase())) {
            diagnostics.push(
              makeDiagnostic(
                LispErrorCode.DUPLICATE_SYMBOL.code,
                LispErrorCode.DUPLICATE_SYMBOL.id,
                LispErrorCode.DUPLICATE_SYMBOL.rule,
                LispErrorCode.DUPLICATE_SYMBOL.severity,
                LispErrorCode.DUPLICATE_SYMBOL.message(p, "parameter"),
                span,
              ),
            );
          } else {
            lambdaScope.define({
              name: p,
              kind: "param",
              span,
              used: false,
              trackUnused: true,
            });
          }
        }
        for (const b of expr.body) {
          checkExpr(b, lambdaScope, symbolicContext);
        }
        for (const sym of lambdaScope.symbols.values()) {
          if (sym.trackUnused && !sym.used) {
            diagnostics.push(
              makeDiagnostic(
                LispErrorCode.UNUSED_SYMBOL.code,
                LispErrorCode.UNUSED_SYMBOL.id,
                LispErrorCode.UNUSED_SYMBOL.rule,
                LispErrorCode.UNUSED_SYMBOL.severity,
                LispErrorCode.UNUSED_SYMBOL.message(sym.name),
                sym.span,
              ),
            );
          }
        }
        return;
      }

      case "cond":
        for (const c of expr.clauses) {
          checkExpr(c.test, scope, symbolicContext);
          checkExpr(c.result, scope, symbolicContext);
        }
        return;

      case "let": {
        const letScope = new ScopeFrame(scope);
        for (const b of expr.bindings) {
          checkExpr(b.value, scope, symbolicContext);
          if (letScope.symbols.has(b.name.toUpperCase())) {
            diagnostics.push(
              makeDiagnostic(
                LispErrorCode.DUPLICATE_SYMBOL.code,
                LispErrorCode.DUPLICATE_SYMBOL.id,
                LispErrorCode.DUPLICATE_SYMBOL.rule,
                LispErrorCode.DUPLICATE_SYMBOL.severity,
                LispErrorCode.DUPLICATE_SYMBOL.message(b.name, "local binding"),
                b.span,
              ),
            );
          } else {
            letScope.define({
              name: b.name,
              kind: "let",
              span: b.span,
              used: false,
              trackUnused: true,
            });
          }
        }
        for (const bodyExpr of expr.body) {
          checkExpr(bodyExpr, letScope, symbolicContext);
        }
        for (const sym of letScope.symbols.values()) {
          if (sym.trackUnused && !sym.used) {
            diagnostics.push(
              makeDiagnostic(
                LispErrorCode.UNUSED_SYMBOL.code,
                LispErrorCode.UNUSED_SYMBOL.id,
                LispErrorCode.UNUSED_SYMBOL.rule,
                LispErrorCode.UNUSED_SYMBOL.severity,
                LispErrorCode.UNUSED_SYMBOL.message(sym.name),
                sym.span,
              ),
            );
          }
        }
        return;
      }

      case "diff":
        checkExpr(expr.expr, scope, true);
        return;

      case "integrate":
        checkExpr(expr.expr, scope, true);
        if (expr.lower) checkExpr(expr.lower, scope, true);
        if (expr.upper) checkExpr(expr.upper, scope, true);
        return;

      case "solve":
        checkExpr(expr.equation, scope, true);
        return;

      case "list":
        for (const el of expr.elements) {
          checkExpr(el, scope, symbolicContext || Boolean(expr.quoted));
        }
        return;
    }
  }

  for (const stmt of program.statements) {
    if (stmt.kind === "defun") {
      const fnScope = new ScopeFrame(globalScope);
      for (const p of stmt.params) {
        if (fnScope.symbols.has(p.toUpperCase())) {
          diagnostics.push(
            makeDiagnostic(
              LispErrorCode.DUPLICATE_SYMBOL.code,
              LispErrorCode.DUPLICATE_SYMBOL.id,
              LispErrorCode.DUPLICATE_SYMBOL.rule,
              LispErrorCode.DUPLICATE_SYMBOL.severity,
              LispErrorCode.DUPLICATE_SYMBOL.message(p, "parameter"),
              stmt.span,
            ),
          );
        } else {
          fnScope.define({
            name: p,
            kind: "param",
            span: stmt.span,
            used: false,
            trackUnused: true,
          });
        }
      }
      for (const bodyExpr of stmt.body) {
        checkExpr(bodyExpr, fnScope, false);
      }
      for (const sym of fnScope.symbols.values()) {
        if (sym.trackUnused && !sym.used) {
          diagnostics.push(
            makeDiagnostic(
              LispErrorCode.UNUSED_SYMBOL.code,
              LispErrorCode.UNUSED_SYMBOL.id,
              LispErrorCode.UNUSED_SYMBOL.rule,
              LispErrorCode.UNUSED_SYMBOL.severity,
              LispErrorCode.UNUSED_SYMBOL.message(sym.name),
              sym.span,
            ),
          );
        }
      }
    } else if (stmt.kind === "setq") {
      checkExpr(stmt.value, globalScope, false);
    } else if (stmt.kind === "equation") {
      checkExpr(stmt.lhs, globalScope, true);
      checkExpr(stmt.rhs, globalScope, true);
    } else {
      checkExpr(stmt.expr, globalScope, false);
    }
  }

  return diagnostics;
}
