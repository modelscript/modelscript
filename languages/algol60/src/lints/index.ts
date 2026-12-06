// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Static Analysis & Linter for `@modelscript/algol60`.
 *
 * Implements diagnostic rules ALG601001–ALG604002 for syntax/block balance,
 * duplicate declarations, undefined symbols, procedure parameter specifications,
 * and unused variables.
 */

import { Algol60ErrorCode, type Algol60DiagnosticSeverity } from "../errors.js";
import { parseAlgol60 } from "../parser/index.js";
import type { Algol60Declaration, Algol60Expr, Algol60Program, Algol60Span, Algol60Statement } from "../types.js";

export interface Algol60Diagnostic {
  code: number;
  id: string;
  rule: string;
  severity: Algol60DiagnosticSeverity;
  message: string;
  line: number;
  column: number;
  startOffset: number;
  endOffset: number;
}

export const ALGOL60_BUILTIN_PROCEDURES = new Set<string>([
  "abs",
  "sign",
  "sqrt",
  "sin",
  "cos",
  "arctan",
  "ln",
  "exp",
  "entier",
  "print",
  "write",
  "read",
  "outreal",
  "outinteger",
  "outstring",
  "inreal",
  "ininteger",
  "newline",
  "space",
]);

interface ScopeSymbol {
  name: string;
  kind: "var" | "array" | "procedure" | "param" | "label";
  span: Algol60Span;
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
    const local = this.symbols.get(name);
    if (local) return local;
    return this.parent?.lookup(name);
  }
}

