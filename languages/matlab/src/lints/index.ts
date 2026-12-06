// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Static analysis and domain lints for Classic MATLAB M-Files (`MAT1001`–`MAT4002`).
 */

import { MatlabErrorCode } from "../errors.js";
import { parseMatlab } from "../parser/index.js";
import type {
  MatlabExpr,
  MatlabFunctionDecl,
  MatlabParseDiagnostic,
  MatlabProgram,
  MatlabSpan,
  MatlabStatement,
} from "../types.js";

export type MatlabDiagnostic = MatlabParseDiagnostic;
export { MatlabErrorCode };

const BUILTIN_MATLAB_SYMBOLS = new Set<string>([
  // Special values & indexing keywords
  "pi",
  "eps",
  "inf",
  "Inf",
  "nan",
  "NaN",
  "i",
  "j",
  "true",
  "false",
  "ans",
  "nargin",
  "nargout",
  "end",
  ":",
  // Elementary math
  "sin",
  "cos",
  "tan",
  "asin",
  "acos",
  "atan",
  "atan2",
  "sinh",
  "cosh",
  "tanh",
  "exp",
  "log",
  "log10",
  "log2",
  "sqrt",
  "abs",
  "sign",
  "floor",
  "ceil",
  "round",
  "fix",
  "mod",
  "rem",
  "real",
  "imag",
  "conj",
  "angle",
  // Matrix & linear algebra (1984 PC-MATLAB core)
  "zeros",
  "ones",
  "eye",
  "rand",
  "randn",
  "magic",
  "diag",
  "triu",
  "tril",
  "size",
  "length",
  "numel",
  "ndims",
  "reshape",
  "transpose",
  "ctranspose",
  "inv",
  "pinv",
  "det",
  "rank",
  "trace",
  "norm",
  "cond",
  "eig",
  "svd",
  "qr",
  "lu",
  "chol",
  "sum",
  "prod",
  "cumsum",
  "cumprod",
  "max",
  "min",
  "mean",
  "median",
  "std",
  "var",
  "sort",
  "find",
  "any",
  "all",
  "linspace",
  "logspace",
  "meshgrid",
  "interp1",
  "interp2",
  "polyval",
  "polyfit",
  "roots",
  // Classic ODE & numerical solvers
  "ode23",
  "ode45",
  "fzero",
  "fmin",
  "quad",
  // I/O & plotting
  "disp",
  "fprintf",
  "sprintf",
  "error",
  "warning",
  "input",
  "plot",
  "semilogx",
  "semilogy",
  "loglog",
  "subplot",
  "figure",
  "hold",
  "grid",
  "xlabel",
  "ylabel",
  "title",
  "legend",
  "axis",
  "clc",
  "clear",
  "who",
  "whos",
  "tic",
  "toc",
]);

function makeDiag(
  entry: (typeof MatlabErrorCode)[keyof typeof MatlabErrorCode],
  message: string,
  span: MatlabSpan,
): MatlabDiagnostic {
  return {
    id: entry.id,
    code: entry.code,
    rule: entry.rule,
    severity: entry.severity,
    message,
    span,
  };
}

function isVectorElementAlias(name: string, definedSymbols: Set<string>): boolean {
  const match = /^([A-Za-z_][A-Za-z0-9_]*?)(\d+)$/.exec(name);
  if (!match) return false;
  const base = match[1];
  return base !== undefined && definedSymbols.has(base);
}

