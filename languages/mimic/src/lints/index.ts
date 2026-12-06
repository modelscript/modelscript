// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Static semantic analysis and domain linting for MIMIC / MIDAS (`MIMIC1001`–`MIMIC4002`).
 */

import { MimicErrorCode } from "../errors.js";
import { parseMimic } from "../parser/index.js";
import type { MimicExpr, MimicProgram, MimicSpan } from "../types.js";

export interface MimicDiagnostic {
  code: string;
  numericCode: number;
  rule: string;
  severity: "error" | "warning" | "info";
  message: string;
  span: MimicSpan;
}

const KNOWN_OPCODES = new Set(["INT", "FNC", "ADD", "SUB", "MPY", "DIV", "NEG", "EQU"]);

const BUILTIN_FUNCTIONS = new Set([
  "INT",
  "FNC",
  "SIN",
  "COS",
  "TAN",
  "EXP",
  "LOG",
  "SQRT",
  "SQT",
  "ABS",
  "ATN",
  "ATAN",
  "SGN",
  "MAX",
  "MIN",
  "LIM",
  "SWI",
]);

const BUILTIN_SYMBOLS = new Set(["T", "TIME", "DT", "PI"]);

interface AritySpec {
  min: number;
  max?: number | undefined;
  label: string;
}

const OPCODE_ARITIES: Record<string, AritySpec> = {
  INT: { min: 2, max: 2, label: "2" },
  NEG: { min: 1, max: 1, label: "1" },
  EQU: { min: 1, max: 1, label: "1" },
  ADD: { min: 2, label: "at least 2" },
  MPY: { min: 2, label: "at least 2" },
  SUB: { min: 2, max: 2, label: "2" },
  DIV: { min: 2, max: 2, label: "2" },
  FNC: { min: 1, max: 2, label: "1 or 2" },
};

function collectExprRefs(
  expr: MimicExpr,
  refs: Array<{ name: string; span: MimicSpan }>,
  diags: MimicDiagnostic[],
): void {
  switch (expr.kind) {
    case "number":
      return;
    case "ident":
      refs.push({ name: expr.name, span: expr.span });
      return;
    case "unary":
      collectExprRefs(expr.operand, refs, diags);
      return;
    case "binary":
      collectExprRefs(expr.left, refs, diags);
      collectExprRefs(expr.right, refs, diags);
      return;
    case "call": {
      const callee = expr.callee.toUpperCase();
      const spec = OPCODE_ARITIES[callee];
      if (spec) {
        if (expr.args.length < spec.min || (spec.max !== undefined && expr.args.length > spec.max)) {
          diags.push({
            code: MimicErrorCode.INVALID_BLOCK_ARITY.id,
            numericCode: MimicErrorCode.INVALID_BLOCK_ARITY.code,
            rule: MimicErrorCode.INVALID_BLOCK_ARITY.rule,
            severity: MimicErrorCode.INVALID_BLOCK_ARITY.severity,
            message: MimicErrorCode.INVALID_BLOCK_ARITY.message(callee, spec.label, expr.args.length),
            span: expr.span,
          });
        }
      } else if (!BUILTIN_FUNCTIONS.has(callee)) {
        refs.push({ name: callee, span: expr.span });
      }
      for (const arg of expr.args) {
        collectExprRefs(arg, refs, diags);
      }
    }
  }
}

/**
 * Validates a MIMIC / MIDAS source string or parsed `MimicProgram` and returns diagnostics.
 */
