// SPDX-License-Identifier: AGPL-3.0-or-later

import { Simula67ErrorCode } from "../errors.js";
import { parseSimula67 } from "../parser/index.js";
import type {
  Simula67ClassDecl,
  Simula67Expr,
  Simula67Program,
  Simula67Span,
  Simula67Statement,
  Simula67VarDecl,
} from "../types.js";

/** Domain diagnostic emitted by `lintSimula67`. */
export interface Simula67Diagnostic {
  code: string;
  numericCode: number;
  rule: string;
  severity: "error" | "warning" | "info";
  message: string;
  span: Simula67Span;
}

const BUILTIN_CLASSES = new Set([
  "PROCESS",
  "HEAD",
  "LINK",
  "LINKAGE",
  "SIMSET",
  "SIMULATION",
  "INFILE",
  "OUTFILE",
  "PRINTFILE",
]);

const BUILTIN_IDENTIFIERS = new Set([
  "TIME",
  "CURRENT",
  "MAIN",
  "NONE",
  "TRUE",
  "FALSE",
  "UNIFORM",
  "NORMAL",
  "NEGEXP",
  "RANDINT",
  "DRAW",
  "POISSON",
  "ERLANG",
  "HISTD",
  "SQRT",
  "SIN",
  "COS",
  "TAN",
  "EXP",
  "LN",
  "ABS",
  "ENTIER",
  "MOD",
  "SIGN",
  "MIN",
  "MAX",
  "OUTTEXT",
  "OUTINT",
  "OUTFIX",
  "OUTIMAGE",
  "ININT",
  "INREAL",
  "INTEXT",
]);

function evalConstNumber(expr: Simula67Expr): number | null {
  switch (expr.kind) {
    case "number":
      return expr.value;
    case "unary": {
      const v = evalConstNumber(expr.operand);
      if (v === null) return null;
      if (expr.op === "-") return -v;
      if (expr.op === "+") return v;
      return null;
    }
    case "binary": {
      const l = evalConstNumber(expr.left);
      const r = evalConstNumber(expr.right);
      if (l === null || r === null) return null;
      switch (expr.op) {
        case "+":
          return l + r;
        case "-":
          return l - r;
        case "*":
          return l * r;
        case "/":
          return r !== 0 ? l / r : null;
        case "**":
          return Math.pow(l, r);
        default:
          return null;
      }
    }
    default:
      return null;
  }
}

/**
 * Performs static semantic and discrete-event validation on a SIMULA 67 source string or parsed IR.
 */