function checkExpr(
  expr: MatlabExpr,
  definedSymbols: Set<string>,
  readSymbols: Set<string>,
  knownFunctions: Set<string>,
  diagnostics: MatlabDiagnostic[],
): void {
  switch (expr.kind) {
    case "number":
    case "string":
      return;
    case "ident": {
      const name = expr.name;
      readSymbols.add(name);
      if (
        !definedSymbols.has(name) &&
        !knownFunctions.has(name) &&
        !BUILTIN_MATLAB_SYMBOLS.has(name) &&
        !isVectorElementAlias(name, definedSymbols)
      ) {
        diagnostics.push(
          makeDiag(MatlabErrorCode.UNDEFINED_SYMBOL, MatlabErrorCode.UNDEFINED_SYMBOL.message(name), expr.span),
        );
      }
      return;
    }
    case "unary":
      checkExpr(expr.operand, definedSymbols, readSymbols, knownFunctions, diagnostics);
      return;
    case "transpose":
      checkExpr(expr.operand, definedSymbols, readSymbols, knownFunctions, diagnostics);
      return;
    case "parens":
      checkExpr(expr.inner, definedSymbols, readSymbols, knownFunctions, diagnostics);
      return;
    case "binary":
      checkExpr(expr.left, definedSymbols, readSymbols, knownFunctions, diagnostics);
      checkExpr(expr.right, definedSymbols, readSymbols, knownFunctions, diagnostics);
      return;
    case "call": {
      readSymbols.add(expr.callee);
      const calleeLower = expr.callee.toLowerCase();
      if (calleeLower === "ode23" || calleeLower === "ode45") {
        if (expr.args.length < 3) {
          diagnostics.push(
            makeDiag(
              MatlabErrorCode.INVALID_ODE_SOLVER_CALL,
              MatlabErrorCode.INVALID_ODE_SOLVER_CALL.message(
                calleeLower,
                "expected at least 3 arguments (odefun, tspan, y0)",
              ),
              expr.span,
            ),
          );
        } else {
          const rhsArg = expr.args[0]!;
          if (rhsArg.kind === "string" && rhsArg.value.trim().length === 0) {
            diagnostics.push(
              makeDiag(
                MatlabErrorCode.INVALID_ODE_SOLVER_CALL,
                MatlabErrorCode.INVALID_ODE_SOLVER_CALL.message(
                  calleeLower,
                  "ODE right-hand-side name cannot be empty",
                ),
                rhsArg.span,
              ),
            );
          }
        }
      } else if (
        !definedSymbols.has(expr.callee) &&
        !knownFunctions.has(expr.callee) &&
        !BUILTIN_MATLAB_SYMBOLS.has(expr.callee)
      ) {
        diagnostics.push(
          makeDiag(MatlabErrorCode.UNDEFINED_SYMBOL, MatlabErrorCode.UNDEFINED_SYMBOL.message(expr.callee), expr.span),
        );
      }
      for (const arg of expr.args) {
        checkExpr(arg, definedSymbols, readSymbols, knownFunctions, diagnostics);
      }
      return;
    }
    case "matrix": {
      if (expr.rows.length > 1) {
        const expectedCols = expr.rows[0]?.length ?? 0;
        for (let r = 1; r < expr.rows.length; r++) {
          const row = expr.rows[r]!;
          if (row.length !== expectedCols) {
            const span = row[0]?.span ?? expr.span;
            diagnostics.push(
              makeDiag(
                MatlabErrorCode.INCONSISTENT_MATRIX_ROW,
                MatlabErrorCode.INCONSISTENT_MATRIX_ROW.message(expectedCols, row.length),
                span,
              ),
            );
            break;
          }
        }
      }
      for (const row of expr.rows) {
        for (const elem of row) {
          checkExpr(elem, definedSymbols, readSymbols, knownFunctions, diagnostics);
        }
      }
      return;
    }
  }
}