export function lintMimic(textOrProgram: string | MimicProgram): MimicDiagnostic[] {
  const program = typeof textOrProgram === "string" ? parseMimic(textOrProgram) : textOrProgram;
  const diags: MimicDiagnostic[] = [];

  for (const pDiag of program.parseDiagnostics) {
    diags.push({
      code: pDiag.code,
      numericCode: pDiag.numericCode,
      rule: pDiag.rule,
      severity: pDiag.severity,
      message: pDiag.message,
      span: pDiag.span,
    });
  }

  const definedSymbols = new Map<string, { kind: string; span: MimicSpan }>();

  for (const con of program.constants) {
    if (definedSymbols.has(con.name)) {
      diags.push({
        code: MimicErrorCode.DUPLICATE_SYMBOL.id,
        numericCode: MimicErrorCode.DUPLICATE_SYMBOL.code,
        rule: MimicErrorCode.DUPLICATE_SYMBOL.rule,
        severity: MimicErrorCode.DUPLICATE_SYMBOL.severity,
        message: MimicErrorCode.DUPLICATE_SYMBOL.message(con.name, "CON"),
        span: con.nameSpan,
      });
    } else {
      definedSymbols.set(con.name, { kind: "CON", span: con.nameSpan });
    }
  }

  for (const par of program.parameters) {
    if (definedSymbols.has(par.name)) {
      diags.push({
        code: MimicErrorCode.DUPLICATE_SYMBOL.id,
        numericCode: MimicErrorCode.DUPLICATE_SYMBOL.code,
        rule: MimicErrorCode.DUPLICATE_SYMBOL.rule,
        severity: MimicErrorCode.DUPLICATE_SYMBOL.severity,
        message: MimicErrorCode.DUPLICATE_SYMBOL.message(par.name, "PAR"),
        span: par.nameSpan,
      });
    } else {
      definedSymbols.set(par.name, { kind: "PAR", span: par.nameSpan });
    }
  }

  for (const eq of program.equations) {
    if (definedSymbols.has(eq.target)) {
      diags.push({
        code: MimicErrorCode.DUPLICATE_SYMBOL.id,
        numericCode: MimicErrorCode.DUPLICATE_SYMBOL.code,
        rule: MimicErrorCode.DUPLICATE_SYMBOL.rule,
        severity: MimicErrorCode.DUPLICATE_SYMBOL.severity,
        message: MimicErrorCode.DUPLICATE_SYMBOL.message(eq.target, "equation target"),
        span: eq.targetSpan,
      });
    } else {
      definedSymbols.set(eq.target, { kind: "EQUATION", span: eq.targetSpan });
    }
  }

  const referenced = new Set<string>();
  const refsToCheck: Array<{ name: string; span: MimicSpan }> = [];

  for (const eq of program.equations) {
    if (eq.kind === "assignment") {
      collectExprRefs(eq.expr, refsToCheck, diags);
    } else {
      const opcode = eq.opcode.toUpperCase();
      const spec = OPCODE_ARITIES[opcode];
      if (spec) {
        if (eq.args.length < spec.min || (spec.max !== undefined && eq.args.length > spec.max)) {
          diags.push({
            code: MimicErrorCode.INVALID_BLOCK_ARITY.id,
            numericCode: MimicErrorCode.INVALID_BLOCK_ARITY.code,
            rule: MimicErrorCode.INVALID_BLOCK_ARITY.rule,
            severity: MimicErrorCode.INVALID_BLOCK_ARITY.severity,
            message: MimicErrorCode.INVALID_BLOCK_ARITY.message(opcode, spec.label, eq.args.length),
            span: eq.opcodeSpan,
          });
        }
      } else if (!KNOWN_OPCODES.has(opcode) && !BUILTIN_FUNCTIONS.has(opcode)) {
        // Positional card such as `DX X Y` where opcode slot holds a symbol/label:
        // do not error on it as an undefined opcode, but track if it matches a declared symbol.
        if (definedSymbols.has(opcode)) {
          referenced.add(opcode);
        }
      }

      for (const arg of eq.args) {
        collectExprRefs(arg, refsToCheck, diags);
      }
    }
  }

  for (const ctrl of program.controls) {
    if (ctrl.kind === "FIN") {
      refsToCheck.push({ name: ctrl.variable, span: ctrl.span });
      if (!Number.isFinite(ctrl.limit) || ((ctrl.variable === "T" || ctrl.variable === "TIME") && ctrl.limit <= 0)) {
        diags.push({
          code: MimicErrorCode.INVALID_FIN_LIMIT.id,
          numericCode: MimicErrorCode.INVALID_FIN_LIMIT.code,
          rule: MimicErrorCode.INVALID_FIN_LIMIT.rule,
          severity: MimicErrorCode.INVALID_FIN_LIMIT.severity,
          message: MimicErrorCode.INVALID_FIN_LIMIT.message(ctrl.variable, ctrl.limit),
          span: ctrl.span,
        });
      }
    } else if (ctrl.kind === "HDR" || ctrl.kind === "OUT") {
      for (const v of ctrl.variables) {
        refsToCheck.push({ name: v, span: ctrl.span });
      }
    }
  }

  for (const ref of refsToCheck) {
    const upper = ref.name.toUpperCase();
    referenced.add(upper);
    if (!definedSymbols.has(upper) && !BUILTIN_SYMBOLS.has(upper)) {
      diags.push({
        code: MimicErrorCode.UNDEFINED_SYMBOL.id,
        numericCode: MimicErrorCode.UNDEFINED_SYMBOL.code,
        rule: MimicErrorCode.UNDEFINED_SYMBOL.rule,
        severity: MimicErrorCode.UNDEFINED_SYMBOL.severity,
        message: MimicErrorCode.UNDEFINED_SYMBOL.message(upper),
        span: ref.span,
      });
    }
  }

  if (!program.hasEnd) {
    diags.push({
      code: MimicErrorCode.MISSING_END.id,
      numericCode: MimicErrorCode.MISSING_END.code,
      rule: MimicErrorCode.MISSING_END.rule,
      severity: MimicErrorCode.MISSING_END.severity,
      message: MimicErrorCode.MISSING_END.message(),
      span: { startOffset: 0, endOffset: 0, line: 1, col: 1 },
    });
  }

  for (const decl of [...program.constants, ...program.parameters]) {
    if (!referenced.has(decl.name)) {
      diags.push({
        code: MimicErrorCode.UNUSED_SYMBOL.id,
        numericCode: MimicErrorCode.UNUSED_SYMBOL.code,
        rule: MimicErrorCode.UNUSED_SYMBOL.rule,
        severity: MimicErrorCode.UNUSED_SYMBOL.severity,
        message: MimicErrorCode.UNUSED_SYMBOL.message(decl.name),
        span: decl.nameSpan,
      });
    }
  }

  return diags;
}