function makeDiagnostic(
  code: number,
  id: string,
  rule: string,
  severity: Algol60DiagnosticSeverity,
  message: string,
  span: Algol60Span,
): Algol60Diagnostic {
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
 * Runs static semantic analysis on an ALGOL 60 source string or parsed `Algol60Program`.
 */
export function lintAlgol60(textOrProgram: string | Algol60Program): Algol60Diagnostic[] {
  const program = typeof textOrProgram === "string" ? parseAlgol60(textOrProgram) : textOrProgram;
  const diagnostics: Algol60Diagnostic[] = [];

  for (const err of program.parseDiagnostics) {
    diagnostics.push(makeDiagnostic(err.code, err.id, err.rule, "error", err.message, err.span));
  }

  if (!program.hasProgramBlock && program.parseDiagnostics.length === 0) {
    diagnostics.push(
      makeDiagnostic(
        Algol60ErrorCode.MISSING_PROGRAM_BLOCK.code,
        Algol60ErrorCode.MISSING_PROGRAM_BLOCK.id,
        Algol60ErrorCode.MISSING_PROGRAM_BLOCK.rule,
        Algol60ErrorCode.MISSING_PROGRAM_BLOCK.severity,
        Algol60ErrorCode.MISSING_PROGRAM_BLOCK.message(),
        program.span,
      ),
    );
  }

  function checkExpr(expr: Algol60Expr, scope: ScopeFrame): void {
    switch (expr.kind) {
      case "number":
      case "boolean":
      case "string":
        return;
      case "ident": {
        const sym = scope.lookup(expr.name);
        if (sym) {
          sym.used = true;
          return;
        }
        if (ALGOL60_BUILTIN_PROCEDURES.has(expr.name)) return;
        const span = expr.span ?? program.span;
        diagnostics.push(
          makeDiagnostic(
            Algol60ErrorCode.UNDEFINED_SYMBOL.code,
            Algol60ErrorCode.UNDEFINED_SYMBOL.id,
            Algol60ErrorCode.UNDEFINED_SYMBOL.rule,
            Algol60ErrorCode.UNDEFINED_SYMBOL.severity,
            Algol60ErrorCode.UNDEFINED_SYMBOL.message(expr.name),
            span,
          ),
        );
        return;
      }
      case "unary":
        checkExpr(expr.operand, scope);
        return;
      case "binary":
        checkExpr(expr.left, scope);
        checkExpr(expr.right, scope);
        return;
      case "call": {
        const sym = scope.lookup(expr.callee);
        if (sym) {
          sym.used = true;
        } else if (!ALGOL60_BUILTIN_PROCEDURES.has(expr.callee)) {
          diagnostics.push(
            makeDiagnostic(
              Algol60ErrorCode.UNDEFINED_SYMBOL.code,
              Algol60ErrorCode.UNDEFINED_SYMBOL.id,
              Algol60ErrorCode.UNDEFINED_SYMBOL.rule,
              Algol60ErrorCode.UNDEFINED_SYMBOL.severity,
              Algol60ErrorCode.UNDEFINED_SYMBOL.message(expr.callee),
              expr.span ?? program.span,
            ),
          );
        }
        for (const arg of expr.args) {
          checkExpr(arg, scope);
        }
        return;
      }
      case "subscript": {
        const sym = scope.lookup(expr.target);
        if (sym) {
          sym.used = true;
        } else {
          diagnostics.push(
            makeDiagnostic(
              Algol60ErrorCode.UNDEFINED_SYMBOL.code,
              Algol60ErrorCode.UNDEFINED_SYMBOL.id,
              Algol60ErrorCode.UNDEFINED_SYMBOL.rule,
              Algol60ErrorCode.UNDEFINED_SYMBOL.severity,
              Algol60ErrorCode.UNDEFINED_SYMBOL.message(expr.target),
              expr.span ?? program.span,
            ),
          );
        }
        for (const idx of expr.indices) {
          checkExpr(idx, scope);
        }
        return;
      }
      case "conditional":
        checkExpr(expr.condition, scope);
        checkExpr(expr.thenExpr, scope);
        checkExpr(expr.elseExpr, scope);
        return;
    }
  }

  function registerLabels(stmts: Algol60Statement[], scope: ScopeFrame): void {
    for (const stmt of stmts) {
      if (stmt.kind === "label") {
        if (!scope.symbols.has(stmt.label)) {
          scope.symbols.set(stmt.label, {
            name: stmt.label,
            kind: "label",
            span: stmt.span,
            used: true,
            trackUnused: false,
          });
        }
        if (stmt.statement) {
          registerLabels([stmt.statement], scope);
        }
      }
    }
  }

  function checkBlock(
    declarations: Algol60Declaration[],
    statements: Algol60Statement[],
    parentScope: ScopeFrame | null,
    extraParams?: { names: string[]; span: Algol60Span; returnProcName?: string | undefined },
  ): void {
    const scope = new ScopeFrame(parentScope);

    if (extraParams) {
      if (extraParams.returnProcName) {
        scope.symbols.set(extraParams.returnProcName, {
          name: extraParams.returnProcName,
          kind: "procedure",
          span: extraParams.span,
          used: true,
          trackUnused: false,
        });
      }
      for (const paramName of extraParams.names) {
        if (scope.symbols.has(paramName)) {
          diagnostics.push(
            makeDiagnostic(
              Algol60ErrorCode.DUPLICATE_SYMBOL.code,
              Algol60ErrorCode.DUPLICATE_SYMBOL.id,
              Algol60ErrorCode.DUPLICATE_SYMBOL.rule,
              Algol60ErrorCode.DUPLICATE_SYMBOL.severity,
              Algol60ErrorCode.DUPLICATE_SYMBOL.message(paramName, "parameter"),
              extraParams.span,
            ),
          );
        } else {
          scope.symbols.set(paramName, {
            name: paramName,
            kind: "param",
            span: extraParams.span,
            used: false,
            trackUnused: false,
          });
        }
      }
    }

    for (const decl of declarations) {
      const existing = scope.symbols.get(decl.name);
      const declKindLabel = decl.kind === "var" ? decl.varType : decl.kind === "array" ? "array" : "procedure";
      if (existing) {
        diagnostics.push(
          makeDiagnostic(
            Algol60ErrorCode.DUPLICATE_SYMBOL.code,
            Algol60ErrorCode.DUPLICATE_SYMBOL.id,
            Algol60ErrorCode.DUPLICATE_SYMBOL.rule,
            Algol60ErrorCode.DUPLICATE_SYMBOL.severity,
            Algol60ErrorCode.DUPLICATE_SYMBOL.message(decl.name, declKindLabel),
            decl.span,
          ),
        );
      } else {
        scope.symbols.set(decl.name, {
          name: decl.name,
          kind: decl.kind,
          span: decl.span,
          used: false,
          trackUnused: decl.kind === "var" || decl.kind === "array",
        });
      }

      if (decl.kind === "array") {
        for (const b of decl.bounds) {
          checkExpr(b.lower, scope);
          checkExpr(b.upper, scope);
        }
      }
    }

    registerLabels(statements, scope);

    // Check procedure specifications & bodies after block declarations are registered (allows mutual recursion)
    for (const decl of declarations) {
      if (decl.kind === "procedure") {
        const paramSet = new Set(decl.params);
        for (const spec of decl.specs) {
          for (const specName of spec.names) {
            if (!paramSet.has(specName)) {
              if (spec.kind === "value") {
                diagnostics.push(
                  makeDiagnostic(
                    Algol60ErrorCode.VALUE_SPEC_WITHOUT_PARAM.code,
                    Algol60ErrorCode.VALUE_SPEC_WITHOUT_PARAM.id,
                    Algol60ErrorCode.VALUE_SPEC_WITHOUT_PARAM.rule,
                    Algol60ErrorCode.VALUE_SPEC_WITHOUT_PARAM.severity,
                    Algol60ErrorCode.VALUE_SPEC_WITHOUT_PARAM.message(specName, decl.name),
                    spec.span,
                  ),
                );
              } else {
                diagnostics.push(
                  makeDiagnostic(
                    Algol60ErrorCode.TYPE_SPEC_WITHOUT_PARAM.code,
                    Algol60ErrorCode.TYPE_SPEC_WITHOUT_PARAM.id,
                    Algol60ErrorCode.TYPE_SPEC_WITHOUT_PARAM.rule,
                    Algol60ErrorCode.TYPE_SPEC_WITHOUT_PARAM.severity,
                    Algol60ErrorCode.TYPE_SPEC_WITHOUT_PARAM.message(specName, decl.name),
                    spec.span,
                  ),
                );
              }
            }
          }
        }
        checkBlock(decl.declarations, decl.body, scope, {
          names: decl.params,
          span: decl.span,
          returnProcName: decl.name,
        });
      }
    }

    for (const stmt of statements) {
      checkStatement(stmt, scope);
    }

    for (const sym of scope.symbols.values()) {
      if (sym.trackUnused && !sym.used) {
        diagnostics.push(
          makeDiagnostic(
            Algol60ErrorCode.UNUSED_VARIABLE.code,
            Algol60ErrorCode.UNUSED_VARIABLE.id,
            Algol60ErrorCode.UNUSED_VARIABLE.rule,
            Algol60ErrorCode.UNUSED_VARIABLE.severity,
            Algol60ErrorCode.UNUSED_VARIABLE.message(sym.name),
            sym.span,
          ),
        );
      }
    }
  }

  function checkStatement(stmt: Algol60Statement, scope: ScopeFrame): void {
    switch (stmt.kind) {
      case "empty":
        return;
      case "assign": {
        const targetSym = scope.lookup(stmt.target);
        if (targetSym) {
          targetSym.used = true;
        } else {
          diagnostics.push(
            makeDiagnostic(
              Algol60ErrorCode.UNDEFINED_SYMBOL.code,
              Algol60ErrorCode.UNDEFINED_SYMBOL.id,
              Algol60ErrorCode.UNDEFINED_SYMBOL.rule,
              Algol60ErrorCode.UNDEFINED_SYMBOL.severity,
              Algol60ErrorCode.UNDEFINED_SYMBOL.message(stmt.target),
              stmt.span,
            ),
          );
        }
        if (stmt.indices) {
          for (const idx of stmt.indices) {
            checkExpr(idx, scope);
          }
        }
        checkExpr(stmt.expr, scope);
        return;
      }
      case "block":
        checkBlock(stmt.declarations, stmt.statements, scope);
        return;
      case "for": {
        const loopVarSym = scope.lookup(stmt.variable);
        if (loopVarSym) {
          loopVarSym.used = true;
        } else {
          diagnostics.push(
            makeDiagnostic(
              Algol60ErrorCode.UNDEFINED_SYMBOL.code,
              Algol60ErrorCode.UNDEFINED_SYMBOL.id,
              Algol60ErrorCode.UNDEFINED_SYMBOL.rule,
              Algol60ErrorCode.UNDEFINED_SYMBOL.severity,
              Algol60ErrorCode.UNDEFINED_SYMBOL.message(stmt.variable),
              stmt.span,
            ),
          );
        }
        checkExpr(stmt.startExpr, scope);
        if (stmt.stepExpr) checkExpr(stmt.stepExpr, scope);
        if (stmt.untilExpr) checkExpr(stmt.untilExpr, scope);
        if (stmt.whileExpr) checkExpr(stmt.whileExpr, scope);
        checkStatement(stmt.body, scope);
        return;
      }
      case "if":
        checkExpr(stmt.condition, scope);
        checkStatement(stmt.thenBranch, scope);
        if (stmt.elseBranch) checkStatement(stmt.elseBranch, scope);
        return;
      case "call": {
        const sym = scope.lookup(stmt.callee);
        if (sym) {
          sym.used = true;
        } else if (!ALGOL60_BUILTIN_PROCEDURES.has(stmt.callee)) {
          diagnostics.push(
            makeDiagnostic(
              Algol60ErrorCode.UNDEFINED_SYMBOL.code,
              Algol60ErrorCode.UNDEFINED_SYMBOL.id,
              Algol60ErrorCode.UNDEFINED_SYMBOL.rule,
              Algol60ErrorCode.UNDEFINED_SYMBOL.severity,
              Algol60ErrorCode.UNDEFINED_SYMBOL.message(stmt.callee),
              stmt.span,
            ),
          );
        }
        for (const arg of stmt.args) {
          checkExpr(arg, scope);
        }
        return;
      }
      case "goto": {
        if (stmt.label && !scope.lookup(stmt.label)) {
          diagnostics.push(
            makeDiagnostic(
              Algol60ErrorCode.UNDEFINED_SYMBOL.code,
              Algol60ErrorCode.UNDEFINED_SYMBOL.id,
              Algol60ErrorCode.UNDEFINED_SYMBOL.rule,
              Algol60ErrorCode.UNDEFINED_SYMBOL.severity,
              Algol60ErrorCode.UNDEFINED_SYMBOL.message(stmt.label),
              stmt.span,
            ),
          );
        }
        return;
      }
      case "label":
        if (stmt.statement) {
          checkStatement(stmt.statement, scope);
        }
        return;
    }
  }

  checkBlock(program.declarations, program.statements, null);
  return diagnostics;
}