export function lintSimula67(textOrProgram: string | Simula67Program): Simula67Diagnostic[] {
  const program = typeof textOrProgram === "string" ? parseSimula67(textOrProgram) : textOrProgram;
  const diagnostics: Simula67Diagnostic[] = [];

  // 1. Propagate parser diagnostics
  for (const pd of program.parseDiagnostics) {
    const isUnbalanced = pd.code === Simula67ErrorCode.UNBALANCED_BLOCK.id;
    diagnostics.push({
      code: pd.code,
      numericCode: isUnbalanced ? Simula67ErrorCode.UNBALANCED_BLOCK.code : Simula67ErrorCode.SYNTAX_ERROR.code,
      rule: isUnbalanced ? Simula67ErrorCode.UNBALANCED_BLOCK.rule : Simula67ErrorCode.SYNTAX_ERROR.rule,
      severity: pd.severity,
      message: pd.message,
      span: pd.span,
    });
  }

  // Build symbol tables
  const classMap = new Map<string, Simula67ClassDecl>();
  for (const cls of program.classes) {
    const upper = cls.name.toUpperCase();
    if (classMap.has(upper)) {
      diagnostics.push({
        code: Simula67ErrorCode.DUPLICATE_SYMBOL.id,
        numericCode: Simula67ErrorCode.DUPLICATE_SYMBOL.code,
        rule: Simula67ErrorCode.DUPLICATE_SYMBOL.rule,
        severity: Simula67ErrorCode.DUPLICATE_SYMBOL.severity,
        message: Simula67ErrorCode.DUPLICATE_SYMBOL.message(cls.name, "CLASS", "MAIN"),
        span: cls.span,
      });
    } else {
      classMap.set(upper, cls);
    }
  }

  const procMap = new Map<string, boolean>();
  for (const proc of program.procedures) {
    const upper = proc.name.toUpperCase();
    if (procMap.has(upper)) {
      diagnostics.push({
        code: Simula67ErrorCode.DUPLICATE_SYMBOL.id,
        numericCode: Simula67ErrorCode.DUPLICATE_SYMBOL.code,
        rule: Simula67ErrorCode.DUPLICATE_SYMBOL.rule,
        severity: Simula67ErrorCode.DUPLICATE_SYMBOL.severity,
        message: Simula67ErrorCode.DUPLICATE_SYMBOL.message(proc.name, "PROCEDURE", "MAIN"),
        span: proc.span,
      });
    } else {
      procMap.set(upper, true);
    }
  }

  const mainVars = new Map<string, Simula67VarDecl>();
  const usedSymbols = new Set<string>();

  const registerVar = (decl: Simula67VarDecl, table: Map<string, Simula67VarDecl>): void => {
    const upper = decl.name.toUpperCase();
    if (table.has(upper)) {
      diagnostics.push({
        code: Simula67ErrorCode.DUPLICATE_SYMBOL.id,
        numericCode: Simula67ErrorCode.DUPLICATE_SYMBOL.code,
        rule: Simula67ErrorCode.DUPLICATE_SYMBOL.rule,
        severity: Simula67ErrorCode.DUPLICATE_SYMBOL.severity,
        message: Simula67ErrorCode.DUPLICATE_SYMBOL.message(decl.name, decl.varType, decl.scope),
        span: decl.span,
      });
    } else {
      table.set(upper, decl);
    }

    if (decl.varType === "REF" && decl.refTarget) {
      const targetUpper = decl.refTarget.toUpperCase();
      if (!classMap.has(targetUpper) && !BUILTIN_CLASSES.has(targetUpper)) {
        diagnostics.push({
          code: Simula67ErrorCode.UNDEFINED_REF_CLASS.id,
          numericCode: Simula67ErrorCode.UNDEFINED_REF_CLASS.code,
          rule: Simula67ErrorCode.UNDEFINED_REF_CLASS.rule,
          severity: Simula67ErrorCode.UNDEFINED_REF_CLASS.severity,
          message: Simula67ErrorCode.UNDEFINED_REF_CLASS.message(decl.refTarget, decl.name),
          span: decl.span,
        });
      } else {
        usedSymbols.add(`CLASS:${targetUpper}`);
      }
    }
  };

  for (const decl of program.declarations) {
    registerVar(decl, mainVars);
  }

  const classVarTables = new Map<string, Map<string, Simula67VarDecl>>();
  for (const cls of program.classes) {
    const clsUpper = cls.name.toUpperCase();
    const table = new Map<string, Simula67VarDecl>();
    for (const p of cls.params) registerVar(p, table);
    for (const d of cls.declarations) registerVar(d, table);
    classVarTables.set(clsUpper, table);
  }

  const resolveVar = (
    name: string,
    localVars: Map<string, Simula67VarDecl>,
    inspectClass?: string,
  ): Simula67VarDecl | undefined => {
    const upper = name.toUpperCase();
    if (inspectClass) {
      const clsTable = classVarTables.get(inspectClass.toUpperCase());
      const member = clsTable?.get(upper);
      if (member) return member;
    }
    return localVars.get(upper) ?? mainVars.get(upper);
  };

  const markVarUsed = (decl: Simula67VarDecl): void => {
    usedSymbols.add(`VAR:${decl.scope.toUpperCase()}:${decl.name.toUpperCase()}`);
  };

  const checkExpr = (expr: Simula67Expr, localVars: Map<string, Simula67VarDecl>, inspectClass?: string): void => {
    switch (expr.kind) {
      case "number":
      case "boolean":
      case "string":
        return;
      case "ident": {
        const upper = expr.name.toUpperCase();
        if (BUILTIN_IDENTIFIERS.has(upper)) return;
        const found = resolveVar(expr.name, localVars, inspectClass);
        if (found) {
          markVarUsed(found);
          return;
        }
        if (classMap.has(upper)) {
          usedSymbols.add(`CLASS:${upper}`);
          return;
        }
        if (procMap.has(upper)) {
          usedSymbols.add(`PROC:${upper}`);
          return;
        }
        diagnostics.push({
          code: Simula67ErrorCode.UNDEFINED_SYMBOL.id,
          numericCode: Simula67ErrorCode.UNDEFINED_SYMBOL.code,
          rule: Simula67ErrorCode.UNDEFINED_SYMBOL.rule,
          severity: Simula67ErrorCode.UNDEFINED_SYMBOL.severity,
          message: Simula67ErrorCode.UNDEFINED_SYMBOL.message(expr.name),
          span: expr.span,
        });
        return;
      }
      case "member": {
        const objDecl = resolveVar(expr.object, localVars, inspectClass);
        if (!objDecl) {
          diagnostics.push({
            code: Simula67ErrorCode.UNDEFINED_SYMBOL.id,
            numericCode: Simula67ErrorCode.UNDEFINED_SYMBOL.code,
            rule: Simula67ErrorCode.UNDEFINED_SYMBOL.rule,
            severity: Simula67ErrorCode.UNDEFINED_SYMBOL.severity,
            message: Simula67ErrorCode.UNDEFINED_SYMBOL.message(expr.object),
            span: expr.span,
          });
          return;
        }
        markVarUsed(objDecl);
        if (objDecl.varType === "REF" && objDecl.refTarget) {
          const clsTable = classVarTables.get(objDecl.refTarget.toUpperCase());
          const member = clsTable?.get(expr.member.toUpperCase());
          if (member) {
            markVarUsed(member);
          } else if (clsTable) {
            diagnostics.push({
              code: Simula67ErrorCode.UNDEFINED_SYMBOL.id,
              numericCode: Simula67ErrorCode.UNDEFINED_SYMBOL.code,
              rule: Simula67ErrorCode.UNDEFINED_SYMBOL.rule,
              severity: Simula67ErrorCode.UNDEFINED_SYMBOL.severity,
              message: Simula67ErrorCode.UNDEFINED_SYMBOL.message(`${expr.object}.${expr.member}`),
              span: expr.span,
            });
          }
        }
        return;
      }
      case "unary":
        checkExpr(expr.operand, localVars, inspectClass);
        return;
      case "binary":
        checkExpr(expr.left, localVars, inspectClass);
        checkExpr(expr.right, localVars, inspectClass);
        return;
      case "call": {
        const upper = expr.callee.toUpperCase();
        if (procMap.has(upper)) {
          usedSymbols.add(`PROC:${upper}`);
        } else if (!BUILTIN_IDENTIFIERS.has(upper)) {
          const v = resolveVar(expr.callee, localVars, inspectClass);
          if (v) markVarUsed(v);
        }
        for (const arg of expr.args) {
          checkExpr(arg, localVars, inspectClass);
        }
        return;
      }
      case "new": {
        const upper = expr.className.toUpperCase();
        if (!classMap.has(upper) && !BUILTIN_CLASSES.has(upper)) {
          diagnostics.push({
            code: Simula67ErrorCode.UNDEFINED_SYMBOL.id,
            numericCode: Simula67ErrorCode.UNDEFINED_SYMBOL.code,
            rule: Simula67ErrorCode.UNDEFINED_SYMBOL.rule,
            severity: Simula67ErrorCode.UNDEFINED_SYMBOL.severity,
            message: Simula67ErrorCode.UNDEFINED_SYMBOL.message(expr.className),
            span: expr.span,
          });
        } else {
          usedSymbols.add(`CLASS:${upper}`);
        }
        for (const arg of expr.args) {
          checkExpr(arg, localVars, inspectClass);
        }
      }
    }
  };

  const checkStatements = (
    stmts: Simula67Statement[],
    localVars: Map<string, Simula67VarDecl>,
    inProcess: boolean,
    inspectClass?: string,
  ): void => {
    for (const stmt of stmts) {
      switch (stmt.kind) {
        case "assign": {
          checkExpr(stmt.expr, localVars, inspectClass);
          if (stmt.objectRef) {
            const objDecl = resolveVar(stmt.objectRef, localVars, inspectClass);
            if (!objDecl) {
              diagnostics.push({
                code: Simula67ErrorCode.UNDEFINED_SYMBOL.id,
                numericCode: Simula67ErrorCode.UNDEFINED_SYMBOL.code,
                rule: Simula67ErrorCode.UNDEFINED_SYMBOL.rule,
                severity: Simula67ErrorCode.UNDEFINED_SYMBOL.severity,
                message: Simula67ErrorCode.UNDEFINED_SYMBOL.message(stmt.objectRef),
                span: stmt.span,
              });
            } else {
              markVarUsed(objDecl);
              if (objDecl.varType === "REF" && objDecl.refTarget) {
                const mem = classVarTables.get(objDecl.refTarget.toUpperCase())?.get(stmt.target.toUpperCase());
                if (mem) markVarUsed(mem);
              }
            }
          } else {
            const targetDecl = resolveVar(stmt.target, localVars, inspectClass);
            if (!targetDecl) {
              diagnostics.push({
                code: Simula67ErrorCode.UNDEFINED_SYMBOL.id,
                numericCode: Simula67ErrorCode.UNDEFINED_SYMBOL.code,
                rule: Simula67ErrorCode.UNDEFINED_SYMBOL.rule,
                severity: Simula67ErrorCode.UNDEFINED_SYMBOL.severity,
                message: Simula67ErrorCode.UNDEFINED_SYMBOL.message(stmt.target),
                span: stmt.span,
              });
            } else {
              markVarUsed(targetDecl);
              if (stmt.isRefAssign && targetDecl.varType !== "REF") {
                diagnostics.push({
                  code: Simula67ErrorCode.INVALID_REF_ASSIGNMENT.id,
                  numericCode: Simula67ErrorCode.INVALID_REF_ASSIGNMENT.code,
                  rule: Simula67ErrorCode.INVALID_REF_ASSIGNMENT.rule,
                  severity: Simula67ErrorCode.INVALID_REF_ASSIGNMENT.severity,
                  message: Simula67ErrorCode.INVALID_REF_ASSIGNMENT.message(
                    stmt.target,
                    ":-",
                    `target '${stmt.target}' has value type ${targetDecl.varType}, expected REF(...)`,
                  ),
                  span: stmt.span,
                });
              } else if (!stmt.isRefAssign && targetDecl.varType === "REF" && stmt.expr.kind === "new") {
                diagnostics.push({
                  code: Simula67ErrorCode.INVALID_REF_ASSIGNMENT.id,
                  numericCode: Simula67ErrorCode.INVALID_REF_ASSIGNMENT.code,
                  rule: Simula67ErrorCode.INVALID_REF_ASSIGNMENT.rule,
                  severity: Simula67ErrorCode.INVALID_REF_ASSIGNMENT.severity,
                  message: Simula67ErrorCode.INVALID_REF_ASSIGNMENT.message(
                    stmt.target,
                    ":=",
                    "reference assignment to REF variable must use ':-'",
                  ),
                  span: stmt.span,
                });
              }
            }
          }
          break;
        }
        case "hold": {
          if (!program.isSimulationBlock && !inProcess) {
            diagnostics.push({
              code: Simula67ErrorCode.DISCRETE_OP_OUTSIDE_SIMULATION.id,
              numericCode: Simula67ErrorCode.DISCRETE_OP_OUTSIDE_SIMULATION.code,
              rule: Simula67ErrorCode.DISCRETE_OP_OUTSIDE_SIMULATION.rule,
              severity: Simula67ErrorCode.DISCRETE_OP_OUTSIDE_SIMULATION.severity,
              message: Simula67ErrorCode.DISCRETE_OP_OUTSIDE_SIMULATION.message("HOLD"),
              span: stmt.span,
            });
          }
          checkExpr(stmt.durationExpr, localVars, inspectClass);
          const constDur = evalConstNumber(stmt.durationExpr);
          if (constDur !== null && constDur <= 0) {
            diagnostics.push({
              code: Simula67ErrorCode.INVALID_HOLD_DURATION.id,
              numericCode: Simula67ErrorCode.INVALID_HOLD_DURATION.code,
              rule: Simula67ErrorCode.INVALID_HOLD_DURATION.rule,
              severity: Simula67ErrorCode.INVALID_HOLD_DURATION.severity,
              message: Simula67ErrorCode.INVALID_HOLD_DURATION.message(stmt.rawDuration),
              span: stmt.span,
            });
          }
          break;
        }
        case "activate": {
          if (!program.isSimulationBlock && !inProcess) {
            diagnostics.push({
              code: Simula67ErrorCode.DISCRETE_OP_OUTSIDE_SIMULATION.id,
              numericCode: Simula67ErrorCode.DISCRETE_OP_OUTSIDE_SIMULATION.code,
              rule: Simula67ErrorCode.DISCRETE_OP_OUTSIDE_SIMULATION.rule,
              severity: Simula67ErrorCode.DISCRETE_OP_OUTSIDE_SIMULATION.severity,
              message: Simula67ErrorCode.DISCRETE_OP_OUTSIDE_SIMULATION.message(
                stmt.isReactivate ? "REACTIVATE" : "ACTIVATE",
              ),
              span: stmt.span,
            });
          }
          const upper = stmt.target.toUpperCase();
          if (stmt.isNew) {
            if (!classMap.has(upper) && !BUILTIN_CLASSES.has(upper)) {
              diagnostics.push({
                code: Simula67ErrorCode.UNDEFINED_SYMBOL.id,
                numericCode: Simula67ErrorCode.UNDEFINED_SYMBOL.code,
                rule: Simula67ErrorCode.UNDEFINED_SYMBOL.rule,
                severity: Simula67ErrorCode.UNDEFINED_SYMBOL.severity,
                message: Simula67ErrorCode.UNDEFINED_SYMBOL.message(stmt.target),
                span: stmt.span,
              });
            } else {
              usedSymbols.add(`CLASS:${upper}`);
            }
          } else {
            const found = resolveVar(stmt.target, localVars, inspectClass);
            if (!found) {
              diagnostics.push({
                code: Simula67ErrorCode.UNDEFINED_SYMBOL.id,
                numericCode: Simula67ErrorCode.UNDEFINED_SYMBOL.code,
                rule: Simula67ErrorCode.UNDEFINED_SYMBOL.rule,
                severity: Simula67ErrorCode.UNDEFINED_SYMBOL.severity,
                message: Simula67ErrorCode.UNDEFINED_SYMBOL.message(stmt.target),
                span: stmt.span,
              });
            } else {
              markVarUsed(found);
            }
          }
          if (stmt.atTimeExpr) checkExpr(stmt.atTimeExpr, localVars, inspectClass);
          if (stmt.delayExpr) checkExpr(stmt.delayExpr, localVars, inspectClass);
          break;
        }
        case "passivate": {
          if (!program.isSimulationBlock && !inProcess) {
            diagnostics.push({
              code: Simula67ErrorCode.DISCRETE_OP_OUTSIDE_SIMULATION.id,
              numericCode: Simula67ErrorCode.DISCRETE_OP_OUTSIDE_SIMULATION.code,
              rule: Simula67ErrorCode.DISCRETE_OP_OUTSIDE_SIMULATION.rule,
              severity: Simula67ErrorCode.DISCRETE_OP_OUTSIDE_SIMULATION.severity,
              message: Simula67ErrorCode.DISCRETE_OP_OUTSIDE_SIMULATION.message("PASSIVATE"),
              span: stmt.span,
            });
          } else if (!inProcess) {
            diagnostics.push({
              code: Simula67ErrorCode.PASSIVATE_OUTSIDE_PROCESS.id,
              numericCode: Simula67ErrorCode.PASSIVATE_OUTSIDE_PROCESS.code,
              rule: Simula67ErrorCode.PASSIVATE_OUTSIDE_PROCESS.rule,
              severity: Simula67ErrorCode.PASSIVATE_OUTSIDE_PROCESS.severity,
              message: Simula67ErrorCode.PASSIVATE_OUTSIDE_PROCESS.message(),
              span: stmt.span,
            });
          }
          break;
        }
        case "inspect": {
          const targetDecl = resolveVar(stmt.target, localVars, inspectClass);
          let nestedInspectClass: string | undefined;
          if (!targetDecl) {
            diagnostics.push({
              code: Simula67ErrorCode.UNDEFINED_SYMBOL.id,
              numericCode: Simula67ErrorCode.UNDEFINED_SYMBOL.code,
              rule: Simula67ErrorCode.UNDEFINED_SYMBOL.rule,
              severity: Simula67ErrorCode.UNDEFINED_SYMBOL.severity,
              message: Simula67ErrorCode.UNDEFINED_SYMBOL.message(stmt.target),
              span: stmt.span,
            });
          } else {
            markVarUsed(targetDecl);
            if (targetDecl.varType !== "REF") {
              diagnostics.push({
                code: Simula67ErrorCode.INVALID_INSPECT_TARGET.id,
                numericCode: Simula67ErrorCode.INVALID_INSPECT_TARGET.code,
                rule: Simula67ErrorCode.INVALID_INSPECT_TARGET.rule,
                severity: Simula67ErrorCode.INVALID_INSPECT_TARGET.severity,
                message: Simula67ErrorCode.INVALID_INSPECT_TARGET.message(stmt.target),
                span: stmt.span,
              });
            } else {
              nestedInspectClass = targetDecl.refTarget;
            }
          }
          checkStatements(stmt.body, localVars, inProcess, nestedInspectClass ?? inspectClass);
          if (stmt.otherwise) {
            checkStatements(stmt.otherwise, localVars, inProcess, inspectClass);
          }
          break;
        }
        case "if":
          checkExpr(stmt.condition, localVars, inspectClass);
          checkStatements(stmt.thenBranch, localVars, inProcess, inspectClass);
          checkStatements(stmt.elseBranch, localVars, inProcess, inspectClass);
          break;
        case "while":
          checkExpr(stmt.condition, localVars, inspectClass);
          checkStatements(stmt.body, localVars, inProcess, inspectClass);
          break;
        case "for":
          checkStatements(stmt.body, localVars, inProcess, inspectClass);
          break;
        case "call": {
          const upper = stmt.callee.toUpperCase();
          if (procMap.has(upper)) usedSymbols.add(`PROC:${upper}`);
          for (const arg of stmt.args) {
            checkExpr(arg, localVars, inspectClass);
          }
          break;
        }
        case "block":
          checkStatements(stmt.statements, localVars, inProcess, inspectClass);
          break;
      }
    }
  };

  // Validate classes
  for (const cls of program.classes) {
    const clsTable = classVarTables.get(cls.name.toUpperCase()) ?? new Map<string, Simula67VarDecl>();
    checkStatements(cls.statements, clsTable, cls.isProcess);
    for (const proc of cls.procedures) {
      const procTable = new Map<string, Simula67VarDecl>(clsTable);
      for (const p of proc.params) registerVar(p, procTable);
      for (const d of proc.declarations) registerVar(d, procTable);
      checkStatements(proc.statements, procTable, cls.isProcess);
    }
  }

  // Validate top-level procedures
  for (const proc of program.procedures) {
    const procTable = new Map<string, Simula67VarDecl>();
    for (const p of proc.params) registerVar(p, procTable);
    for (const d of proc.declarations) registerVar(d, procTable);
    checkStatements(proc.statements, procTable, false);
  }

  // Validate main statements
  checkStatements(program.statements, mainVars, false);

  // Warn on unused top-level variable declarations
  for (const decl of program.declarations) {
    const key = `VAR:${decl.scope.toUpperCase()}:${decl.name.toUpperCase()}`;
    if (!usedSymbols.has(key)) {
      diagnostics.push({
        code: Simula67ErrorCode.UNUSED_DECLARATION.id,
        numericCode: Simula67ErrorCode.UNUSED_DECLARATION.code,
        rule: Simula67ErrorCode.UNUSED_DECLARATION.rule,
        severity: Simula67ErrorCode.UNUSED_DECLARATION.severity,
        message: Simula67ErrorCode.UNUSED_DECLARATION.message(decl.name, decl.varType),
        span: decl.span,
      });
    }
  }

  return diagnostics;
}
