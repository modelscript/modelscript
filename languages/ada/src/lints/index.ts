// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Semantic and structural linter for Ada 83 / Ada 95 compilation units.
 */

import { AdaErrorCode } from "../errors.js";
import { parseAda } from "../parser/index.js";
import type {
  AdaExpr,
  AdaPackageUnit,
  AdaProgram,
  AdaSpan,
  AdaStatement,
  AdaSubprogram,
  AdaTypeDecl,
  AdaVarDecl,
} from "../types.js";

export interface AdaDiagnostic {
  code: number;
  id: string;
  rule: string;
  severity: "error" | "warning" | "info";
  message: string;
  span: AdaSpan;
  symbolName?: string | undefined;
}

interface SymbolEntry {
  name: string;
  kind: "constant" | "variable" | "param_in" | "param_out" | "param_inout" | "type" | "subprogram";
  span: AdaSpan;
  referenced: boolean;
  trackUnused: boolean;
}

const ADA_BUILTINS = new Set<string>([
  "float",
  "long_float",
  "short_float",
  "integer",
  "natural",
  "positive",
  "short_integer",
  "long_integer",
  "boolean",
  "character",
  "string",
  "duration",
  "standard",
  "ada",
  "text_io",
  "numerics",
  "true",
  "false",
  "pi",
  "e",
  "sin",
  "cos",
  "tan",
  "arcsin",
  "arccos",
  "arctan",
  "sqrt",
  "abs",
  "exp",
  "log",
  "min",
  "max",
  "put",
  "put_line",
  "new_line",
]);

function baseIdentifier(name: string): string {
  const dot = name.indexOf(".");
  return (dot >= 0 ? name.slice(0, dot) : name).toLowerCase();
}

function hasReturnStatement(stmts: AdaStatement[]): boolean {
  for (const stmt of stmts) {
    if (stmt.kind === "return") return true;
    if (stmt.kind === "if") {
      if (hasReturnStatement(stmt.thenBranch)) return true;
      for (const b of stmt.elsifBranches) {
        if (hasReturnStatement(b.body)) return true;
      }
      if (hasReturnStatement(stmt.elseBranch)) return true;
    } else if (stmt.kind === "loop") {
      if (hasReturnStatement(stmt.body)) return true;
    }
  }
  return false;
}

/**
 * Lints an Ada source string or parsed {@link AdaProgram} using {@link AdaErrorCode}.
 */