function checkStatements(
  statements: MatlabStatement[],
  definedSymbols: Set<string>,
  assignedSymbols: Set<string>,
  readSymbols: Set<string>,
  knownFunctions: Set<string>,
  diagnostics: MatlabDiagnostic[],
): void {
  for (const stmt of statements) {
    switch (stmt.kind) {
      case "assign": {
        if (stmt.indices) {
          for (const idxExpr of stmt.indices) {
            checkExpr(idxExpr, definedSymbols, readSymbols, knownFunctions, diagnostics);
          }
        }
        checkExpr(stmt.expr, definedSymbols, readSymbols, knownFunctions, diagnostics);
        if (stmt.targets && stmt.targets.length > 0) {
          for (const t of stmt.targets) {
            definedSymbols.add(t);
            assignedSymbols.add(t);
          }
        } else {
          definedSymbols.add(stmt.target);
          assignedSymbols.add(stmt.target);
        }
        break;
      }
      case "call": {
        const solverLower = stmt.name.toLowerCase();
        if (solverLower === "ode23" || solverLower === "ode45") {
          if (stmt.args.length < 3) {
            diagnostics.push(
              makeDiag(
                MatlabErrorCode.INVALID_ODE_SOLVER_CALL,
                MatlabErrorCode.INVALID_ODE_SOLVER_CALL.message(
                  solverLower,
                  "expected at least 3 arguments (odefun, tspan, y0)",
                ),
                stmt.span,
              ),
            );
          }
        } else if (
          !definedSymbols.has(stmt.name) &&
          !knownFunctions.has(stmt.name) &&
          !BUILTIN_MATLAB_SYMBOLS.has(stmt.name)
        ) {
          diagnostics.push(
            makeDiag(MatlabErrorCode.UNDEFINED_SYMBOL, MatlabErrorCode.UNDEFINED_SYMBOL.message(stmt.name), stmt.span),
          );
        }
        for (const arg of stmt.args) {
          checkExpr(arg, definedSymbols, readSymbols, knownFunctions, diagnostics);
        }
        break;
      }
      case "expr": {
        checkExpr(stmt.expr, definedSymbols, readSymbols, knownFunctions, diagnostics);
        break;
      }
      case "for": {
        checkExpr(stmt.rangeExpr, definedSymbols, readSymbols, knownFunctions, diagnostics);
        definedSymbols.add(stmt.iterator);
        assignedSymbols.add(stmt.iterator);
        readSymbols.add(stmt.iterator);
        checkStatements(stmt.body, definedSymbols, assignedSymbols, readSymbols, knownFunctions, diagnostics);
        break;
      }
      case "while": {
        checkExpr(stmt.condition, definedSymbols, readSymbols, knownFunctions, diagnostics);
        checkStatements(stmt.body, definedSymbols, assignedSymbols, readSymbols, knownFunctions, diagnostics);
        break;
      }
      case "if": {
        checkExpr(stmt.condition, definedSymbols, readSymbols, knownFunctions, diagnostics);
        checkStatements(stmt.thenBody, definedSymbols, assignedSymbols, readSymbols, knownFunctions, diagnostics);
        for (const branch of stmt.elseIfBranches) {
          checkExpr(branch.condition, definedSymbols, readSymbols, knownFunctions, diagnostics);
          checkStatements(branch.body, definedSymbols, assignedSymbols, readSymbols, knownFunctions, diagnostics);
        }
        checkStatements(stmt.elseBody, definedSymbols, assignedSymbols, readSymbols, knownFunctions, diagnostics);
        break;
      }
      case "global": {
        for (const name of stmt.names) {
          definedSymbols.add(name);
        }
        break;
      }
      case "return":
      case "break":
        break;
    }
  }
}

function checkFunction(fn: MatlabFunctionDecl, knownFunctions: Set<string>, diagnostics: MatlabDiagnostic[]): void {
  const definedSymbols = new Set<string>(fn.inputs);
  const assignedSymbols = new Set<string>();
  const readSymbols = new Set<string>();

  checkStatements(fn.body, definedSymbols, assignedSymbols, readSymbols, knownFunctions, diagnostics);

  for (const outName of fn.outputs) {
    if (!assignedSymbols.has(outName)) {
      diagnostics.push(
        makeDiag(
          MatlabErrorCode.UNASSIGNED_FUNCTION_OUTPUT,
          MatlabErrorCode.UNASSIGNED_FUNCTION_OUTPUT.message(outName, fn.name),
          fn.span,
        ),
      );
    }
  }

  const outputSet = new Set(fn.outputs);
  for (const assigned of assignedSymbols) {
    if (!outputSet.has(assigned) && !readSymbols.has(assigned)) {
      diagnostics.push(
        makeDiag(MatlabErrorCode.UNUSED_VARIABLE, MatlabErrorCode.UNUSED_VARIABLE.message(assigned), fn.span),
      );
    }
  }
}

/**
 * Runs static lint checks on Classic MATLAB source text or a parsed `MatlabProgram`.
 */
export function lintMatlab(textOrProgram: string | MatlabProgram): MatlabDiagnostic[] {
  const program = typeof textOrProgram === "string" ? parseMatlab(textOrProgram) : textOrProgram;
  const diagnostics: MatlabDiagnostic[] = [...program.parseDiagnostics];

  const seenFunctions = new Set<string>();
  const knownFunctions = new Set<string>();
  for (const fn of program.functions) {
    if (seenFunctions.has(fn.name)) {
      diagnostics.push(
        makeDiag(MatlabErrorCode.DUPLICATE_FUNCTION, MatlabErrorCode.DUPLICATE_FUNCTION.message(fn.name), fn.span),
      );
    }
    seenFunctions.add(fn.name);
    knownFunctions.add(fn.name);
  }

  for (const fn of program.functions) {
    checkFunction(fn, knownFunctions, diagnostics);
  }

  if (program.statements.length > 0) {
    const definedSymbols = new Set<string>();
    const assignedSymbols = new Set<string>();
    const readSymbols = new Set<string>();
    checkStatements(program.statements, definedSymbols, assignedSymbols, readSymbols, knownFunctions, diagnostics);
  }

  return diagnostics;
}
