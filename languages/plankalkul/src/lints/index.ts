// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Static Analysis & Linter for `@modelscript/plankalkul`.
 *
 * Implements diagnostic rules PLK1001-PLK4002 for syntax/plan balance,
 * duplicate declarations, undefined variables, invalid bit-width annotations,
 * read-only input Vorwert targets, unused variables, and unassigned results.
 */

import { PlankalkulErrorCode, type PlankalkulDiagnosticSeverity } from "../errors.js";
import { parsePlankalkul } from "../parser/index.js";
import type {
  PlankalkulExpr,
  PlankalkulPlanDecl,
  PlankalkulProgram,
  PlankalkulSpan,
  PlankalkulStatement,
  PlankalkulVarDecl,
} from "../types.js";

export interface PlankalkulDiagnostic {
  code: number;
  id: string;
  rule: string;
  severity: PlankalkulDiagnosticSeverity;
  message: string;
  line: number;
  column: number;
  startOffset: number;
  endOffset: number;
}

function makeDiagnostic(
  code: number,
  id: string,
  rule: string,
  severity: PlankalkulDiagnosticSeverity,
  message: string,
  span: PlankalkulSpan,
): PlankalkulDiagnostic {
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

function collectExprReads(
  expr: PlankalkulExpr,
  reads: Array<{ name: string; span: PlankalkulSpan }>,
  fallbackSpan: PlankalkulSpan,
): void {
  switch (expr.kind) {
    case "number":
    case "boolean":
      return;
    case "ident":
      reads.push({ name: expr.name, span: expr.span ?? fallbackSpan });
      return;
    case "subscript":
      reads.push({ name: expr.target, span: expr.span ?? fallbackSpan });
      for (const idx of expr.indices) {
        collectExprReads(idx, reads, fallbackSpan);
      }
      return;
    case "unary":
      collectExprReads(expr.operand, reads, fallbackSpan);
      return;
    case "binary":
      collectExprReads(expr.left, reads, fallbackSpan);
      collectExprReads(expr.right, reads, fallbackSpan);
      return;
    case "call":
      for (const arg of expr.args) {
        collectExprReads(arg, reads, fallbackSpan);
      }
      return;
  }
}

function validateTypeAnnotation(decl: PlankalkulVarDecl, diagnostics: PlankalkulDiagnostic[]): void {
  const t = decl.typeAnnotation;
  if (!t) return;
  const span = t.span ?? decl.span;
  if (t.raw.length === 0) {
    diagnostics.push(
      makeDiagnostic(
        PlankalkulErrorCode.INVALID_TYPE_ANNOTATION.code,
        PlankalkulErrorCode.INVALID_TYPE_ANNOTATION.id,
        PlankalkulErrorCode.INVALID_TYPE_ANNOTATION.rule,
        PlankalkulErrorCode.INVALID_TYPE_ANNOTATION.severity,
        PlankalkulErrorCode.INVALID_TYPE_ANNOTATION.message(t.raw, "empty type specifier"),
        span,
      ),
    );
    return;
  }
  if (t.kind === "unknown") {
    diagnostics.push(
      makeDiagnostic(
        PlankalkulErrorCode.INVALID_TYPE_ANNOTATION.code,
        PlankalkulErrorCode.INVALID_TYPE_ANNOTATION.id,
        PlankalkulErrorCode.INVALID_TYPE_ANNOTATION.rule,
        PlankalkulErrorCode.INVALID_TYPE_ANNOTATION.severity,
        PlankalkulErrorCode.INVALID_TYPE_ANNOTATION.message(t.raw, "expected S0, S1.n, Real/F, or array specification"),
        span,
      ),
    );
    return;
  }
  if (t.bitWidth !== undefined && t.bitWidth <= 0) {
    diagnostics.push(
      makeDiagnostic(
        PlankalkulErrorCode.INVALID_TYPE_ANNOTATION.code,
        PlankalkulErrorCode.INVALID_TYPE_ANNOTATION.id,
        PlankalkulErrorCode.INVALID_TYPE_ANNOTATION.rule,
        PlankalkulErrorCode.INVALID_TYPE_ANNOTATION.severity,
        PlankalkulErrorCode.INVALID_TYPE_ANNOTATION.message(t.raw, "bit width must be positive"),
        span,
      ),
    );
  }
}

function lintPlan(plan: PlankalkulPlanDecl, knownPlanNames: Set<string>, diagnostics: PlankalkulDiagnostic[]): void {
  const inputMap = new Map<string, PlankalkulVarDecl>();
  const outputMap = new Map<string, PlankalkulVarDecl>();
  const declaredAndAssigned = new Set<string>();
  const readCounts = new Map<string, number>();
  const assignedResults = new Set<string>();

  for (const inp of plan.inputs) {
    validateTypeAnnotation(inp, diagnostics);
    if (inputMap.has(inp.name) || outputMap.has(inp.name)) {
      diagnostics.push(
        makeDiagnostic(
          PlankalkulErrorCode.DUPLICATE_PARAMETER.code,
          PlankalkulErrorCode.DUPLICATE_PARAMETER.id,
          PlankalkulErrorCode.DUPLICATE_PARAMETER.rule,
          PlankalkulErrorCode.DUPLICATE_PARAMETER.severity,
          PlankalkulErrorCode.DUPLICATE_PARAMETER.message(inp.name, "input parameter"),
          inp.span,
        ),
      );
    } else {
      inputMap.set(inp.name, inp);
      declaredAndAssigned.add(inp.name);
    }
  }

  for (const out of plan.outputs) {
    validateTypeAnnotation(out, diagnostics);
    if (inputMap.has(out.name) || outputMap.has(out.name)) {
      diagnostics.push(
        makeDiagnostic(
          PlankalkulErrorCode.DUPLICATE_PARAMETER.code,
          PlankalkulErrorCode.DUPLICATE_PARAMETER.id,
          PlankalkulErrorCode.DUPLICATE_PARAMETER.rule,
          PlankalkulErrorCode.DUPLICATE_PARAMETER.severity,
          PlankalkulErrorCode.DUPLICATE_PARAMETER.message(out.name, "result variable"),
          out.span,
        ),
      );
    } else {
      outputMap.set(out.name, out);
      declaredAndAssigned.add(out.name);
    }
  }

  // Record all assignment targets first for loop/forward-aware local tracking, while still checking
  // read-only input assignment and undefined variable references.
  const allAssignedTargets = new Set<string>();
  for (const a of plan.assignments) {
    allAssignedTargets.add(a.target);
    if (a.targetRole === "V" || inputMap.has(a.target)) {
      diagnostics.push(
        makeDiagnostic(
          PlankalkulErrorCode.READ_ONLY_INPUT_TARGET.code,
          PlankalkulErrorCode.READ_ONLY_INPUT_TARGET.id,
          PlankalkulErrorCode.READ_ONLY_INPUT_TARGET.rule,
          PlankalkulErrorCode.READ_ONLY_INPUT_TARGET.severity,
          PlankalkulErrorCode.READ_ONLY_INPUT_TARGET.message(a.target),
          a.span,
        ),
      );
    }
    if (outputMap.has(a.target) || a.targetRole === "R") {
      assignedResults.add(a.target);
    }
    declaredAndAssigned.add(a.target);
  }

  const walkStmt = (stmt: PlankalkulStatement): void => {
    switch (stmt.kind) {
      case "fin":
        return;
      case "block":
        for (const s of stmt.statements) walkStmt(s);
        return;
      case "loop": {
        if (stmt.countExpr) {
          const reads: Array<{ name: string; span: PlankalkulSpan }> = [];
          collectExprReads(stmt.countExpr, reads, stmt.span);
          for (const r of reads) {
            readCounts.set(r.name, (readCounts.get(r.name) ?? 0) + 1);
            if (!declaredAndAssigned.has(r.name) && !allAssignedTargets.has(r.name) && !knownPlanNames.has(r.name)) {
              diagnostics.push(
                makeDiagnostic(
                  PlankalkulErrorCode.UNDEFINED_VARIABLE.code,
                  PlankalkulErrorCode.UNDEFINED_VARIABLE.id,
                  PlankalkulErrorCode.UNDEFINED_VARIABLE.rule,
                  PlankalkulErrorCode.UNDEFINED_VARIABLE.severity,
                  PlankalkulErrorCode.UNDEFINED_VARIABLE.message(r.name),
                  r.span,
                ),
              );
            }
          }
        }
        for (const s of stmt.body) walkStmt(s);
        return;
      }
      case "guarded": {
        const reads: Array<{ name: string; span: PlankalkulSpan }> = [];
        collectExprReads(stmt.condition, reads, stmt.span);
        for (const r of reads) {
          readCounts.set(r.name, (readCounts.get(r.name) ?? 0) + 1);
          if (!declaredAndAssigned.has(r.name) && !allAssignedTargets.has(r.name) && !knownPlanNames.has(r.name)) {
            diagnostics.push(
              makeDiagnostic(
                PlankalkulErrorCode.UNDEFINED_VARIABLE.code,
                PlankalkulErrorCode.UNDEFINED_VARIABLE.id,
                PlankalkulErrorCode.UNDEFINED_VARIABLE.rule,
                PlankalkulErrorCode.UNDEFINED_VARIABLE.severity,
                PlankalkulErrorCode.UNDEFINED_VARIABLE.message(r.name),
                r.span,
              ),
            );
          }
        }
        walkStmt(stmt.body);
        return;
      }
      case "assign": {
        const reads: Array<{ name: string; span: PlankalkulSpan }> = [];
        collectExprReads(stmt.expr, reads, stmt.span);
        if (stmt.indices) {
          for (const idx of stmt.indices) {
            collectExprReads(idx, reads, stmt.span);
          }
        }
        for (const r of reads) {
          readCounts.set(r.name, (readCounts.get(r.name) ?? 0) + 1);
          if (!declaredAndAssigned.has(r.name) && !allAssignedTargets.has(r.name) && !knownPlanNames.has(r.name)) {
            diagnostics.push(
              makeDiagnostic(
                PlankalkulErrorCode.UNDEFINED_VARIABLE.code,
                PlankalkulErrorCode.UNDEFINED_VARIABLE.id,
                PlankalkulErrorCode.UNDEFINED_VARIABLE.rule,
                PlankalkulErrorCode.UNDEFINED_VARIABLE.severity,
                PlankalkulErrorCode.UNDEFINED_VARIABLE.message(r.name),
                r.span,
              ),
            );
          }
        }
        return;
      }
    }
  };

  for (const stmt of plan.statements) {
    walkStmt(stmt);
  }

  for (const inp of inputMap.values()) {
    if ((readCounts.get(inp.name) ?? 0) === 0) {
      diagnostics.push(
        makeDiagnostic(
          PlankalkulErrorCode.UNUSED_VARIABLE.code,
          PlankalkulErrorCode.UNUSED_VARIABLE.id,
          PlankalkulErrorCode.UNUSED_VARIABLE.rule,
          PlankalkulErrorCode.UNUSED_VARIABLE.severity,
          PlankalkulErrorCode.UNUSED_VARIABLE.message(inp.name),
          inp.span,
        ),
      );
    }
  }

  for (const loc of plan.locals) {
    if ((readCounts.get(loc.name) ?? 0) === 0) {
      diagnostics.push(
        makeDiagnostic(
          PlankalkulErrorCode.UNUSED_VARIABLE.code,
          PlankalkulErrorCode.UNUSED_VARIABLE.id,
          PlankalkulErrorCode.UNUSED_VARIABLE.rule,
          PlankalkulErrorCode.UNUSED_VARIABLE.severity,
          PlankalkulErrorCode.UNUSED_VARIABLE.message(loc.name),
          loc.span,
        ),
      );
    }
  }

  for (const out of outputMap.values()) {
    if (!assignedResults.has(out.name)) {
      diagnostics.push(
        makeDiagnostic(
          PlankalkulErrorCode.UNASSIGNED_RESULT.code,
          PlankalkulErrorCode.UNASSIGNED_RESULT.id,
          PlankalkulErrorCode.UNASSIGNED_RESULT.rule,
          PlankalkulErrorCode.UNASSIGNED_RESULT.severity,
          PlankalkulErrorCode.UNASSIGNED_RESULT.message(out.name),
          out.span,
        ),
      );
    }
  }
}

/**
 * Runs static semantic analysis on Plankalkul source text or a parsed `PlankalkulProgram`.
 */
export function lintPlankalkul(textOrProgram: string | PlankalkulProgram): PlankalkulDiagnostic[] {
  const program = typeof textOrProgram === "string" ? parsePlankalkul(textOrProgram) : textOrProgram;
  const diagnostics: PlankalkulDiagnostic[] = [];

  for (const err of program.parseDiagnostics) {
    const severity: PlankalkulDiagnosticSeverity =
      err.code === PlankalkulErrorCode.UNCLOSED_PLAN.code
        ? PlankalkulErrorCode.UNCLOSED_PLAN.severity
        : PlankalkulErrorCode.SYNTAX_ERROR.severity;
    diagnostics.push(makeDiagnostic(err.code, err.id, err.rule, severity, err.message, err.span));
  }

  const knownPlanNames = new Set<string>();
  for (const plan of program.plans) {
    knownPlanNames.add(plan.name);
    knownPlanNames.add(plan.planId);
  }

  for (const plan of program.plans) {
    lintPlan(plan, knownPlanNames, diagnostics);
  }

  return diagnostics;
}