export function lintAda(textOrProgram: string | AdaProgram): AdaDiagnostic[] {
  const program = typeof textOrProgram === "string" ? parseAda(textOrProgram) : textOrProgram;
  const diagnostics: AdaDiagnostic[] = [];

  for (const pd of program.parseDiagnostics) {
    diagnostics.push({
      code: pd.code,
      id: pd.id,
      rule: pd.rule,
      severity: pd.severity,
      message: pd.message,
      span: pd.span,
    });
  }

  const importedPrefixes = new Set<string>();
  for (const cc of program.contextClauses) {
    for (const u of cc.units) {
      importedPrefixes.add(baseIdentifier(u));
    }
  }

  const scopes: Array<Map<string, SymbolEntry>> = [new Map<string, SymbolEntry>()];
  const allTrackedSymbols: SymbolEntry[] = [];

  const currentScope = (): Map<string, SymbolEntry> => {
    const top = scopes[scopes.length - 1];
    if (top !== undefined) return top;
    const fallback = new Map<string, SymbolEntry>();
    scopes.push(fallback);
    return fallback;
  };

  const lookupSymbol = (name: string): SymbolEntry | undefined => {
    const key = baseIdentifier(name);
    for (let i = scopes.length - 1; i >= 0; i--) {
      const scope = scopes[i];
      const hit = scope?.get(key);
      if (hit !== undefined) return hit;
    }
    return undefined;
  };

  const declareSymbol = (entry: SymbolEntry, kindLabel: string): void => {
    const key = entry.name.toLowerCase();
    const scope = currentScope();
    if (scope.has(key)) {
      diagnostics.push({
        code: AdaErrorCode.DUPLICATE_DECLARATION.code,
        id: AdaErrorCode.DUPLICATE_DECLARATION.id,
        rule: AdaErrorCode.DUPLICATE_DECLARATION.rule,
        severity: AdaErrorCode.DUPLICATE_DECLARATION.severity,
        message: AdaErrorCode.DUPLICATE_DECLARATION.message(entry.name, kindLabel),
        span: entry.span,
        symbolName: entry.name,
      });
      return;
    }
    scope.set(key, entry);
    allTrackedSymbols.push(entry);
  };

  const checkTypeDecl = (td: AdaTypeDecl): void => {
    declareSymbol(
      {
        name: td.name,
        kind: "type",
        span: td.span,
        referenced: true,
        trackUnused: false,
      },
      td.kind,
    );

    if (td.digits !== undefined && td.digits <= 0) {
      diagnostics.push({
        code: AdaErrorCode.INVALID_RANGE_BOUNDS.code,
        id: AdaErrorCode.INVALID_RANGE_BOUNDS.id,
        rule: AdaErrorCode.INVALID_RANGE_BOUNDS.rule,
        severity: AdaErrorCode.INVALID_RANGE_BOUNDS.severity,
        message: AdaErrorCode.INVALID_RANGE_BOUNDS.message(td.name, `digits must be positive (got ${td.digits})`),
        span: td.span,
        symbolName: td.name,
      });
    }
    if (td.delta !== undefined && td.delta <= 0) {
      diagnostics.push({
        code: AdaErrorCode.INVALID_RANGE_BOUNDS.code,
        id: AdaErrorCode.INVALID_RANGE_BOUNDS.id,
        rule: AdaErrorCode.INVALID_RANGE_BOUNDS.rule,
        severity: AdaErrorCode.INVALID_RANGE_BOUNDS.severity,
        message: AdaErrorCode.INVALID_RANGE_BOUNDS.message(td.name, `delta must be positive (got ${td.delta})`),
        span: td.span,
        symbolName: td.name,
      });
    }
    if (td.rangeLow !== undefined && td.rangeHigh !== undefined && td.rangeLow > td.rangeHigh) {
      diagnostics.push({
        code: AdaErrorCode.INVALID_RANGE_BOUNDS.code,
        id: AdaErrorCode.INVALID_RANGE_BOUNDS.id,
        rule: AdaErrorCode.INVALID_RANGE_BOUNDS.rule,
        severity: AdaErrorCode.INVALID_RANGE_BOUNDS.severity,
        message: AdaErrorCode.INVALID_RANGE_BOUNDS.message(
          td.name,
          `lower bound ${td.rangeLow} exceeds upper bound ${td.rangeHigh}`,
        ),
        span: td.span,
        symbolName: td.name,
      });
    }
    if (td.enumLiterals !== undefined) {
      for (const lit of td.enumLiterals) {
        currentScope().set(lit.toLowerCase(), {
          name: lit,
          kind: "constant",
          span: td.span,
          referenced: true,
          trackUnused: false,
        });
      }
    }
  };

  const checkIdentifierRef = (name: string, span: AdaSpan): void => {
    const key = baseIdentifier(name);
    if (ADA_BUILTINS.has(key) || importedPrefixes.has(key)) {
      return;
    }
    const found = lookupSymbol(name);
    if (found !== undefined) {
      found.referenced = true;
      return;
    }
    diagnostics.push({
      code: AdaErrorCode.UNDEFINED_SYMBOL.code,
      id: AdaErrorCode.UNDEFINED_SYMBOL.id,
      rule: AdaErrorCode.UNDEFINED_SYMBOL.rule,
      severity: AdaErrorCode.UNDEFINED_SYMBOL.severity,
      message: AdaErrorCode.UNDEFINED_SYMBOL.message(name),
      span,
      symbolName: name,
    });
  };

  const checkExpr = (expr: AdaExpr): void => {
    switch (expr.kind) {
      case "ident":
        checkIdentifierRef(expr.name, expr.span);
        break;
      case "attribute":
        checkIdentifierRef(expr.prefix, expr.span);
        break;
      case "unary":
        checkExpr(expr.operand);
        break;
      case "binary":
        checkExpr(expr.left);
        checkExpr(expr.right);
        break;
      case "call":
        checkIdentifierRef(expr.callee, expr.span);
        for (const arg of expr.args) {
          checkExpr(arg);
        }
        break;
      case "number":
      case "boolean":
      case "string":
        break;
    }
  };

  const checkVarDecls = (decls: AdaVarDecl[], trackUnused: boolean): void => {
    for (const decl of decls) {
      if (decl.initialExpr !== undefined) {
        checkExpr(decl.initialExpr);
      }
      declareSymbol(
        {
          name: decl.name,
          kind: decl.isConstant ? "constant" : "variable",
          span: decl.span,
          referenced: false,
          trackUnused,
        },
        decl.isConstant ? "constant" : "variable",
      );
    }
  };

  const checkStatements = (
    stmts: AdaStatement[],
    subprogramKind: "procedure" | "function" | null,
    subName: string,
  ): void => {
    for (const stmt of stmts) {
      switch (stmt.kind) {
        case "assignment": {
          const sym = lookupSymbol(stmt.target);
          const key = baseIdentifier(stmt.target);
          if (sym === undefined && !ADA_BUILTINS.has(key) && !importedPrefixes.has(key)) {
            diagnostics.push({
              code: AdaErrorCode.UNDEFINED_SYMBOL.code,
              id: AdaErrorCode.UNDEFINED_SYMBOL.id,
              rule: AdaErrorCode.UNDEFINED_SYMBOL.rule,
              severity: AdaErrorCode.UNDEFINED_SYMBOL.severity,
              message: AdaErrorCode.UNDEFINED_SYMBOL.message(stmt.target),
              span: stmt.span,
              symbolName: stmt.target,
            });
          } else if (sym !== undefined) {
            sym.referenced = true;
            if (sym.kind === "constant") {
              diagnostics.push({
                code: AdaErrorCode.CONSTANT_ASSIGNMENT.code,
                id: AdaErrorCode.CONSTANT_ASSIGNMENT.id,
                rule: AdaErrorCode.CONSTANT_ASSIGNMENT.rule,
                severity: AdaErrorCode.CONSTANT_ASSIGNMENT.severity,
                message: AdaErrorCode.CONSTANT_ASSIGNMENT.message(stmt.target, "declared as constant"),
                span: stmt.span,
                symbolName: stmt.target,
              });
            } else if (sym.kind === "param_in") {
              diagnostics.push({
                code: AdaErrorCode.CONSTANT_ASSIGNMENT.code,
                id: AdaErrorCode.CONSTANT_ASSIGNMENT.id,
                rule: AdaErrorCode.CONSTANT_ASSIGNMENT.rule,
                severity: AdaErrorCode.CONSTANT_ASSIGNMENT.severity,
                message: AdaErrorCode.CONSTANT_ASSIGNMENT.message(stmt.target, "an 'in' mode parameter"),
                span: stmt.span,
                symbolName: stmt.target,
              });
            }
          }
          checkExpr(stmt.expr);
          break;
        }
        case "call":
          checkIdentifierRef(stmt.callee, stmt.span);
          for (const arg of stmt.args) {
            checkExpr(arg);
          }
          break;
        case "return":
          if (stmt.expr !== undefined) {
            checkExpr(stmt.expr);
            if (subprogramKind === "procedure") {
              diagnostics.push({
                code: AdaErrorCode.MISSING_RETURN_TYPE.code,
                id: AdaErrorCode.MISSING_RETURN_TYPE.id,
                rule: AdaErrorCode.MISSING_RETURN_TYPE.rule,
                severity: AdaErrorCode.MISSING_RETURN_TYPE.severity,
                message: AdaErrorCode.MISSING_RETURN_TYPE.message(subName, "a procedure cannot return a value"),
                span: stmt.span,
                symbolName: subName,
              });
            }
          } else if (subprogramKind === "function") {
            diagnostics.push({
              code: AdaErrorCode.MISSING_RETURN_TYPE.code,
              id: AdaErrorCode.MISSING_RETURN_TYPE.id,
              rule: AdaErrorCode.MISSING_RETURN_TYPE.rule,
              severity: AdaErrorCode.MISSING_RETURN_TYPE.severity,
              message: AdaErrorCode.MISSING_RETURN_TYPE.message(subName, "a function must return a value"),
              span: stmt.span,
              symbolName: subName,
            });
          }
          break;
        case "null":
          break;
        case "if":
          checkExpr(stmt.condition);
          checkStatements(stmt.thenBranch, subprogramKind, subName);
          for (const branch of stmt.elsifBranches) {
            checkExpr(branch.condition);
            checkStatements(branch.body, subprogramKind, subName);
          }
          checkStatements(stmt.elseBranch, subprogramKind, subName);
          break;
        case "loop":
          if (stmt.rangeLow !== undefined) checkExpr(stmt.rangeLow);
          if (stmt.rangeHigh !== undefined) checkExpr(stmt.rangeHigh);
          if (stmt.condition !== undefined) checkExpr(stmt.condition);
          scopes.push(new Map<string, SymbolEntry>());
          if (stmt.loopVar !== undefined) {
            currentScope().set(stmt.loopVar.toLowerCase(), {
              name: stmt.loopVar,
              kind: "constant",
              span: stmt.span,
              referenced: true,
              trackUnused: false,
            });
          }
          checkStatements(stmt.body, subprogramKind, subName);
          scopes.pop();
          break;
      }
    }
  };

  const checkSubprogram = (sub: AdaSubprogram): void => {
    const scope = currentScope();
    const subKey = sub.name.toLowerCase();
    if (!scope.has(subKey)) {
      scope.set(subKey, {
        name: sub.name,
        kind: "subprogram",
        span: sub.span,
        referenced: true,
        trackUnused: false,
      });
    }

    if (sub.kind === "function" && sub.returnType === undefined) {
      diagnostics.push({
        code: AdaErrorCode.MISSING_RETURN_TYPE.code,
        id: AdaErrorCode.MISSING_RETURN_TYPE.id,
        rule: AdaErrorCode.MISSING_RETURN_TYPE.rule,
        severity: AdaErrorCode.MISSING_RETURN_TYPE.severity,
        message: AdaErrorCode.MISSING_RETURN_TYPE.message(sub.name, "function requires a 'return' type"),
        span: sub.span,
        symbolName: sub.name,
      });
    }

    scopes.push(new Map<string, SymbolEntry>());
    for (const p of sub.params) {
      const pKind: SymbolEntry["kind"] = p.mode === "in" ? "param_in" : p.mode === "out" ? "param_out" : "param_inout";
      declareSymbol(
        {
          name: p.name,
          kind: pKind,
          span: p.span,
          referenced: sub.isSpecOnly,
          trackUnused: false,
        },
        "parameter",
      );
    }

    for (const td of sub.typeDecls) {
      checkTypeDecl(td);
    }
    checkVarDecls(sub.declarations, !sub.isSpecOnly);
    checkStatements(sub.statements, sub.kind, sub.name);

    if (
      !sub.isSpecOnly &&
      sub.kind === "function" &&
      sub.returnType !== undefined &&
      !hasReturnStatement(sub.statements)
    ) {
      diagnostics.push({
        code: AdaErrorCode.MISSING_RETURN_TYPE.code,
        id: AdaErrorCode.MISSING_RETURN_TYPE.id,
        rule: AdaErrorCode.MISSING_RETURN_TYPE.rule,
        severity: AdaErrorCode.MISSING_RETURN_TYPE.severity,
        message: AdaErrorCode.MISSING_RETURN_TYPE.message(
          sub.name,
          "function body must contain at least one 'return' statement",
        ),
        span: sub.span,
        symbolName: sub.name,
      });
    }

    if (!sub.isSpecOnly && sub.typeDecls.length === 0 && sub.declarations.length === 0 && sub.statements.length === 0) {
      diagnostics.push({
        code: AdaErrorCode.EMPTY_UNIT.code,
        id: AdaErrorCode.EMPTY_UNIT.id,
        rule: AdaErrorCode.EMPTY_UNIT.rule,
        severity: AdaErrorCode.EMPTY_UNIT.severity,
        message: AdaErrorCode.EMPTY_UNIT.message(sub.name),
        span: sub.span,
        symbolName: sub.name,
      });
    }

    scopes.pop();
  };

  const checkPackage = (pkg: AdaPackageUnit): void => {
    scopes.push(new Map<string, SymbolEntry>());
    for (const td of pkg.typeDecls) {
      checkTypeDecl(td);
    }
    checkVarDecls(pkg.declarations, pkg.isBody);
    for (const sub of pkg.subprograms) {
      checkSubprogram(sub);
    }
    for (const task of pkg.tasks) {
      scopes.push(new Map<string, SymbolEntry>());
      for (const td of task.typeDecls) checkTypeDecl(td);
      checkVarDecls(task.declarations, task.isBody);
      for (const sub of task.subprograms) checkSubprogram(sub);
      checkStatements(task.statements, null, task.name);
      scopes.pop();
    }
    checkStatements(pkg.statements, null, pkg.name);

    if (
      pkg.isBody &&
      pkg.typeDecls.length === 0 &&
      pkg.declarations.length === 0 &&
      pkg.subprograms.length === 0 &&
      pkg.tasks.length === 0 &&
      pkg.statements.length === 0
    ) {
      diagnostics.push({
        code: AdaErrorCode.EMPTY_UNIT.code,
        id: AdaErrorCode.EMPTY_UNIT.id,
        rule: AdaErrorCode.EMPTY_UNIT.rule,
        severity: AdaErrorCode.EMPTY_UNIT.severity,
        message: AdaErrorCode.EMPTY_UNIT.message(pkg.name),
        span: pkg.span,
        symbolName: pkg.name,
      });
    }

    scopes.pop();
  };

  for (const pkg of program.packages) {
    checkPackage(pkg);
  }
  for (const td of program.typeDecls) {
    checkTypeDecl(td);
  }
  checkVarDecls(program.declarations, program.statements.length > 0);
  for (const sub of program.subprograms) {
    checkSubprogram(sub);
  }
  for (const task of program.tasks) {
    scopes.push(new Map<string, SymbolEntry>());
    for (const td of task.typeDecls) checkTypeDecl(td);
    checkVarDecls(task.declarations, task.isBody);
    for (const sub of task.subprograms) checkSubprogram(sub);
    checkStatements(task.statements, null, task.name);
    scopes.pop();
  }
  checkStatements(program.statements, null, program.unitName);

  for (const sym of allTrackedSymbols) {
    if (sym.trackUnused && !sym.referenced) {
      diagnostics.push({
        code: AdaErrorCode.UNUSED_DECLARATION.code,
        id: AdaErrorCode.UNUSED_DECLARATION.id,
        rule: AdaErrorCode.UNUSED_DECLARATION.rule,
        severity: AdaErrorCode.UNUSED_DECLARATION.severity,
        message: AdaErrorCode.UNUSED_DECLARATION.message(sym.name),
        span: sym.span,
        symbolName: sym.name,
      });
    }
  }

  return diagnostics;
}
