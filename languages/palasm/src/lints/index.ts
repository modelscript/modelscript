// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Static analyzer and linter for `@modelscript/palasm` (`PAL1001`–`PAL4002`).
 */

import { PalasmErrorCode } from "../errors.js";
import { parsePalasm } from "../parser/index.js";
import type { PalasmBoolExpr, PalasmProgram, PalasmSpan } from "../types.js";

export interface PalasmDiagnostic {
  code: number;
  id: string;
  rule: string;
  severity: "error" | "warning" | "info";
  message: string;
  line: number;
  col: number;
  startOffset: number;
  endOffset: number;
}

const BUILTIN_LOGIC_CONSTANTS = new Set<string>(["VCC", "GND", "HIGH", "LOW", "TRUE", "FALSE", "X", "Z"]);

function makeDiag(
  spec: { code: number; id: string; rule: string; severity: "error" | "warning" | "info" },
  message: string,
  span: PalasmSpan,
): PalasmDiagnostic {
  return {
    code: spec.code,
    id: spec.id,
    rule: spec.rule,
    severity: spec.severity,
    message,
    line: span.line,
    col: span.col,
    startOffset: span.startOffset,
    endOffset: span.endOffset,
  };
}

function collectExprSignals(expr: PalasmBoolExpr, out: Array<{ name: string; span: PalasmSpan }>): void {
  switch (expr.kind) {
    case "literal":
      return;
    case "signal":
      out.push({ name: expr.name, span: expr.span });
      return;
    case "not":
      collectExprSignals(expr.operand, out);
      return;
    case "binary":
      collectExprSignals(expr.left, out);
      collectExprSignals(expr.right, out);
      return;
  }
}

/**
 * Validates a PALASM / ABEL / CUPL source string or parsed {@link PalasmProgram}.
 */
export function lintPalasm(textOrProgram: string | PalasmProgram): PalasmDiagnostic[] {
  const program = typeof textOrProgram === "string" ? parsePalasm(textOrProgram) : textOrProgram;
  const diagnostics: PalasmDiagnostic[] = [];

  for (const pd of program.parseDiagnostics) {
    diagnostics.push({
      code: pd.code,
      id: pd.id,
      rule: pd.rule,
      severity: pd.severity,
      message: pd.message,
      line: pd.span.line,
      col: pd.span.col,
      startOffset: pd.span.startOffset,
      endOffset: pd.span.endOffset,
    });
  }

  const declaredSignals = new Map<string, (typeof program.pins)[number]>();
  const pinNumbers = new Map<number, string>();

  for (const pin of program.pins) {
    const existing = declaredSignals.get(pin.name);
    if (existing) {
      diagnostics.push(
        makeDiag(
          PalasmErrorCode.DUPLICATE_SYMBOL,
          PalasmErrorCode.DUPLICATE_SYMBOL.message(pin.name, pin.isNode ? "NODE" : "PIN"),
          pin.span,
        ),
      );
    } else {
      declaredSignals.set(pin.name, pin);
    }

    if (pin.pinNumber !== undefined) {
      if (!Number.isInteger(pin.pinNumber) || pin.pinNumber <= 0) {
        diagnostics.push(
          makeDiag(
            PalasmErrorCode.INVALID_PIN_NUMBER,
            PalasmErrorCode.INVALID_PIN_NUMBER.message(pin.pinNumber, pin.name),
            pin.span,
          ),
        );
      } else {
        const firstOwner = pinNumbers.get(pin.pinNumber);
        if (firstOwner !== undefined) {
          diagnostics.push(
            makeDiag(
              PalasmErrorCode.DUPLICATE_PIN_NUMBER,
              PalasmErrorCode.DUPLICATE_PIN_NUMBER.message(pin.pinNumber, firstOwner, pin.name),
              pin.span,
            ),
          );
        } else {
          pinNumbers.set(pin.pinNumber, pin.name);
        }
      }
    }
  }

  // Check signal references & registered/combinatorial consistency
  for (const eq of program.equations) {
    const targetPin = declaredSignals.get(eq.target);
    if (!targetPin && !BUILTIN_LOGIC_CONSTANTS.has(eq.target.toUpperCase())) {
      diagnostics.push(
        makeDiag(PalasmErrorCode.UNDEFINED_SIGNAL, PalasmErrorCode.UNDEFINED_SIGNAL.message(eq.target), eq.span),
      );
    } else if (
      targetPin &&
      eq.registered &&
      targetPin.explicitMode === "combinatorial" &&
      eq.targetExtension?.toUpperCase() !== "D"
    ) {
      diagnostics.push(
        makeDiag(
          PalasmErrorCode.REGISTERED_COMBINATORIAL_MISMATCH,
          PalasmErrorCode.REGISTERED_COMBINATORIAL_MISMATCH.message(eq.target),
          eq.span,
        ),
      );
    }

    const rhsRefs: Array<{ name: string; span: PalasmSpan }> = [];
    collectExprSignals(eq.expr, rhsRefs);
    for (const ref of rhsRefs) {
      if (!declaredSignals.has(ref.name) && !BUILTIN_LOGIC_CONSTANTS.has(ref.name.toUpperCase())) {
        diagnostics.push(
          makeDiag(PalasmErrorCode.UNDEFINED_SIGNAL, PalasmErrorCode.UNDEFINED_SIGNAL.message(ref.name), ref.span),
        );
      }
    }
  }

  for (const sm of program.stateMachines) {
    for (const tr of sm.transitions) {
      if (!tr.condition) continue;
      const condRefs: Array<{ name: string; span: PalasmSpan }> = [];
      collectExprSignals(tr.condition, condRefs);
      for (const ref of condRefs) {
        if (!declaredSignals.has(ref.name) && !BUILTIN_LOGIC_CONSTANTS.has(ref.name.toUpperCase())) {
          diagnostics.push(
            makeDiag(PalasmErrorCode.UNDEFINED_SIGNAL, PalasmErrorCode.UNDEFINED_SIGNAL.message(ref.name), ref.span),
          );
        }
      }
    }
  }

  if (program.dialect === "abel" && !program.hasEnd) {
    diagnostics.push(
      makeDiag(PalasmErrorCode.MISSING_END, PalasmErrorCode.MISSING_END.message(program.moduleName), program.span),
    );
  }

  if (program.equations.length === 0 && program.stateMachines.length === 0 && program.parseDiagnostics.length === 0) {
    diagnostics.push(makeDiag(PalasmErrorCode.NO_EQUATIONS, PalasmErrorCode.NO_EQUATIONS.message(), program.span));
  }

  return diagnostics;
}
